/**
 * The app shell.
 *
 * The map is the star: it fills the viewport and everything else floats above
 * it. There is deliberately no top banner and no footer disclaimer bar — the
 * estimate status lives in the top-right pill and the full text in "Tentang"
 * (ADR 002 amendment, 2026-11-23).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createWorkerClient, WATCHDOG_TIMEOUT_MS, type WorkerClient } from "./worker/client";
import type { WorkerResponse } from "./worker/host";
import { positionsAt } from "./engine/position";
import { stationBoard } from "./engine/queries";
import { wibFromEpochMs } from "./engine/time";
import {
  DEFAULT_ACCEL_MPS2,
  DEFAULT_DECEL_MPS2,
  MOTION_MODEL_V2,
  type Policy,
  type ScheduleSnapshot,
  type Station,
  type TrainPosition,
  type Trip,
} from "./engine/types";
import { LiveMap, cameraPadding, type MapStatus } from "./map/LiveMap";
import { BASEMAPS, OVERLAYS, type BasemapId, type OverlayId } from "./map/sources";
import {
  advance,
  backToLive,
  liveInstant,
  nudge,
  scrubTo,
  withPlaying,
  withSpeed,
  type ClockState,
  type ReplaySpeed,
} from "./map/clock";
import { statusPillLabel } from "./engine/schedule";
import {
  AboutButton,
  FilterButton,
  FilterPopover,
  LayersButton,
  LayersPopover,
  SearchPill,
  StatusPill,
} from "./components/controls";
import { AboutModal } from "./components/AboutModal";
import { SearchPanel } from "./components/SearchPanel";
import { StationBoard } from "./components/StationBoard";
import { TrainInspector } from "./components/TrainInspector";
import { TimeTravelDock, dateLabel } from "./components/TimeTravelDock";
import { OverlayLegend, isOverlayActive } from "./components/OverlayLegend";
import type { BoardEntry } from "./engine/queries";
import type {
  PositionsFeature,
  PositionsFeatureCollection,
} from "./worker/geojson";

/**
 * Boot is about the SCHEDULE, not the map. Keeping those two lifecycles apart
 * is what stopped a style-load event from pretending the schedule was ready,
 * and a transient worker message from pretending it had failed.
 */
type BootState = "booting" | "loading" | "ready" | "failed";

interface SelectedStation {
  readonly code: string;
  readonly name: string;
}

interface PanRequest {
  readonly lat: number;
  readonly lon: number;
  readonly code: string;
  readonly at: number;
}

interface AppState {
  readonly snapshot: ScheduleSnapshot | null;
  readonly railUrl: string | null;
  readonly stationsUrl: string | null;
  readonly railCount: number;
  readonly stationCount: number;
  readonly boot: BootState;
  readonly bootError: string | null;
  readonly clock: ClockState;
  readonly selectedTripId: string | null;
  readonly selectedStation: SelectedStation | null;
  readonly board: readonly BoardEntry[] | null;
  readonly boardLoading: boolean;
  readonly showFakultatif: boolean;
  readonly basemap: BasemapId;
  readonly overlay: OverlayId;
  readonly layersOpen: boolean;
  readonly filterOpen: boolean;
  readonly aboutOpen: boolean;
  readonly timelineExpanded: boolean;
  readonly following: boolean;
  readonly searchOpen: boolean;
  readonly searchQuery: string;
  readonly tilesNotice: string | null;
  /** Non-blocking degraded warning (B3); nil when the schedule is whole. */
  readonly degradedNotice: string | null;
  readonly trainCount: number;
  readonly telemetry: TrainPosition | null;
  readonly trains: PositionsFeatureCollection | null;
  readonly panRequest: PanRequest | null;
}

const INITIAL: AppState = {
  snapshot: null,
  railUrl: null,
  stationsUrl: null,
  railCount: 0,
  stationCount: 0,
  boot: "booting",
  bootError: null,
  clock: liveInstant(Date.now()),
  selectedTripId: null,
  selectedStation: null,
  board: null,
  boardLoading: false,
  showFakultatif: false,
  basemap: BASEMAPS.default,
  overlay: OVERLAYS.default,
  layersOpen: false,
  filterOpen: false,
  aboutOpen: false,
  timelineExpanded: false,
  following: false,
  searchOpen: false,
  searchQuery: "",
  tilesNotice: null,
  degradedNotice: null,
  trainCount: 0,
  telemetry: null,
  trains: null,
  panRequest: null,
};

function policyFor(snapshot: ScheduleSnapshot | null, showFakultatif: boolean): Policy {
  const base = snapshot?.policy;
  return {
    calendar_policy: base?.calendar_policy ?? "regular_daily_assumed",
    show_fakultatif: showFakultatif,
    enforce_effective_from: false,
    geometry_policy: base?.geometry_policy ?? "complete_and_estimated",
    motion_model: base?.motion_model ?? MOTION_MODEL_V2,
    accel_time_s: base?.accel_time_s ?? 60,
    accel_mps2: base?.accel_mps2 ?? DEFAULT_ACCEL_MPS2,
    decel_mps2: base?.decel_mps2 ?? DEFAULT_DECEL_MPS2,
    origin_lead_s: base?.origin_lead_s ?? 0,
    terminal_linger_s: base?.terminal_linger_s ?? 0,
    max_day_offset: base?.max_day_offset ?? 2,
  };
}

function featureToPosition(feature: PositionsFeature): TrainPosition {
  const p = feature.properties;
  return {
    tripId: p.tripId,
    trainNo: p.trainNo,
    name: p.name,
    relation: p.relation,
    book: p.book,
    lat: feature.geometry.coordinates[1],
    lon: feature.geometry.coordinates[0],
    bearing: p.bearing,
    status: p.status as TrainPosition["status"],
    sM: p.sM,
    fromCode: p.fromCode,
    toCode: p.toCode,
    nextStopCode: p.nextStopCode,
    nextStopTime: p.nextStopTime,
    speedKmh: p.speedKmh,
    estimated: true,
    coarse: p.coarse,
    hasBypassedWaypoints: p.hasBypassedWaypoints,
    hasStraightLineSegment: p.hasStraightLineSegment,
    serviceClass: p.serviceClass as TrainPosition["serviceClass"],
    motionModel: p.motionModel as TrainPosition["motionModel"],
    trackSpeedLimitKmh: p.trackSpeedLimitKmh ?? null,
    taspatConflict: Boolean(p.taspatConflict),
    serviceDate: (p as { serviceDate?: string }).serviceDate ?? "",
    elapsedS: (p as { elapsedS?: number }).elapsedS ?? 0,
    currentLegIndex: (p as { currentLegIndex?: number }).currentLegIndex ?? 0,
    etaS: (p as { etaS?: number | null }).etaS ?? null,
    progress: (p as { progress?: number }).progress ?? 0,
  };
}

/**
 * How often the map asks for new positions. ~10 Hz (100 ms): smooth enough
 * to hit <= 20 ms p95 without flooding React. Configurable via
 * VITE_POSITION_INTERVAL_MS for experiments; DOM/React card work stays
 * throttled to ~1 Hz regardless of this data cadence.
 */
const DEFAULT_POSITION_INTERVAL_MS = 100;
const POSITION_INTERVAL_LIVE_MS =
  Number(import.meta.env.VITE_POSITION_INTERVAL_MS) || DEFAULT_POSITION_INTERVAL_MS;

export function App(): React.ReactElement {
  const [state, setState] = useState<AppState>(INITIAL);
  const snapshotRef = useRef<ScheduleSnapshot | null>(null);
  const clientRef = useRef<WorkerClient | null>(null);
  // The "masih memuat…" hint appears halfway to the watchdog so a slow network
  // is not immediately presented as a failure. Tracked as state because it has
  // to re-render; reset whenever a new boot starts.
  const [slowLoad, setSlowLoad] = useState(false);
  // Focus the retry button when the failed card appears — otherwise keyboard
  // and screen-reader users land on <body> with no path to retry.
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const instantRef = useRef(Date.now());
  const clockRef = useRef<ClockState>(state.clock);
  const telemetryThrottle = useRef(0);
  const layersTriggerRef = useRef<HTMLButtonElement | null>(null);
  const filterTriggerRef = useRef<HTMLButtonElement | null>(null);
  const selectedTripIdRef = useRef<string | null>(state.selectedTripId);
  selectedTripIdRef.current = state.selectedTripId;

  const set = useCallback((patch: Partial<AppState>) => {
    setState((previous) => {
      if (patch.clock) clockRef.current = patch.clock;
      return { ...previous, ...patch };
    });
  }, []);

  const mapRef = useRef<import("maplibre-gl").Map | null>(null);
  // The schedule is streamed: meta + stations arrive first, then trips in small
  // chunks, then `snapshot-complete`. Nothing is published until it is whole.
  const pendingMeta = useRef<{
    meta: Omit<ScheduleSnapshot, "stations" | "trips">;
    stations: Map<string, Station>;
  } | null>(null);
  const pendingTrips = useRef<Trip[]>([]);
  const snapshotComplete = useRef(false);

  // --- worker ---
  useEffect(() => {
    let cancelled = false;
    const worker = new Worker(new URL("./worker/positions.worker.ts", import.meta.url), {
      type: "module",
    });

    const buildIfReady = (): void => {
      if (!snapshotComplete.current) return;
      const pending = pendingMeta.current;
      if (!pending) return;
      const snapshot: ScheduleSnapshot = {
        ...pending.meta,
        stations: pending.stations,
        trips: pendingTrips.current,
      };
      snapshotRef.current = snapshot;
      set({ snapshot });
      pendingMeta.current = null;
      pendingTrips.current = [];
    };

    const handlers = {
      onReady: (response: Extract<WorkerResponse, { type: "ready" }>) => {
        if (cancelled) return;
        // B3 minimal shape validation — deliberately NOT a validator dependency.
        // `snapshotMetaJson` MUST decode to an object with the meta keys, and
        // `stationsJson` MUST decode to an array of [code, station] pairs.
        // Anything else is treated as data corruption rather than a shape the
        // app can guess at (Hard Rule 1).
        const metaRaw = JSON.parse(response.snapshotMetaJson) as Record<string, unknown>;
        if (
          typeof metaRaw !== "object" ||
          metaRaw === null ||
          !Array.isArray(metaRaw) === false
        ) {
          setSlowLoad(false);
          set({ boot: "failed", bootError: "Data jadwal rusak (meta tidak valid)." });
          return;
        }
        const stationsRaw = JSON.parse(response.stationsJson) as unknown;
        if (!Array.isArray(stationsRaw)) {
          setSlowLoad(false);
          set({
            boot: "failed",
            bootError: "Data jadwal rusak (daftar stasiun tidak valid).",
          });
          return;
        }
        pendingMeta.current = {
          meta: metaRaw as Omit<ScheduleSnapshot, "stations" | "trips">,
          stations: new Map(
            (stationsRaw as Array<[string, Station]>).filter(
              (entry): entry is [string, Station] =>
                Array.isArray(entry) && typeof entry[0] === "string" && entry[1] !== null,
            ),
          ),
        };
        pendingTrips.current = [];
        snapshotComplete.current = false;
        const railUrl = URL.createObjectURL(
          new Blob([response.railJson], { type: "application/json" }),
        );
        const stationsUrl = URL.createObjectURL(
          new Blob([response.stationsJson], { type: "application/json" }),
        );
        // The map can start fetching its geometry now; the app stays in
        // `loading` until the trips are all here.
        setSlowLoad(false);
        set({
          railUrl,
          stationsUrl,
          railCount: response.railCount,
          stationCount: response.stationCount,
          boot: "ready",
          bootError: null,
        });
        // The worker has the schedule: positions and the map can start now.
        // The trips stream in for search/inspector a few hundred ms later.
        performance.mark("gapeka:schedule-ready");
      },
      onTripsChunk: (response: Extract<WorkerResponse, { type: "trips-chunk" }>) => {
        if (cancelled) return;
        pendingTrips.current.push(...response.trips);
      },
      onSnapshotComplete: () => {
        if (cancelled) return;
        snapshotComplete.current = true;
        buildIfReady();
      },
      onPositions: (response: Extract<WorkerResponse, { type: "positions" }>) => {
        if (cancelled) return;
        set({ trains: response.geojson, trainCount: response.count });
        const nowMs = Date.now();
        // Telemetry is the panel's source of service-date-relative truth.
        // The 1 Hz throttle is for heavy DOM/React work; a freshly selected
        // trip must get its first telemetry immediately, otherwise the panel
        // falls back to wall clock for the first second.
        const selected = selectedTripIdRef.current;
        if (
          selected &&
          (nowMs - telemetryThrottle.current >= 1_000 ||
            telemetryThrottle.current === 0)
        ) {
          telemetryThrottle.current = nowMs;
          const feature = response.geojson.features.find(
            (entry) => entry.id === selected,
          );
          set({ telemetry: feature ? featureToPosition(feature) : null });
        }
      },
      onBoard: (response: Extract<WorkerResponse, { type: "board" }>) => {
        if (!cancelled) set({ board: response.entries, boardLoading: false });
      },
      onNotReady: () => {
        // A positions request that raced the load. The loop asks again on its
        // next tick; nothing to surface to the user.
      },
      onError: (response: Extract<WorkerResponse, { type: "error" }>) => {
        if (cancelled) return;
        if (response.fatal) {
          setSlowLoad(false);
          set({ boot: "failed", bootError: response.message });
        } else {
          console.error("[worker]", response.message);
        }
      },
    };

    const slowHint = window.setTimeout(
      () => {
        if (!cancelled) setSlowLoad(true);
      },
      Math.floor(WATCHDOG_TIMEOUT_MS / 2),
    );

    const { client, cancelWatchdog } = createWorkerClient(worker, handlers);
    clientRef.current = client;
    setSlowLoad(false);
    set({ boot: "loading" });
    // Resolve against the DOCUMENT, not the worker script: inside a worker a
    // relative URL points at /assets/, which breaks a sub-path deployment.
    client.init(new URL("data", document.baseURI).href);

    return () => {
      cancelled = true;
      window.clearTimeout(slowHint);
      // Disarm first so the watchdog cannot fire while this effect unmounts.
      cancelWatchdog();
      worker.terminate();
      clientRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- live loop: ask the worker, never compute positions locally ---
  //
  // IMPORTANT: `requestAnimationFrame` hands us a DOMHighResTimeStamp measured
  // since page load, NOT an epoch millisecond. The instant sent to the worker
  // must be epoch time, so the loop always derives it from `Date.now()` and
  // uses the rAF timestamp only as a frame counter. Feeding the rAF timestamp
  // into `wibFromEpochMs` produced 1970-01-01.
  useEffect(() => {
    let cancelled = false;
    let lastTick = Date.now();
    let lastRequestAt = 0;

    const tick = (): void => {
      if (cancelled) return;
      const clock = clockRef.current;
      const nowMs = Date.now();
      const elapsed = nowMs - lastTick;
      lastTick = nowMs;

      let instant = nowMs;
      if (clock.mode === "sim") {
        const advanced = clock.playing ? advance(clock, elapsed, nowMs) : clock;
        instant = advanced.instant;
        if (advanced.instant !== clock.instant) {
          clockRef.current = advanced;
          setState((previous) => ({ ...previous, clock: advanced }));
        }
      } else {
        // Live: the instant IS the wall clock; nothing to store.
        clockRef.current = { ...clock, instant: nowMs };
      }
      instantRef.current = instant;
      // ~10 Hz data cadence (configurable). The previous 1 Hz / 4 Hz cadence
      // left the marker stuck between samples with no interpolation.
      const interval = POSITION_INTERVAL_LIVE_MS;
      if (bootRef.current === "ready" && nowMs - lastRequestAt >= interval) {
        lastRequestAt = nowMs;
        clientRef.current?.requestPositions(
          instant,
          policyFor(snapshotRef.current, stateRef.current.showFakultatif),
        );
      }
      requestAnimationFrame(tick);
    };

    const raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.showFakultatif]);

  useEffect(() => {
    if (state.boot === "failed") retryButtonRef.current?.focus();
  }, [state.boot]);

  const stateRef = useRef(state);
  stateRef.current = state;
  const bootRef = useRef(state.boot);
  bootRef.current = state.boot;

  // Escape dismisses the top active layer, in order:
  // search dropdown > layers popover > about modal > inspector/board.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      const current = stateRef.current;
      if (current.searchOpen) {
        set({ searchOpen: false });
        return;
      }
      if (current.filterOpen) {
        set({ filterOpen: false });
        return;
      }
      if (current.layersOpen) {
        set({ layersOpen: false });
        return;
      }
      if (current.aboutOpen) {
        set({ aboutOpen: false });
        return;
      }
      if (current.selectedTripId || current.selectedStation) {
        set({
          selectedTripId: null,
          selectedStation: null,
          board: null,
          telemetry: null,
        });
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [set]);

  const selectedTrip = useMemo(() => {
    if (!state.snapshot || !state.selectedTripId) return null;
    return state.snapshot.trips.find((trip) => trip.tripId === state.selectedTripId) ?? null;
  }, [state.snapshot, state.selectedTripId]);

  const selectedPosition = useMemo(() => {
    // Bug A (telemetry gap): compute the selected trip's position directly
    // from the engine (snapshot + instant + policy), independent of the
    // viewport/filter camera. Workers may hide fakultatif trips from the
    // GeoJSON (show_fakultatif=false default), leaving telemetry null for a
    // selected 260F — but the panel must still show its leg/ETA/progress.
    if (!state.snapshot || !state.selectedTripId) return state.telemetry ?? null;
    const trip = state.snapshot.trips.find((entry) => entry.tripId === state.selectedTripId);
    if (!trip) return state.telemetry ?? null;
    // Prefer the worker telemetry when it matches (it is the canonical
    // viewport-filtered count); fall back to a direct engine compute for
    // the selected trip only (1 trip, cheap).
    if (state.telemetry?.tripId === state.selectedTripId) return state.telemetry;
    const instant = instantRef.current;
    // The selected trip is shown because the user explicitly selected it, so
    // fakultatif/unknown filtering does not apply (same as worker's allow
    // policy for panel selection).
    const policy = policyFor(state.snapshot, true);
    const computed = positionsAt(state.snapshot, instant, policy)
      .find((entry) => entry.tripId === state.selectedTripId);
    return computed ?? state.telemetry ?? null;
  }, [state.snapshot, state.selectedTripId, state.telemetry, state.clock.instant, state.showFakultatif]);

  const elapsed = useMemo(() => {
    // Bug A: service-date-relative elapsed_s from the engine ONLY.
    // Wall clock is not a fallback: before telemetry the panel shows
    // "Memuat posisi…" and the stop list without highlight/ETA/progress.
    if (selectedPosition?.elapsedS !== undefined && selectedPosition.elapsedS > 0) {
      return selectedPosition.elapsedS;
    }
    return 0;
  }, [selectedPosition?.elapsedS]);

  const pillLabel = useMemo(() => {
    const base = statusPillLabel(wibFromEpochMs(state.clock.instant).secondsOfDay);
    return state.clock.mode === "live" ? base : base.replace("Live", "Simulasi");
  }, [state.clock.instant, state.clock.mode]);

  const onSelectTrain = useCallback(
    (tripId: string) => {
      set({
        selectedTripId: tripId,
        selectedStation: null,
        board: null,
        timelineExpanded: false,
        searchOpen: false,
        searchQuery: "",
      });
    },
    [set],
  );

  const onSelectStation = useCallback(
    (code: string, name: string) => {
      set({
        selectedStation: { code, name },
        selectedTripId: null,
        board: [],
        boardLoading: true,
        searchOpen: false,
        searchQuery: "",
      });
    },
    [set],
  );

  // Load the board whenever a station is selected.
  useEffect(() => {
    const station = state.selectedStation;
    if (!station || !state.snapshot) return;
    const entries = stationBoard(
      state.snapshot,
      station.code,
      instantRef.current,
      policyFor(state.snapshot, state.showFakultatif),
    );
    set({ board: entries, boardLoading: false });
  }, [state.selectedStation, state.snapshot, state.showFakultatif, set]);

  const onTrainClick = useCallback(
    (tripId: string) => onSelectTrain(tripId),
    [onSelectTrain],
  );

  const onStationClick = useCallback(
    (code: string) => {
      const name = state.snapshot?.stations.get(code)?.officialName ?? code;
      onSelectStation(code, name);
    },
    [onSelectStation, state.snapshot],
  );

  // Free the blob URLs if they are replaced or the app unmounts.
  useEffect(() => {
    return () => {
      if (state.railUrl) URL.revokeObjectURL(state.railUrl);
      if (state.stationsUrl) URL.revokeObjectURL(state.stationsUrl);
    };
  }, [state.railUrl, state.stationsUrl]);

  const onTilesWarning = useCallback(
    (message: string | null) => {
      set({ tilesNotice: message });
    },
    [set],
  );

  // Map lifecycle is reported for observability only; it must never change the
  // schedule's boot state.
  const onStatus = useCallback((_status: MapStatus) => {}, []);

  const scrub = useCallback(
    (minutesOfDay: number) => {
      const clock = scrubTo(
        clockRef.current,
        Math.floor(minutesOfDay / 60),
        minutesOfDay % 60,
      );
      clockRef.current = clock;
      set({ clock });
    },
    [set],
  );

  const nudgeBy = useCallback(
    (minutes: number) => {
      const clock = nudge(clockRef.current, minutes);
      clockRef.current = clock;
      set({ clock });
    },
    [set],
  );

  const togglePlay = useCallback(() => {
    const clock = withPlaying(clockRef.current, !clockRef.current.playing);
    clockRef.current = clock;
    set({ clock });
  }, [set]);

  const changeSpeed = useCallback(
    (speed: ReplaySpeed) => {
      const current = clockRef.current;
      const clock = withSpeed(
        current.mode === "live" ? { ...current, mode: "sim" as const, playing: true } : current,
        speed,
      );
      clockRef.current = clock;
      set({ clock });
    },
    [set],
  );

  const backToLiveNow = useCallback(() => {
    const clock = backToLive(clockRef.current, Date.now());
    clockRef.current = clock;
    set({ clock });
  }, [set]);

  const setDate = useCallback(
    (iso: string) => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
      if (!match) return;
      const sod = wibFromEpochMs(clockRef.current.instant).secondsOfDay;
      const instant =
        Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) -
        7 * 3600 * 1000 +
        sod * 1000;
      const clock: ClockState = {
        ...clockRef.current,
        mode: "sim",
        instant,
        playing: false,
      };
      clockRef.current = clock;
      set({ clock });
    },
    [set],
  );

  const onPanTo = useCallback(
    (lat: number, lon: number, code: string) => {
      set({ panRequest: { lat, lon, code, at: Date.now() } });
    },
    [set],
  );

  // Pan the map to a station clicked in the inspector timeline.
  useEffect(() => {
    const request = state.panRequest;
    if (!request) return;
    mapRef.current?.easeTo({
      center: [request.lon, request.lat],
      zoom: 12,
      // Keep the station in the visible map window on a phone, above the
      // bottom-anchored inspector/board.
      padding: cameraPadding(),
      duration: 600,
      essential: true,
    });
  }, [state.panRequest]);

  return (
    <div
      className="relative h-[100dvh] w-[100vw] overflow-hidden bg-neutral-100"
      data-boot-state={state.boot}
      data-snapshot-trips={state.snapshot?.trips.length ?? 0}
      data-snapshot-stations={state.snapshot?.stations.size ?? 0}
      data-selected-trip={state.selectedTripId ?? ""}
      data-selected-telemetry={
        selectedPosition ? `${selectedPosition.elapsedS}:${selectedPosition.serviceDate}` : ""
      }
    >
      {/* Z-index scale:
          modal (Tentang)  z-50 > search + layers popover  z-40 >
          status pill  z-30 > inspector / board / dock / legend  z-20.
          No parent creates a stacking context that traps the dropdown. */}
      <div className="absolute inset-0 -z-0">
        <LiveMap
          snapshot={state.snapshot}
          railUrl={state.railUrl}
          stationsUrl={state.stationsUrl}
          railCount={state.railCount}
          stationCount={state.stationCount}
          selectedTripId={state.selectedTripId}
          basemap={state.basemap}
          overlay={state.overlay}
          trains={state.trains}
          positionIntervalMs={
            state.clock.mode === "sim" && state.clock.playing ? 250 : 1_000
          }
          follow={state.following}
          onTrainClick={onTrainClick}
          onStationClick={onStationClick}
          onTilesWarning={onTilesWarning}
          onStatus={onStatus}
          // Auto-return model (2026-12-01): dragging pauses tracking inside
          // LiveMap and dragend re-acquires; follow stays ON. `onDrag` is
          // therefore no longer invoked by LiveMap; kept as a no-op so a
          // backport/older LiveMap build cannot flip `following` off and
          // fight the re-acquire.
          onDrag={() => undefined}
          onInstance={(map) => {
            mapRef.current = map;
          }}
        />
      </div>

      {/* Top controls. One pointer-events-none wrapper; only real controls
          re-enable events, so the bar never swallows map clicks.
          Row 1: [search (flex-1 min-w-0)] [filter] [tentang]
          Row 2 (mobile): [status pill] ......... [layers]
          Desktop: row 1 left keeps search/filter/tentang, right keeps
          status pill + layers on the same line, generously spaced. */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-40 flex flex-col gap-2 p-3 sm:p-4">
        <div className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="pointer-events-auto min-w-0 flex-1 sm:max-w-sm">
              <SearchPill
                query={state.searchQuery}
                onChange={(value) =>
                  set({ searchQuery: value, searchOpen: value.trim().length > 0 })
                }
                onClear={() => set({ searchQuery: "", searchOpen: false })}
              />
            </div>
            <div className="pointer-events-auto relative flex shrink-0 items-center gap-2">
              <FilterButton
                buttonRef={filterTriggerRef}
                active={state.showFakultatif}
                open={state.filterOpen}
                onToggle={() => set({ filterOpen: !state.filterOpen })}
              />
              <FilterPopover
                open={state.filterOpen}
                showFakultatif={state.showFakultatif}
                onSet={(value) => set({ showFakultatif: value })}
                onClose={() => set({ filterOpen: false })}
                triggerRef={filterTriggerRef}
              />
              <AboutButton onOpen={() => set({ aboutOpen: true })} />
            </div>
          </div>

          {/* Desktop cluster (>= lg). */}
          <div className="hidden shrink-0 items-start gap-2 lg:flex">
            <div className="pointer-events-auto">
              <StatusPill
                mode={state.clock.mode}
                label={pillLabel}
                dateLabel={dateLabel(state.clock.instant)}
                activeCount={state.trainCount}
                snapshotReady={state.boot === "ready"}
                loading={state.boot === "booting" || state.boot === "loading"}
                notice={state.tilesNotice}
              />
            </div>
            <div className="pointer-events-auto relative">
              <LayersButton
                buttonRef={layersTriggerRef}
                onToggle={() => set({ layersOpen: !state.layersOpen })}
              />
              <LayersPopover
                open={state.layersOpen}
                basemap={state.basemap}
                overlay={state.overlay}
                onBasemap={(basemap) => set({ basemap, layersOpen: false })}
                onOverlay={(overlay) => set({ overlay, layersOpen: false })}
                onClose={() => set({ layersOpen: false })}
                triggerRef={layersTriggerRef}
              />
            </div>
          </div>
        </div>

        {/* Mobile/tablet row 2: status pill left, layers right. Never
            overlaps row 1 because it is a sibling in the same flow. */}
        <div className="flex items-center justify-between gap-2 lg:hidden">
          <div className="pointer-events-auto min-w-0">
            <StatusPill
              mode={state.clock.mode}
              label={pillLabel}
              dateLabel={dateLabel(state.clock.instant)}
              activeCount={state.trainCount}
              snapshotReady={state.boot === "ready"}
              loading={state.boot === "booting" || state.boot === "loading"}
              notice={state.tilesNotice}
            />
          </div>
          <div className="pointer-events-auto relative shrink-0">
            <LayersButton
              onToggle={() => set({ layersOpen: !state.layersOpen })}
            />
            <LayersPopover
              open={state.layersOpen}
              basemap={state.basemap}
              overlay={state.overlay}
              onBasemap={(basemap) => set({ basemap, layersOpen: false })}
              onOverlay={(overlay) => set({ overlay, layersOpen: false })}
              onClose={() => set({ layersOpen: false })}
            />
          </div>
        </div>

        {/* Search results float above everything except the About modal. */}
        {state.searchOpen ? (
          <div className="pointer-events-none mt-1 max-w-sm">
            <SearchPanel
              snapshot={state.snapshot}
              query={state.searchQuery}
              open
              onSelectTrain={onSelectTrain}
              onSelectStation={onSelectStation}
              onClose={() => set({ searchOpen: false })}
            />
          </div>
        ) : null}
      </div>

      {/* Inspector. Desktop: fixed below the top stack (never moves when Search
          opens — the dropdown floats over it at z-40 > z-20). Mobile: anchored
          to the BOTTOM above the time-travel dock, so the compact card leaves
          the upper map and the selected train visible; expanded it grows upward
          and stops below Row 2. */}
      {selectedTrip ? (
        <div className="pointer-events-none absolute inset-x-3 bottom-[78px] z-20 flex flex-col justify-end sm:inset-x-auto sm:bottom-auto sm:top-[76px] sm:left-4 sm:flex-row sm:items-start sm:justify-start">
          <TrainInspector
            trip={selectedTrip}
            position={selectedPosition}
            elapsed={elapsed}
            snapshot={state.snapshot!}
            expanded={state.timelineExpanded}
            following={state.following}
            onToggleExpanded={() => set({ timelineExpanded: !state.timelineExpanded })}
            onClose={() => set({ selectedTripId: null, telemetry: null })}
            onFollow={() => set({ following: !state.following })}
            onStationClick={(code, name) => onSelectStation(code, name)}
            onOpenStationBoard={(code) =>
              onSelectStation(code, state.snapshot?.stations.get(code)?.officialName ?? code)
            }
            onPanTo={onPanTo}
          />
        </div>
      ) : null}

      {/* Station board shares the same geometry. */}
      {state.selectedStation ? (
        <div className="pointer-events-none absolute inset-x-3 bottom-[78px] z-20 flex flex-col justify-end sm:inset-x-auto sm:bottom-auto sm:top-[76px] sm:left-4 sm:flex-row sm:items-start sm:justify-start">
          <StationBoard
            code={state.selectedStation.code}
            name={state.selectedStation.name}
            located={
              state.snapshot?.stations.get(state.selectedStation.code)?.lat !== null &&
              state.snapshot?.stations.get(state.selectedStation.code)?.lat !== undefined
            }
            entries={state.board ?? []}
            loading={state.boardLoading}
            onClose={() => set({ selectedStation: null, board: null })}
            onSelectTrip={onSelectTrain}
            onShowFakultatif={() => set({ showFakultatif: true })}
          />
        </div>
      ) : null}

      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center pb-3 sm:pb-4">
        <TimeTravelDock
          mode={state.clock.mode}
          instant={state.clock.instant}
          playing={state.clock.playing}
          speed={state.clock.speed}
          disabled={state.boot !== "ready"}
          onScrub={scrub}
          onNudge={nudgeBy}
          onTogglePlay={togglePlay}
          onSpeed={changeSpeed}
          onBackToLive={backToLiveNow}
          onDate={setDate}
        />
      </div>

      {/* Bug 2: ORM mini-legend, only while an overlay is active.
          Bottom-right, above the dock. On desktop the inspector lives on the
          left, so both fit. On a phone the inspector/board spans nearly the
          full width, so the legend steps aside while a panel is open instead
          of covering the stop list; it returns when the panel closes. */}
      {isOverlayActive(state.overlay) ? (
        <div
          data-testid="overlay-legend"
          className={`pointer-events-none absolute right-3 bottom-24 z-20 justify-end sm:right-14 sm:bottom-20 ${
            selectedTrip || state.selectedStation ? "hidden lg:flex" : "flex"
          }`}
        >
          <OverlayLegend overlay={state.overlay} onClose={() => {}} />
        </div>
      ) : null}

      {state.degradedNotice && state.boot === "ready" ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-x-0 top-[72px] z-30 flex justify-center px-3"
        >
          <p className="pointer-events-auto max-w-md rounded-2xl border border-amber-200 bg-amber-50/95 px-4 py-2.5 text-[12.5px] leading-relaxed text-amber-900 shadow-lg backdrop-blur">
            {state.degradedNotice}
          </p>
        </div>
      ) : null}

      {state.boot === "booting" || state.boot === "loading" ? (
        <div
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center p-6"
          role="status"
          aria-live="polite"
        >
          <div className="flex items-center gap-3 rounded-2xl bg-white/95 px-5 py-4 shadow-lg backdrop-blur">
            <span
              aria-hidden="true"
              className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-200 border-t-blue-700"
            />
            <p className="text-[14px] font-medium text-neutral-700">
              Memuat jadwal Gapeka 2026…
            </p>
            {slowLoad ? (
              <span className="text-[12px] text-neutral-500">
                Masih memuat… koneksi Anda lambat, ini normal.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {state.boot === "failed" ? (
        <div
          className="absolute inset-0 z-30 flex items-center justify-center bg-neutral-50/80 p-6"
          role="alert"
        >
          <div className="max-w-sm rounded-3xl bg-white p-6 text-center shadow-lg">
            <h2 className="text-[16px] font-bold text-neutral-900">
              Jadwal tidak dapat dimuat
            </h2>
            <p className="mt-2 text-[13.5px] leading-relaxed text-neutral-600">
              Data jadwal gagal dimuat setelah beberapa percobaan. Periksa koneksi
              internet Anda lalu muat ulang halaman.
            </p>
            {/*
              Retry deliberately reloads the whole page. An in-place restart
              (terminate the worker, create a new one, reset the boot state)
              would have to also tear down and rebuild the MapLibre map —
              style, sources, layers, listeners — and a half-torn-down map is
              worse than a fresh one. `location.reload()` replaces everything
              with a known-good page, and the worker is recreated from scratch.
              This is a conscious, documented deviation from the commit message
              of c820ac2, which called the retry "in-place" (no amend made).
            */}
            <button
              ref={retryButtonRef}
              type="button"
              className="mt-4 inline-flex h-10 items-center rounded-full bg-blue-700 px-5 text-sm font-semibold text-white transition-colors hover:bg-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
              onClick={() => window.location.reload()}
            >
              Muat ulang
            </button>
          </div>
        </div>
      ) : null}

      <AboutModal
        open={state.aboutOpen}
        versionName={state.snapshot?.versionName ?? null}
        effectiveFrom={state.snapshot?.effectiveFrom ?? null}
        effectiveTo={state.snapshot?.effectiveTo ?? null}
        contentHash={state.snapshot?.contentHash ?? null}
        trips={state.snapshot?.trips.length ?? 0}
        segments={
          state.snapshot
            ? new Set(
                state.snapshot.trips.flatMap((trip) =>
                  trip.segments.map((segment) => `${segment.fromCode}|${segment.toCode}`),
                ),
              ).size
            : 0
        }
        stations={state.snapshot?.stations.size ?? 0}
        attribution={state.snapshot?.attribution ?? null}
        onClose={() => set({ aboutOpen: false })}
      />
    </div>
  );
}
