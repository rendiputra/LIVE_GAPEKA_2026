/**
 * The React side of the worker protocol.
 *
 * The worker evaluates positions off the main thread; this hook only patches the
 * store with the RESULTS. `trainsSource` etc. are deliberately not here — those
 * are written straight into MapLibre by the loop.
 */
import { useCallback, useEffect, useRef } from "react";

/**
 * Boot watchdog — the schedule is loaded INSIDE the worker, so a slow worker
 * is not a failure. This value is a compromise:
 *
 * - Offline failure modes are instant (404 / abort / throw), so a generous
 *   value costs nothing on the fast path: they fail via `onerror` long before
 *   this fires.
 * - A "live but never replies" worker can only be detected by this timer, so
 *   waiting forever is not an option (that is exactly the stuck-loading bug).
 * - Slow mobile networks are handled by two mitigations rather than a longer
 *   timeout: the UI shows a "masih memuat…" hint before the hard fail (see
 *   App.tsx), and `init` itself can be retried from the failed state.
 *
 * 30 s is long enough for a 1.1 MB schedule fetch on a slow network and short
 * enough that a dead worker does not leave the user staring at a spinner.
 */
export const WATCHDOG_TIMEOUT_MS = 30_000;
import type { PositionsFeatureCollection } from "./geojson";
import type { Policy } from "../engine/types";
import type { WorkerRequest, WorkerResponse } from "./host";

export interface WorkerClient {
  readonly requestPositions: (instant: number, policy?: Policy) => void;
  readonly requestBoard: (
    stationCode: string,
    instant: number,
    policy?: Policy,
  ) => void;
  readonly init: (dataBaseUrl?: string) => void;
}

export interface WorkerClientHandlers {
  readonly onReady: (response: Extract<WorkerResponse, { type: "ready" }>) => void;
  readonly onPositions: (
    response: Extract<WorkerResponse, { type: "positions" }>,
  ) => void;
  readonly onBoard: (response: Extract<WorkerResponse, { type: "board" }>) => void;
  readonly onNotReady: (response: Extract<WorkerResponse, { type: "not-ready" }>) => void;
  readonly onTripsChunk: (response: Extract<WorkerResponse, { type: "trips-chunk" }>) => void;
  readonly onSnapshotComplete: (
    response: Extract<WorkerResponse, { type: "snapshot-complete" }>,
  ) => void;
  readonly onError: (response: Extract<WorkerResponse, { type: "error" }>) => void;
}

function workerUrl(): string {
  return new URL("./positions.worker.ts", import.meta.url).toString();
}

export function createWorker(): Worker {
  return new Worker(workerUrl(), { type: "module" });
}

/**
 * Create a worker client with the latest-request guard. A response for a
 * superseded request id is ignored, which is what makes the worker's
 * latest-wins coalescing safe on the main thread.
 */
export function createWorkerClient(
  worker: Pick<
    Worker,
    "postMessage" | "addEventListener" | "removeEventListener" | "terminate"
  > & Partial<Pick<Worker, "onerror" | "onmessageerror">>,
  handlers: WorkerClientHandlers,
): { client: WorkerClient; latest: () => number; cancelWatchdog: () => void } {
  // ---------------------------------------------------------------------------
  // Boot watchdog
  //
  // A worker script that fails to load (404 / network abort / bad MIME) or that
  // throws during initialisation never posts a `ready` message — and the main
  // thread has no other signal that anything went wrong. Until now this means
  // the app sits on the loading card forever. So we arm a timer at init and
  // disarm it on the first `ready`; if it fires, the worker is reported as
  // dead via onError(fatal) so the UI can show the failed state and a retry.
  //
  // This is NOT a functional timeout on the data path: real progress (a
  // positions/trips message) also disarms the pending failure, only a totally
  // silent worker is treated as dead.
  // ---------------------------------------------------------------------------
  let terminated = false;
  let fatalReported = false;
  let sawReady = false;
  const watchdog = setTimeout(() => {
    if (terminated || fatalReported || sawReady) return;
    fatalReported = true;
    handlers.onError({
      type: "error",
      fatal: true,
      message:
        "Worker tidak menjawab (skema belum dimuat atau tidak ada sinyal)." +
        ` Memakainya lagi: ${(WATCHDOG_TIMEOUT_MS / 1000).toFixed(0)} detik tanpa respons.`,
    });
    terminateOnce();
  }, WATCHDOG_TIMEOUT_MS);
  // In environments without a DOM (unit tests, SSR), the timer must not keep
  // the process alive.
  if (typeof watchdog === "object" && watchdog !== null && "unref" in watchdog) {
    (watchdog as { unref: () => void }).unref();
  }

  const onWorkerError = (event: ErrorEvent | MessageEvent): void => {
    // A failed load surfaces as an ErrorEvent (with .message); a
    // deserialization failure surfaces as a MessageEvent with no message.
    if (terminated || fatalReported || sawReady) return;
    fatalReported = true;
    const raw =
      "message" in event && typeof (event as ErrorEvent).message === "string"
        ? (event as ErrorEvent).message
        : "gagal membaca pesan";
    handlers.onError({
      type: "error",
      fatal: true,
      message: `Worker gagal dimuat: ${raw}`,
    });
    terminateOnce();
  };

  // Use both handlers: onerror covers load/execution failures, onmessageerror
  // covers deserialization failures of posted messages.
  worker.onerror = onWorkerError;
  worker.onmessageerror = onWorkerError;

  // Once the first `ready` arrives, the watchdog is permanently off and the
  // normal message path takes over.
  // (Set in the dispatch below.)

  let requestId = 0;
  // Positions and board are independent request streams. A single "latest" id
  // let a positions request arriving after a board request supersede it, which
  // dropped the board answer.
  const latestPositions: { current: number } = { current: 0 };
  const latestBoard: { current: number } = { current: 0 };

  // Terminate at most once across all paths (fatal error, watchdog, hook
  // cleanup). `worker.terminate()` is itself idempotent on a real Worker, so
  // this is a guard against double-reporting the same death, not a guard
  // against a crash — it also makes the "exactly once" invariant testable
  // without a real Worker.
  const terminateOnce = (): void => {
    if (terminated) return;
    terminated = true;
    worker.terminate();
  };

  const dispatch = (response: WorkerResponse): void => {
    // Messages that arrive after the worker was terminated are stale; ignore
    // them so they cannot overwrite a state the UI has already left.
    if (terminated) return;
    switch (response.type) {
      case "ready":
        if (!sawReady) {
          sawReady = true;
          clearTimeout(watchdog);
        }
        handlers.onReady(response);
        return;
      case "positions":
        if (response.requestId !== latestPositions.current) return;
        handlers.onPositions(response);
        return;
      case "board":
        if (response.requestId !== latestBoard.current) return;
        handlers.onBoard(response);
        return;
      case "not-ready":
        if (response.requestId !== latestPositions.current) return;
        handlers.onNotReady(response);
        return;
      case "trips-chunk":
        handlers.onTripsChunk(response);
        return;
      case "snapshot-complete":
        handlers.onSnapshotComplete(response);
        return;
      case "error":
        handlers.onError(response);
        return;
      default:
        return;
    }
  };

  const onMessage = (event: MessageEvent<WorkerResponse>): void => {
    dispatch(event.data);
  };
  worker.addEventListener("message", onMessage as EventListener);

  const send = (request: WorkerRequest): void => {
    worker.postMessage(request);
  };

  const client: WorkerClient = {
    init: (dataBaseUrl?: string) =>
      send(dataBaseUrl === undefined ? { type: "init" } : { type: "init", dataBaseUrl }),
    requestPositions: (instant, policy) => {
      requestId += 1;
      latestPositions.current = requestId;
      send(
        policy === undefined
          ? { type: "positions", requestId, instant }
          : { type: "positions", requestId, instant, policy },
      );
    },
    requestBoard: (stationCode, instant, policy) => {
      requestId += 1;
      latestBoard.current = requestId;
      send(
        policy === undefined
          ? { type: "board", requestId, stationCode, instant }
          : { type: "board", requestId, stationCode, instant, policy },
      );
    },
  };

  const cancelWatchdog = (): void => {
    clearTimeout(watchdog);
    terminateOnce();
  };

  return { client, latest: () => latestPositions.current, cancelWatchdog };
}

/** React hook wrapper: owns the worker for the component's lifetime. */
export function useWorker(handlers: WorkerClientHandlers): WorkerClient | null {
  const workerRef = useRef<Worker | null>(null);
  const clientRef = useRef<WorkerClient | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const worker = createWorker();
    workerRef.current = worker;
    const { client, cancelWatchdog } = createWorkerClient(worker, {
      onReady: (response) => handlersRef.current.onReady(response),
      onPositions: (response) => handlersRef.current.onPositions(response),
      onBoard: (response) => handlersRef.current.onBoard(response),
      onNotReady: (response) => handlersRef.current.onNotReady(response),
      onTripsChunk: (response) => handlersRef.current.onTripsChunk(response),
      onSnapshotComplete: (response) => handlersRef.current.onSnapshotComplete(response),
      onError: (response) => handlersRef.current.onError(response),
    });
    clientRef.current = client;
    client.init();
    return () => {
      // Disarm the watchdog so StrictMode's double-mount cannot let the
      // terminated worker's timer report a phantom failure.
      cancelWatchdog();
      worker.terminate();
      workerRef.current = null;
      clientRef.current = null;
    };
  }, []);

  const requestPositions = useCallback((instant: number, policy?: Policy) => {
    clientRef.current?.requestPositions(instant, policy);
  }, []);
  const requestBoard = useCallback(
    (stationCode: string, instant: number, policy?: Policy) => {
      clientRef.current?.requestBoard(stationCode, instant, policy);
    },
    [],
  );
  const init = useCallback(() => clientRef.current?.init(), []);

  return { requestPositions, requestBoard, init };
}

export type { PositionsFeatureCollection, Policy };
