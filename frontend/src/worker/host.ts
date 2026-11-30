/**
 * The worker host: protocol handling, snapshot lifecycle and request coalescing.
 *
 * `postMessage` and the snapshot loader are injected so this logic is testable
 * in Node; `positions.worker.ts` only wires `self.onmessage` to it.
 *
 * Coalescing contract: position requests are latest-wins. A superseded request
 * is NOT answered — the caller (the main-thread client) only awaits its own most
 * recent request, so an unanswered stale id is expected, not lost data. The
 * newest request is always answered.
 */
import { railNetworkGeoJSON, stationsGeoJSON } from "../map/layers";
import { positionsAt } from "../engine/position";
import { stationBoard, type BoardEntry } from "../engine/queries";
import { createLatestRunner } from "./coalesce";
import { toPositionsGeoJSON, type PositionsFeatureCollection } from "./geojson";
import type { Policy, ScheduleSnapshot, Trip } from "../engine/types";
import { DEFAULT_POLICY } from "../engine/types";

export type WorkerRequest =
  | {
      readonly type: "init";
      /**
       * Absolute URL of the schedule directory, resolved by the PAGE.
       *
       * A worker cannot resolve `./data` for us: a relative URL inside a worker
       * resolves against the worker script (`/assets/...`), not the document, so
       * a sub-path deployment 404s. The main thread knows `document.baseURI`, so
       * it passes the absolute URL in.
       */
      readonly dataBaseUrl?: string;
    }
  | {
      readonly type: "positions";
      readonly requestId: number;
      readonly instant: number;
      readonly policy?: Policy;
    }
  | {
      readonly type: "board";
      readonly requestId: number;
      readonly stationCode: string;
      readonly instant: number;
      readonly policy?: Policy;
    };

export type WorkerResponse =
  | {
      readonly type: "ready";
      /**
       * The parsed schedule, handed to the main thread so it does not download
       * and parse the same 1.1 MB payload a second time. Structured-cloneable:
       * plain objects, arrays and Maps only.
       */
      /**
       * Everything except the trips, as JSON text. Structured-cloning the
       * parsed snapshot plus map geometry cost ~450 ms of main-thread time at
       * 4x CPU; parsing the whole snapshot at once cost ~700 ms. Trips are
       * streamed in `trips-chunk` messages so no single task is large.
       */
      readonly snapshotMetaJson: string;
      readonly stationsJson: string;
      readonly railJson: string;
      readonly railCount: number;
      readonly stationCount: number;
      readonly versionName: string;
      readonly effectiveFrom: string;
      readonly effectiveTo: string | null;
      readonly contentHash: string;
      readonly maxDayOffset: number;
      readonly trips: number;
      readonly segments: number;
      readonly stations: number;
      readonly attribution: ScheduleSnapshot["attribution"];
    }
  | {
      /**
       * A request arrived before the schedule finished loading. Control flow,
       * not a failure: the UI keeps its loading state and retries. Kept as a
       * typed message so a caller cannot mistake it for a fatal error.
       */
      readonly type: "not-ready";
      readonly requestId: number;
    }
  | {
      readonly type: "trips-chunk";
      readonly index: number;
      readonly total: number;
      readonly trips: readonly Trip[];
    }
  | {
      readonly type: "snapshot-complete";
    }
  | {
      readonly type: "positions";
      readonly requestId: number;
      readonly instant: number;
      readonly count: number;
      readonly geojson: PositionsFeatureCollection;
    }
  | {
      readonly type: "board";
      readonly requestId: number;
      readonly stationCode: string;
      readonly instant: number;
      readonly entries: readonly BoardEntry[];
    }
  | {
      readonly type: "error";
      readonly requestId?: number;
      /** Only a failed schedule load is fatal; request errors are not. */
      readonly fatal?: boolean;
      readonly message: string;
    };

export interface WorkerHostDeps {
  readonly loadSnapshot: (dataBaseUrl?: string) => Promise<ScheduleSnapshot>;
  readonly post: (message: WorkerResponse) => void;
}

export interface WorkerHost {
  receive(request: WorkerRequest): void;
  whenIdle(): Promise<void>;
}

export function createWorkerHost(deps: WorkerHostDeps): WorkerHost {
  let snapshot: ScheduleSnapshot | null = null;
  let initialising: Promise<void> | null = null;
  // A board request made before readiness is kept (latest wins) and answered
  // once the snapshot lands. Positions are NOT queued: they are requested every
  // frame, so replaying a backlog would be pure waste.
  let pendingBoard: Extract<WorkerRequest, { type: "board" }> | null = null;

  const announceReady = (loaded: ScheduleSnapshot): void => {
    const segmentKeys = new Set<string>();
    for (const trip of loaded.trips) {
      for (const segment of trip.segments) {
        const [a, b] = [segment.fromCode, segment.toCode].sort();
        segmentKeys.add(`${a}|${b}`);
      }
    }
    const rail = railNetworkGeoJSON(loaded.trips);
    const stationPoints = stationsGeoJSON(loaded.stations.values());
    const { trips, stations: _stationMap, ...meta } = loaded;
    deps.post({
      type: "ready",
      snapshotMetaJson: JSON.stringify(meta),
      railJson: JSON.stringify(rail),
      stationsJson: JSON.stringify([...loaded.stations.entries()]),
      railCount: rail.features.length,
      stationCount: stationPoints.features.length,
      versionName: loaded.versionName,
      effectiveFrom: loaded.effectiveFrom,
      effectiveTo: loaded.effectiveTo,
      contentHash: loaded.contentHash,
      maxDayOffset: loaded.maxDayOffset,
      trips: loaded.trips.length,
      segments: segmentKeys.size,
      stations: loaded.stations.size,
      attribution: loaded.attribution,
    });

    // Stream the trips in small JSON chunks: each message is parsed by the
    // page in its own task, below the long-task threshold.
    const CHUNK = 10;
    const total = Math.ceil(loaded.trips.length / CHUNK);
    for (let index = 0; index < total; index += 1) {
      deps.post({
        type: "trips-chunk",
        index,
        total,
        trips: loaded.trips.slice(index * CHUNK, (index + 1) * CHUNK),
      });
    }
    deps.post({ type: "snapshot-complete" });
  };

  const runner = createLatestRunner<Extract<WorkerRequest, { type: "positions" }>>(
    async (request) => {
      // Guarded by `receive`; the snapshot cannot become null again.
      if (snapshot === null) return;
      const positions = positionsAt(
        snapshot,
        request.instant,
        request.policy ?? snapshot.policy,
      );
      const geojson = toPositionsGeoJSON(positions);
      deps.post({
        type: "positions",
        requestId: request.requestId,
        instant: request.instant,
        count: positions.length,
        geojson,
      });
    },
  );

  const answerBoard = (request: Extract<WorkerRequest, { type: "board" }>): void => {
    if (snapshot === null) {
      pendingBoard = request;
      return;
    }
    deps.post({
      type: "board",
      requestId: request.requestId,
      stationCode: request.stationCode,
      instant: request.instant,
      entries: stationBoard(
        snapshot,
        request.stationCode,
        request.instant,
        request.policy ?? snapshot.policy,
      ),
    });
  };

  const loadOnce = (dataBaseUrl?: string): Promise<void> => {
    if (initialising === null) {
      initialising = deps
        .loadSnapshot(dataBaseUrl)
        .then((loaded) => {
          snapshot = loaded;
          announceReady(loaded);
          const queued = pendingBoard;
          pendingBoard = null;
          if (queued) answerBoard(queued);
        })
        .catch((error: unknown) => {
          initialising = null;
          const queued = pendingBoard;
          pendingBoard = null;
          deps.post({
            type: "error",
            fatal: true,
            message: String(error),
            ...(queued ? { requestId: queued.requestId } : {}),
          });
        });
    }
    return initialising;
  };

  return {
    receive(request: WorkerRequest): void {
      if (request.type === "init") {
        void loadOnce(request.dataBaseUrl);
        return;
      }
      if (request.type === "board") {
        answerBoard(request);
        return;
      }
      if (request.type === "positions") {
        if (snapshot === null) {
          deps.post({ type: "not-ready", requestId: request.requestId });
          return;
        }
        runner.submit(request);
        return;
      }
      // A consumer that never called init gets a clear error rather than a
      // surprise network load: the snapshot lifecycle stays explicit.
      deps.post({
        type: "error",
        message: `unknown request: ${String((request as { type: string }).type)}`,
      });
    },
    whenIdle(): Promise<void> {
      return (initialising ?? Promise.resolve()).then(() => runner.whenIdle());
    },
  };
}

/** Policy used when a request omits one; mirrors the engine defaults. */
export const WORKER_DEFAULT_POLICY = DEFAULT_POLICY;
