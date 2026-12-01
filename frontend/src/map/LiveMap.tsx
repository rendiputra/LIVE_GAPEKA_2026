/**
 * The MapLibre map: every entity rendered in WebGL, never React DOM.
 *
 * The frames it draws come from the Web Worker (the ADR 011 design); this
 * component only receives GeoJSON and writes it into the sources. Position
 * maths never runs here.
 */
import { useCallback, useEffect, useRef } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { BASEMAPS, buildTileSource, styleLayers, type BasemapId, type OverlayId } from "./sources";
import { routeGeoJSON } from "./layers";
import { pointOnTrip } from "../engine/position";
import { tweenAlongRoute, tweenPositions } from "./tween";
import type { ScheduleSnapshot, TrainPosition } from "../engine/types";
import type { PositionsFeatureCollection } from "../worker/geojson";

export interface MapStatus {
  readonly status: "loading" | "ready" | "error";
  readonly error: string | null;
}

export interface LiveMapProps {
  readonly snapshot: ScheduleSnapshot | null;
  readonly railUrl: string | null;
  readonly stationsUrl: string | null;
  readonly railCount: number;
  readonly stationCount: number;
  readonly selectedTripId: string | null;
  readonly basemap: BasemapId;
  readonly overlay: OverlayId;
  readonly trains: PositionsFeatureCollection | null;
  /** Worker cadence: the tween duration, so markers land exactly on each sample. */
  readonly positionIntervalMs: number;
  readonly follow: boolean;
  readonly onTrainClick: (tripId: string) => void;
  readonly onStationClick: (code: string) => void;
  readonly onTilesWarning: (message: string | null) => void;
  readonly onStatus: (status: MapStatus) => void;
  readonly onDrag?: () => void;
  /**
   * Called with the map instance once the map is constructed and again when it
   * is torn down. The app uses it for pan-to requests without a window global.
   */
  readonly onInstance?: (map: maplibregl.Map | null) => void;
}

function setData(
  map: maplibregl.Map,
  sourceId: string,
  data: Parameters<maplibregl.GeoJSONSource["setData"]>[0],
): void {
  const source = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
  if (source) source.setData(data as never);
}

const property = <T,>(features: readonly T[] | undefined) => features?.[0];

/**
 * Push the rail network into its source and record how many segments it holds.
 *
 * `data-rail-features` on the map container is read-only observability: it lets
 * the end-to-end suite assert that the geometry actually reached MapLibre on a
 * cold load (a canvas pixel probe cannot, because MapLibre renders without
 * `preserveDrawingBuffer`), and it is useful in support when someone reports
 * "no rail lines".
 */
/**
 * Visible-map padding for camera moves.
 *
 * On a phone the bottom-anchored inspector card covers the lower part of the
 * map, so centring a train without padding puts it behind the card. Padding
 * shifts the camera target up into the window the user can actually see.
 */
export function cameraPadding(): { top: number; bottom: number } {
  return window.matchMedia("(min-width: 1024px)").matches
    ? { top: 0, bottom: 0 }
    : { top: 120, bottom: 320 };
}

/**
 * Collapse MapLibre's attribution on a phone.
 *
 * The control is a native `<details>` element and `_updateCompact()` opens it on
 * first paint (`open` attribute plus `compact-show` class), printing the full
 * licence line across the bottom of a 390px screen.
 *
 * Collapsing means REMOVING `open` — the opposite of setting it — and dropping
 * `compact-show`. No MutationObserver: it fought the user's tap. MapLibre
 * rebuilds the attribution when source data arrives and re-opens it, so the
 * collapse is also re-applied on those events, and stops for good once the user
 * taps (i) so the native toggle owns the state from then on.
 */
function collapseAttributionOnMobile(map: maplibregl.Map): void {
  if (!window.matchMedia("(max-width: 767px)").matches) return;
  const attribution = map.getContainer().querySelector<HTMLElement>(".maplibregl-ctrl-attrib");
  if (!attribution) return;
  attribution.removeAttribute("open");
  attribution.classList.remove("maplibregl-compact-show");
}

function pushRail(map: maplibregl.Map, url: string): void {
  setData(map, "gapeka-rail", url as never);
}

/**
 * Push the station points that feed the label layers.
 *
 * Same cold-load race as the rails: `addLayers` runs on `style.load`, which
 * usually beats the 1.1 MB schedule, so the source was created empty and the
 * labels never appeared. `data-station-features` is read-only observability for
 * the e2e suite (a canvas probe cannot see symbols that were never placed).
 */
function pushStations(map: maplibregl.Map, url: string): void {
  setData(map, "gapeka-stations", url as never);
}

/** Plain background used when the basemap style cannot be fetched at all. */
const FALLBACK_STYLE = {
  version: 8,
  name: "gapeka-fallback",
  sources: {},
  layers: [
    {
      id: "gapeka-fallback-background",
      type: "background",
      paint: { "background-color": "#eef1f4" },
    },
  ],
} as const;

/** Give a slow network this long before declaring the basemap dead. */
const STYLE_TIMEOUT_MS = 8_000;
/** No layer warning during normal loading: only after this long. */
const TILE_WARNING_GRACE_MS = 8_000;

export function LiveMap(props: LiveMapProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const fallbackRef = useRef<((reason: string) => void) | null>(null);
  const styleTimeoutRef = useRef<(() => void) | null>(null);
  const fallbackAppliedRef = useRef(false);
  const readyRef = useRef(false);
  const styleLoadedRef = useRef(false);
  const firstTrainMarkedRef = useRef(false);
  const currentTrainsRef = useRef<PositionsFeatureCollection | null>(null);
  const tweenRafRef = useRef<number | null>(null);
  const tweenStartRef = useRef(0);
  const tweenFromRef = useRef<PositionsFeatureCollection | null>(null);
  const tweenToRef = useRef<PositionsFeatureCollection | null>(null);
  const tweenDurationRef = useRef(0);
  const lastPaintRef = useRef(0);
  // Follow state machine: idle -> acquiring -> tracking -> paused(user drag).
  // While paused the user owns the centre; dragend (or the next tick with
  // follow still on) re-acquires with a smooth easeTo. See the follow effects
  // below. Declared here (before `paint` closes over them) so the rAF loop
  // can read the state without a stale-closure TDZ hazard.
  const followStateRef = useRef<"idle" | "acquiring" | "tracking" | "paused">("idle");
  const lastFollowPaintRef = useRef(0);
  const followResumeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (tweenRafRef.current !== null) cancelAnimationFrame(tweenRafRef.current);
      tweenRafRef.current = null;
      if (followResumeTimerRef.current !== null) window.clearTimeout(followResumeTimerRef.current);
      followResumeTimerRef.current = null;
    };
  }, []);

  const addLayers = useCallback((map: maplibregl.Map): void => {
    const overlay = propsRef.current.overlay;

    const addSource = (id: string, source: maplibregl.SourceSpecification): void => {
      if (!map.getSource(id)) map.addSource(id, source);
    };

    addSource("gapeka-rail", {
      type: "geojson",
      data: (propsRef.current.railUrl ?? { type: "FeatureCollection", features: [] }) as never,
    });
    addSource("gapeka-route", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    addSource("gapeka-stations", {
      type: "geojson",
      data: (propsRef.current.stationsUrl ?? {
        type: "FeatureCollection",
        features: [],
      }) as never,
    });
    addSource("gapeka-trains", {
      type: "geojson",
      data: propsRef.current.trains ?? { type: "FeatureCollection", features: [] },
    });
    addSource("gapeka-selected", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });

    const overlaySource = buildTileSource(overlay);
    if (overlaySource) {
      addSource("gapeka-overlay", {
        type: "raster",
        tiles: [...overlaySource.tiles],
        tileSize: overlaySource.tileSize,
        attribution: overlaySource.attribution,
      });
    }

    // The sources are created empty above; if the schedule is already loaded,
    // fill them in the same pass so the first paint is complete.
    if (propsRef.current.railUrl) pushRail(map, propsRef.current.railUrl);
    if (propsRef.current.stationsUrl) pushStations(map, propsRef.current.stationsUrl);

    for (const layer of styleLayers()) {
      if (map.getLayer(layer.id)) continue;
      // The overlay raster needs its source; every other layer does. Adding
      // a raster layer before its source exists throws, and a caught throw
      // would silently drop everything below it too.
      if (layer.id === "gapeka-overlay" && !map.getSource(layer.source)) continue;
      try {
        map.addLayer(layer as never);
      } catch (error) {
        // Glyph or style errors during addLayer must not take the whole map
        // down, but they are NOT swallowed silently: ask the operator.
        console.warn(`[LiveMap] addLayer ${layer.id} failed:`, error);
      }
    }
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) return;

    const map = new maplibregl.Map({
      container,
      style: BASEMAPS.options.find((basemap) => basemap.id === propsRef.current.basemap)!
        .style,
      center: [110.35, -7.15],
      zoom: 7.2,
      attributionControl: false,
      fadeDuration: 100,
    });
    mapRef.current = map;
    propsRef.current.onInstance?.(map);
    propsRef.current.onStatus({ status: "loading", error: null });

    map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");
    collapseAttributionOnMobile(map);

    // MapLibre rebuilds and re-opens the attribution when source data arrives
    // (~250 ms after load), so re-collapse on its own data events; stop once the
    // user taps (i), after which the native <details> toggle owns the state.
    let userToggledAttribution = false;
    const attributionButton = map
      .getContainer()
      .querySelector<HTMLElement>(".maplibregl-ctrl-attrib-button");
    const markUserToggled = (): void => {
      userToggledAttribution = true;
    };
    attributionButton?.addEventListener("click", markUserToggled);
    const onMapData = (): void => {
      if (!userToggledAttribution) collapseAttributionOnMobile(map);
    };
    map.on("data", onMapData);

    // A failed style request leaves MapLibre with no style at all, so no
    // source or layer can be added: the whole app would show an empty map.
    // Swap in a plain background style instead; the rails, stations and trains
    // are our own sources and render on top of it.
    let fallbackNoticeTimer: number | null = null;
    const applyFallback = (reason: string): void => {
      if (fallbackAppliedRef.current) return;
      fallbackAppliedRef.current = true;
      console.warn(`[LiveMap] basemap fallback: ${reason}`);
      map.getContainer().dataset.basemapFallback = "1";
      map.setStyle(FALLBACK_STYLE as never, { diff: false });
      // The app keeps working; the notice is intentionally quiet and late.
      fallbackNoticeTimer = window.setTimeout(() => {
        propsRef.current.onTilesWarning(
          "Peta dasar tidak dapat dimuat; kereta tetap ditampilkan.",
        );
      }, TILE_WARNING_GRACE_MS);
    };
    fallbackRef.current = applyFallback;

    let styleTimer: number | null = null;
    const armStyleTimeout = (): void => {
      if (styleTimer !== null) window.clearTimeout(styleTimer);
      styleTimer = window.setTimeout(() => {
        if (!styleLoadedRef.current) applyFallback("style timeout");
      }, STYLE_TIMEOUT_MS);
    };
    armStyleTimeout();
    styleTimeoutRef.current = armStyleTimeout;

    // A tile error is routine (a 404 or an aborted request during a style
    // switch). Wait out the grace period instead of alarming the user while
    // the map is still filling in.
    let tileWarningTimer: number | null = null;
    const scheduleTileWarning = (): void => {
      if (tileWarningTimer !== null) return;
      tileWarningTimer = window.setTimeout(() => {
        propsRef.current.onTilesWarning("Sebagian layer peta belum termuat.");
      }, TILE_WARNING_GRACE_MS);
    };
    const clearTileWarning = (): void => {
      if (tileWarningTimer === null) return;
      window.clearTimeout(tileWarningTimer);
      tileWarningTimer = null;
    };

    map.on("error", (event: maplibregl.ErrorEvent) => {
      // Surface the raw message for diagnosis: a validation error in a symbol
      // layout, a missing source, or a bad beforeId all arrive here.
      console.error(`[LiveMap] map error:`, event.error?.message ?? event);
      const message = event.error?.message ?? "";
      if (!message) return;
      // Aborts are expected when a style or source is replaced.
      if (/abort/i.test(message)) return;
      if (!styleLoadedRef.current) {
        applyFallback(message);
        return;
      }
      scheduleTileWarning();
    });

    const onStyleLoad = (): void => {
      if (styleTimer !== null) window.clearTimeout(styleTimer);
      clearTileWarning();
      styleLoadedRef.current = true;
      // A recovered basemap clears both a pending and a visible layer warning;
      // the fallback's delayed notice must not fire after a successful switch.
      if ((map.getStyle() as { name?: string }).name !== "gapeka-fallback") {
        if (fallbackNoticeTimer !== null) {
          window.clearTimeout(fallbackNoticeTimer);
          fallbackNoticeTimer = null;
        }
        propsRef.current.onTilesWarning(null);
      }
      addLayers(map);
      readyRef.current = true;
      propsRef.current.onStatus({ status: "ready", error: null });
      collapseAttributionOnMobile(map);
    };
    // Every setStyle (basemap switch, fallback) emits style.load; wiring the
    // layers idempotently here covers all of them. `once` only covered the
    // first, so a failed switch could never recover.
    map.on("style.load", onStyleLoad);

    // The geometry is fetched and parsed by MapLibre's worker from the blob
    // URLs. Publish the counts only once the source reports itself loaded, so
    // the e2e observability reflects real rendering rather than a prop.
    const onSourceData = (event: maplibregl.MapSourceDataEvent): void => {
      if (!event.isSourceLoaded) return;
      const container = map.getContainer();
      if (event.sourceId === "gapeka-rail") {
        container.dataset.railFeatures = String(propsRef.current.railCount);
      }
      if (event.sourceId === "gapeka-stations") {
        container.dataset.stationFeatures = String(propsRef.current.stationCount);
      }
    };
    map.on("sourcedata", onSourceData);

    map.on("click", "gapeka-trains", (event) => {
      const feature = property(event.features);
      const tripId = feature?.properties?.tripId;
      if (typeof tripId === "string") propsRef.current.onTrainClick(tripId);
    });
    map.on("click", "gapeka-station-hubs", (event) => {
      const feature = property(event.features);
      const code = feature?.properties?.code;
      if (typeof code === "string") propsRef.current.onStationClick(code);
    });
    map.on("click", "gapeka-station-regionals", (event) => {
      const feature = property(event.features);
      const code = feature?.properties?.code;
      if (typeof code === "string") propsRef.current.onStationClick(code);
    });

    for (const layerId of [
      "gapeka-trains",
      "gapeka-station-hubs",
      "gapeka-station-regionals",
    ]) {
      map.on("mouseenter", layerId, () => {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", layerId, () => {
        map.getCanvas().style.cursor = "";
      });
    }

    return () => {
      if (styleTimer !== null) window.clearTimeout(styleTimer);
      styleTimeoutRef.current = null;
      if (fallbackNoticeTimer !== null) window.clearTimeout(fallbackNoticeTimer);
      clearTileWarning();
      map.off("style.load", onStyleLoad);
      map.off("sourcedata", onSourceData);
      map.off("data", onMapData);
      fallbackRef.current = null;
      attributionButton?.removeEventListener("click", markUserToggled);
      propsRef.current.onInstance?.(null);
      map.remove();
      mapRef.current = null;
      readyRef.current = false;
      styleLoadedRef.current = false;
    };
  }, [addLayers]);

  // Basemap switches rebuild the style; overlay switches do not. A setStyle
  // replaces the whole layer list, so layers must be re-wired on the new
  // style's load event, and re-wiring is driven by `styleLoadedRef` (false
  // until the new style is ready).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    const style = BASEMAPS.options.find((basemap) => basemap.id === props.basemap)!.style;
    const current = map.getStyle();
    if (current && (current as { name?: string }).name === style) return;
    styleLoadedRef.current = false;
    fallbackAppliedRef.current = false;
    map.getContainer().dataset.basemapFallback = "0";
    map.setStyle(style);
    // A switch to a hanging style needs its own timeout; the mount timer was
    // cleared when the first style loaded.
    styleTimeoutRef.current?.();
  }, [props.basemap, props.overlay, addLayers]);

  // Overlay toggle without rebuilding the basemap. The overlay must sit BELOW
  // the Gapeka rail and the stations; appending it without a beforeId would
  // put it on top of everything, including the trains.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const overlaySource = buildTileSource(props.overlay);
    const exists = Boolean(map.getSource("gapeka-overlay"));
    if (overlaySource && !exists) {
      map.addSource("gapeka-overlay", {
        type: "raster",
        tiles: [...overlaySource.tiles],
        tileSize: overlaySource.tileSize,
        attribution: overlaySource.attribution,
      });
      const layer = styleLayers().find((entry) => entry.id === "gapeka-overlay");
      if (layer && !map.getLayer("gapeka-overlay")) {
        // Insert before the station layers so our own geometry stays on top.
        map.addLayer(layer as never, "gapeka-station-hubs");
      }
      return;
    }
    if (!overlaySource && exists) {
      map.removeLayer("gapeka-overlay");
      map.removeSource("gapeka-overlay");
    }
  }, [props.overlay]);

  // The geometry is built in the worker and arrives with `ready`. It can land
  // before or after the style; push it as soon as both exist.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current || !props.railUrl) return;
    pushRail(map, props.railUrl);
    map.getContainer().dataset.railFeatures = String(props.railCount);
  }, [props.railUrl]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current || !props.stationsUrl) return;
    pushStations(map, props.stationsUrl);
    map.getContainer().dataset.stationFeatures = String(props.stationCount);
  }, [props.stationsUrl]);

  // Selected route highlight.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const snapshot = props.snapshot;
    if (!snapshot || !props.selectedTripId) {
      setData(map, "gapeka-route", { type: "FeatureCollection", features: [] });
      return;
    }
    const trip = snapshot.trips.find((entry) => entry.tripId === props.selectedTripId);
    if (!trip) return;
    setData(map, "gapeka-route", routeGeoJSON(trip.segments, trip.tripId) as never);
  }, [props.snapshot, props.selectedTripId]);

  // Trains from the worker. The source is painted by a tween loop, not by a
  // React render: 1 Hz samples become ~30 fps motion without re-rendering the app.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current || !props.trains) return;
    const target = props.trains;

    // Read-only observability, same contract as `data-rail-features`.
    map.getContainer().dataset.trainFeatures = String(target.features.length);
    map.getContainer().dataset.trainNumbers = target.features
      .map((feature) => String(feature.properties?.trainNo ?? ""))
      .filter(Boolean)
      .join(",");
    map.getContainer().dataset.trainUpdated = String(Date.now());

    const paintSelected = (frame: PositionsFeatureCollection): void => {
      const selected = props.selectedTripId;
      const feature = selected
        ? frame.features.find((entry) => entry.id === selected)
        : null;
      setData(
        map,
        "gapeka-selected",
        feature
          ? {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  id: feature.id,
                  geometry: feature.geometry,
                  properties: { tripId: feature.id },
                },
              ],
            }
          : { type: "FeatureCollection", features: [] },
      );
      if (feature) {
        const point = map.project(feature.geometry.coordinates as [number, number]);
        map.getContainer().dataset.trainSample =
          `${String(feature.id)}:${point.x.toFixed(1)},${point.y.toFixed(1)}`;
        // B1/cadence observability: increments once per painted interpolated frame.
        map.getContainer().dataset.trainFramesPainted = String(
          Number(map.getContainer().dataset.trainFramesPainted ?? "0") + 1,
        );
      }
    };

    const paint = (now: number): void => {
      tweenRafRef.current = null;
      const current = mapRef.current;
      if (!current) return;
      const from = tweenFromRef.current;
      const to = tweenToRef.current;
      if (!to) return;
      if (now - lastPaintRef.current < 16) {
        // ~60 fps ceiling: next frame, keep the loop alive.
        tweenRafRef.current = requestAnimationFrame(paint);
        return;
      }
      lastPaintRef.current = now;
      const duration = tweenDurationRef.current;
      const t = duration > 0 ? Math.min(1, (now - tweenStartRef.current) / duration) : 1;
      // Route-aware: advance along the trip polyline by interpolated sM, not
      // straight chords. `from`/`to` carry sM + speed; snapshot trips hold the
      // actual geometry polylines for pointOnTrip lookup.
      const snapshot = propsRef.current.snapshot;
      const frame = snapshot
        ? tweenAlongRoute(from, to, t, new Map(snapshot.trips.map((trip) => [trip.tripId, trip])))
        : tweenPositions(from, to, t);
      currentTrainsRef.current = frame;
      setData(current, "gapeka-trains", frame as never);
      paintSelected(frame);
      if (!firstTrainMarkedRef.current && frame.features.length > 0) {
        firstTrainMarkedRef.current = true;
        current.once("render", () => performance.mark("gapeka:first-train-visible"));
        current.triggerRepaint();
      }
      // Follow-camera: exponential smoothing toward the interpolated
      // position (alpha = 1 - exp(-dt/120ms)), setCenter only. Never set
      // zoom/bearing/pitch per frame; never call easeTo/stop per frame.
      // While the user drags, state is `paused` and the camera is untouched
      // (the map follows the finger); on dragend the re-acquire easeTo below
      // glides back to the train. Zoom (wheel/pinch) never pauses.
      // dt MUST be a real frame delta: `now - lastFollowPaintRef.current`.
      // The old self-subtraction `lastPaintRef - lastPaintRef` made alpha 0
      // and the camera never moved at all.
      // Padding: the acquire/re-acquire easeTo lands the train at the padded
      // centre (cameraPadding shifts it up above the inspector card on
      // phones). setCenter itself ignores padding, so while tracking we keep
      // the same padding live via setPadding — otherwise the smoothing
      // converges to the *unpadded* centre and the marker parks (120-320)/2
      // ≈ 100px high on mobile (the (a) mobile RED). On desktop padding is
      // 0,0 so this is a no-op there.
      if (
        propsRef.current.follow &&
        propsRef.current.selectedTripId &&
        followStateRef.current === "tracking"
      ) {
        const feature = frame.features.find(
          (entry) => entry.id === propsRef.current.selectedTripId,
        );
        if (feature) {
          const target = feature.geometry.coordinates as [number, number];
          // Exponential smoothing toward the target (tau = 120ms).
          current.setPadding(cameraPadding());
          const currentCenter = current.getCenter();
          const prevNow = lastFollowPaintRef.current;
          const dt = prevNow > 0 ? Math.max(0, now - prevNow) : 16;
          lastFollowPaintRef.current = now;
          const alpha = 1 - Math.exp(-dt / 120);
          const lng = currentCenter.lng + (target[0] - currentCenter.lng) * alpha;
          const lat = currentCenter.lat + (target[1] - currentCenter.lat) * alpha;
          current.setCenter([lng, lat], { essential: true, animate: false });
        }
      }
      // Keep the loop alive until the tween completes; then wait for the
      // next sample (which re-arms the RAF).
      if (t < 1) tweenRafRef.current = requestAnimationFrame(paint);
    };

    const previous = currentTrainsRef.current;
    if (!previous) {
      // First sample: draw it immediately, no tween from nowhere.
      currentTrainsRef.current = target;
      setData(map, "gapeka-trains", target as never);
      paintSelected(target);
      if (!firstTrainMarkedRef.current && target.features.length > 0) {
        firstTrainMarkedRef.current = true;
        map.once("render", () => performance.mark("gapeka:first-train-visible"));
        map.triggerRepaint();
      }
      return;
    }

    tweenFromRef.current = previous;
    tweenToRef.current = target;
    tweenStartRef.current = performance.now();
    tweenDurationRef.current = props.positionIntervalMs;
    lastPaintRef.current = 0;
    if (tweenRafRef.current !== null) cancelAnimationFrame(tweenRafRef.current);
    tweenRafRef.current = requestAnimationFrame(paint);

    // Regression read before edit: follow-camera now rides the per-frame
    // interpolated position inside `paint` (see `easeTo` in `paint`).
    // Do NOT also easeTo the per-sample target here — that is the 1 Hz camera
    // step the human reported as jerky.
  }, [props.trains, props.selectedTripId, props.follow, props.positionIntervalMs]);

  // Follow state machine: idle -> acquiring -> tracking -> paused(user drag).
  // We use a ref so the acquisition easeTo does not re-trigger on every
  // positions sample during tracking. While `paused`, the user owns the
  // centre (drag) but follow stays ON and the button stays "Mengikuti";
  // the re-acquire below glides back once the gesture ends.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!props.follow) {
      followStateRef.current = "idle";
      return;
    }
    if (followStateRef.current === "paused") return; // user owns the centre
    if (followStateRef.current === "acquiring") return;
    if (followStateRef.current === "tracking") return;
    // Acquire: ONE animation to the predicted position at arrival.
    // `currentTrainsRef` is populated by the tween loop; on the very first
    // tick after the click it may still be null (worker sample not yet
    // painted). In that case fall back to the live `props.trains` sample
    // instead of skipping the easeTo and freezing the camera (the second
    // factor of the "frame tidak bergerak" report).
    followStateRef.current = "acquiring";
    const snapshot = props.snapshot;
    const target =
      currentTrainsRef.current?.features.find(
        (entry) => entry.id === props.selectedTripId,
      ) ??
      props.trains?.features.find((entry) => entry.id === props.selectedTripId);
    const trip = snapshot?.trips.find((entry) => entry.tripId === props.selectedTripId);
    if (target && trip) {
      // Predict: current sM + speed * duration (max trip length if overshoot).
      const durationMs = 700;
      const speedMps = (target.properties.speedKmh ?? 0) / 3.6;
      const predictedSM = Math.min(
        trip.totalLengthM,
        target.properties.sM + speedMps * (durationMs / 1000),
      );
      const predicted = pointOnTrip(trip, predictedSM);
      const minZoom = 12;
      const zoom = map.getZoom() < minZoom ? minZoom : map.getZoom();
      map.easeTo({
        center: [predicted.lon, predicted.lat],
        zoom,
        padding: cameraPadding(),
        duration: durationMs,
        essential: true,
      });
    } else if (target) {
      map.easeTo({
        center: target.geometry.coordinates as [number, number],
        padding: cameraPadding(),
        duration: 700,
        essential: true,
      });
    }
    followStateRef.current = "tracking";
  }, [props.follow, props.selectedTripId, props.trains]);

  // Auto-return: drag pauses tracking (button stays on), dragend schedules
  // a smooth re-acquire. Zoom (wheel/pinch) is never a pause — it must
  // persist while following without being fought.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const cancelResume = (): void => {
      if (followResumeTimerRef.current !== null) {
        window.clearTimeout(followResumeTimerRef.current);
        followResumeTimerRef.current = null;
      }
    };
    const reacquire = (): void => {
      const current = mapRef.current;
      if (!current || !propsRef.current.follow) return;
      if (followStateRef.current !== "paused") return;
      const snapshot = propsRef.current.snapshot;
      const target =
        currentTrainsRef.current?.features.find(
          (entry) => entry.id === propsRef.current.selectedTripId,
        ) ??
        propsRef.current.trains?.features.find(
          (entry) => entry.id === propsRef.current.selectedTripId,
        );
      const trip = snapshot?.trips.find(
        (entry) => entry.tripId === propsRef.current.selectedTripId,
      );
      if (target && trip) {
        const durationMs = 600;
        const speedMps = (target.properties.speedKmh ?? 0) / 3.6;
        const predictedSM = Math.min(
          trip.totalLengthM,
          target.properties.sM + speedMps * (durationMs / 1000),
        );
        const predicted = pointOnTrip(trip, predictedSM);
        current.easeTo({
          center: [predicted.lon, predicted.lat],
          padding: cameraPadding(),
          duration: durationMs,
          essential: true,
        });
      } else if (target) {
        current.easeTo({
          center: target.geometry.coordinates as [number, number],
          padding: cameraPadding(),
          duration: 600,
          essential: true,
        });
      }
      followStateRef.current = "tracking";
      lastFollowPaintRef.current = 0;
    };
    const scheduleResume = (): void => {
      cancelResume();
      followResumeTimerRef.current = window.setTimeout(() => {
        followResumeTimerRef.current = null;
        reacquire();
      }, 400);
    };
    const onDragStart = (): void => {
      if (!propsRef.current.follow) return;
      cancelResume();
      followStateRef.current = "paused";
    };
    const onDragEnd = (): void => {
      if (!propsRef.current.follow) return;
      if (followStateRef.current !== "paused") return;
      scheduleResume();
    };
    map.on("dragstart", onDragStart);
    map.on("dragend", onDragEnd);
    map.on("rotatestart", onDragStart);
    map.on("rotateend", onDragEnd);
    return () => {
      cancelResume();
      map.off("dragstart", onDragStart);
      map.off("dragend", onDragEnd);
      map.off("rotatestart", onDragStart);
      map.off("rotateend", onDragEnd);
    };
  }, []);

  return (
    <div
      ref={containerRef}
      data-testid="live-map"
      className="absolute inset-0 h-[100dvh] w-[100vw]"
      role="application"
      aria-label="Peta posisi estimasi kereta api"
    />
  );
}

export type { TrainPosition };
