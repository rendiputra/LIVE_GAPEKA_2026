/**
 * Pure position estimation — the TypeScript port of `engine/position.py`.
 *
 * PURE by contract: input is a snapshot, an epoch instant and an explicit
 * policy. No database, no network, no system clock, no randomness, no `Intl`.
 *
 * Time model (E2): every Java station is WIB. Schedule times are seconds from
 * the start of the SERVICE DATE, plus `86400 * dayOffset`. For a query instant
 * the engine scans service dates `wibDate(instant) - k` for `k in 0..maxDayOffset`,
 * so a trip that started "yesterday" still appears after midnight (e.g. KA 260F).
 *
 * `enforce_effective_from` is deliberately NOT applied here: `engine/position.py`
 * declares it and never reads it, so gating inside the engine would make the port
 * disagree with its reference. The effective-date gate lives in `isScheduleActive`
 * (see `queries.ts`) and is applied by the UI.
 */
import { bearing, pointAt } from "./geometry";
import {
  buildLeg,
  buildTaspatLeg,
  capAtS,
  distanceAt,
  isTaspatLeg,
  type Leg,
  speedAt,
  type SpeedZone,
  type TaspatLeg,
} from "./profile";
import { addDays, formatSod, wibFromEpochMs } from "./time";
import {
  arriveAbs,
  DEFAULT_ACCEL_MPS2,
  DEFAULT_DECEL_MPS2,
  departAbs,
  isShownByClass,
  isVisible,
  MOTION_MODEL_V1,
  MOTION_MODEL_V2,
  type MotionModel,
  type Policy,
  SECONDS_PER_DAY,
  type ScheduleSnapshot,
  type SegmentGeom,
  STATUS_AT_STATION,
  STATUS_RUNNING,
  type TrainPosition,
  type TrainStatus,
  type Trip,
  type Waypoint,
} from "./types";

export interface TimedLeg {
  readonly leg: Leg | TaspatLeg;
  readonly from: Waypoint;
  readonly to: Waypoint;
}

/**
 * Pure O(1) memoization cache keyed by Trip object identity (WeakMap) ->
 * kinematic policy key. Eliminates binary search on repeated animation ticks
 * without leaking memory or mutating Trip.
 */
const LEG_CACHE = new WeakMap<Trip, Map<string, readonly TimedLeg[]>>();

function resolveMotionModel(policy: Policy): MotionModel {
  return policy.motion_model === MOTION_MODEL_V1 ? MOTION_MODEL_V1 : MOTION_MODEL_V2;
}

/** Waypoints with both a usable arrival and departure, in order. */
function timedWaypoints(trip: Trip): Waypoint[] {
  return trip.waypoints.filter(
    (waypoint) => arriveAbs(waypoint) !== null && departAbs(waypoint) !== null,
  );
}

/** Assemble `SpeedZone` spans covering `[sI, sJ]` from trip segments and waypoints. */
function legZones(trip: Trip, sI: number, sJ: number): SpeedZone[] {
  const zones: SpeedZone[] = [];
  let offset = 0;

  for (let idx = 0; idx < trip.segments.length; idx += 1) {
    const segment = trip.segments[idx]!;
    const segStart = offset;
    const segEnd = offset + segment.lengthM;
    offset = segEnd;

    if (segEnd <= sI + 1e-6) continue;
    if (segStart >= sJ - 1e-6) break;

    const gapekaKmh =
      idx < trip.waypoints.length ? (trip.waypoints[idx]!.maxSpeedKmh ?? null) : null;
    const clipLo = Math.max(0, sI - segStart);
    const clipHi = Math.min(segment.lengthM, sJ - segStart);
    if (clipHi <= clipLo) continue;

    const profile = segment.speedProfile;
    if (!profile || profile.length === 0) {
      zones.push({ lengthM: clipHi - clipLo, osmKmh: null, gapekaKmh });
      continue;
    }

    let prevS = 0;
    const lastP = profile.length - 1;
    for (let pIdx = 0; pIdx < profile.length; pIdx += 1) {
      const [endS, osmKmh] = profile[pIdx]!;
      const spanEnd = pIdx === lastP ? segment.lengthM : endS;
      const lo = Math.max(prevS, clipLo);
      const hi = Math.min(spanEnd, clipHi);
      if (hi > lo) {
        zones.push({ lengthM: hi - lo, osmKmh, gapekaKmh });
      }
      prevS = spanEnd;
    }
  }

  if (zones.length === 0) {
    zones.push({ lengthM: Math.max(0, sJ - sI), osmKmh: null, gapekaKmh: null });
  }
  return zones;
}

/**
 * All timed legs for a trip, cached per `(trip, kinematic policy)`.
 * A `stop` end gets an ease phase (`v = 0`); a `pass` end stays continuous.
 */
export function buildLegs(trip: Trip, policy: Policy): readonly TimedLeg[] {
  const model = resolveMotionModel(policy);
  const accelMps2 = policy.accel_mps2 ?? DEFAULT_ACCEL_MPS2;
  const decelMps2 = policy.decel_mps2 ?? DEFAULT_DECEL_MPS2;
  const cacheKey = `${model}|${policy.accel_time_s}|${accelMps2}|${decelMps2}`;

  let byPolicy = LEG_CACHE.get(trip);
  const cached = byPolicy?.get(cacheKey);
  if (cached !== undefined) return cached;

  const timed = timedWaypoints(trip);
  const legs: TimedLeg[] = [];
  const useV1 = model === MOTION_MODEL_V1;

  for (let index = 0; index < timed.length - 1; index += 1) {
    const from = timed[index]!;
    const to = timed[index + 1]!;
    const tI = departAbs(from)!;
    const tJ = arriveAbs(to)!;
    const easeStart = from.stopType === "stop";
    const easeEnd = to.stopType === "stop";

    const leg: Leg | TaspatLeg | null = useV1
      ? buildLeg({
          tI,
          tJ,
          sI: from.sM,
          sJ: to.sM,
          easeStart,
          easeEnd,
          accelTimeS: policy.accel_time_s,
        })
      : buildTaspatLeg({
          tI,
          tJ,
          sI: from.sM,
          sJ: to.sM,
          easeStart,
          easeEnd,
          zones: legZones(trip, from.sM, to.sM),
          accelMps2,
          decelMps2,
          accelTimeS: policy.accel_time_s,
        });
    if (leg !== null) legs.push({ leg, from, to });
  }

  if (byPolicy === undefined) {
    byPolicy = new Map();
    LEG_CACHE.set(trip, byPolicy);
  }
  byPolicy.set(cacheKey, legs);
  return legs;
}

function segmentIndexAt(trip: Trip, sM: number): number {
  let offset = 0;
  for (let index = 0; index < trip.segments.length; index += 1) {
    const segment = trip.segments[index]!;
    if (sM <= offset + segment.lengthM || index === trip.segments.length - 1) return index;
    offset += segment.lengthM;
  }
  return trip.segments.length - 1;
}

/** (lat, lon) at distance `sM` along the trip's oriented polyline. */
export function pointOnTrip(trip: Trip, sM: number): { lat: number; lon: number } {
  if (trip.segments.length === 0) throw new Error(`trip ${trip.tripId} has no geometry`);

  const index = segmentIndexAt(trip, sM);
  const segment = trip.segments[index]!;

  let offset = 0;
  for (let previous = 0; previous < index; previous += 1) {
    offset += trip.segments[previous]!.lengthM;
  }

  const distance = Math.max(0, Math.min(segment.lengthM, sM - offset));
  return pointAt(segment, distance);
}

function bearingAt(trip: Trip, sM: number): number {
  const segment: SegmentGeom = trip.segments[segmentIndexAt(trip, sM)]!;
  const point = pointAt(segment, 0);
  // A short step forward gives a stable tangent without extra state.
  const ahead = pointAt(segment, Math.min(segment.lengthM, 25));
  if (ahead.lat === point.lat && ahead.lon === point.lon && segment.coordinates.length > 1) {
    return bearing(segment.coordinates[0]!, segment.coordinates[1]!);
  }
  return bearing(point, ahead);
}

/** The next STOP row at or beyond the current distance, and its printed time. */
export function nextStop(
  trip: Trip,
  sM: number,
): { code: string | null; time: string | null } {
  for (const waypoint of trip.waypoints) {
    if (waypoint.sM >= sM - 1e-6 && waypoint.stopType === "stop") {
      const printed = waypoint.arriveSod ?? waypoint.departSod;
      return {
        code: waypoint.stationCode,
        time: printed === null ? null : formatSod(printed),
      };
    }
  }
  return { code: null, time: null };
}

function make(
  trip: Trip,
  sM: number,
  status: TrainStatus,
  speedMps: number,
  from: Waypoint,
  to: Waypoint,
  legIndex = 0,
  serviceDate = "",
  elapsedS = 0,
  motionModel: MotionModel = MOTION_MODEL_V2,
  trackSpeedLimitKmh: number | null = null,
  taspatConflict = false,
): TrainPosition {
  const point = pointOnTrip(trip, sM);
  const stop = nextStop(trip, sM);
  const progress = trip.totalLengthM > 0 ? Math.max(0, Math.min(1, sM / trip.totalLengthM)) : 0;
  const etaS = etaSeconds(trip, sM, elapsedS);
  return {
    tripId: trip.tripId,
    trainNo: trip.trainNo,
    name: trip.name,
    relation: trip.relation,
    book: trip.book,
    lat: point.lat,
    lon: point.lon,
    bearing: bearingAt(trip, sM),
    status,
    sM,
    fromCode: from.stationCode,
    toCode: to.stationCode,
    nextStopCode: stop.code,
    nextStopTime: stop.time,
    speedKmh: speedMps * 3.6,
    estimated: true,
    coarse: trip.hasUntimedMarkers,
    hasBypassedWaypoints: trip.hasBypassedWaypoints,
    hasStraightLineSegment: trip.hasStraightLineSegment,
    serviceClass: trip.serviceClass,
    motionModel,
    trackSpeedLimitKmh,
    taspatConflict,
    serviceDate,
    elapsedS,
    currentLegIndex: legIndex,
    etaS,
    progress,
  };
}

function etaSeconds(trip: Trip, sM: number, elapsed: number): number | null {
  for (const waypoint of trip.waypoints) {
    if (waypoint.sM <= sM) continue;
    if (waypoint.stopType !== "stop") continue;
    const arrive = arriveAbs(waypoint);
    if (arrive === null) continue;
    if (arrive <= elapsed) continue;
    return arrive - elapsed;
  }
  return null;
}

function positionFor(
  trip: Trip,
  legs: readonly TimedLeg[],
  elapsed: number,
  policy: Policy,
  serviceDate = "",
): TrainPosition | null {
  const model = resolveMotionModel(policy);
  // Dwell at a station, or running along a leg.
  for (let index = 0; index < legs.length; index += 1) {
    const { leg, from, to } = legs[index]!;
    const arriveA = arriveAbs(from);
    const departA = departAbs(from);
    if (arriveA !== null && departA !== null && arriveA <= elapsed && elapsed < departA) {
      return make(
        trip,
        from.sM,
        STATUS_AT_STATION,
        0,
        from,
        to,
        index,
        serviceDate,
        elapsed,
        model,
      );
    }
    if (leg.tI <= elapsed && elapsed <= leg.tJ) {
      if (elapsed <= leg.tI) {
        return make(
          trip,
          leg.sI,
          STATUS_AT_STATION,
          0,
          from,
          to,
          index,
          serviceDate,
          elapsed,
          model,
        );
      }
      if (elapsed >= leg.tJ) {
        return make(
          trip,
          leg.sJ,
          STATUS_AT_STATION,
          0,
          from,
          to,
          index,
          serviceDate,
          elapsed,
          model,
        );
      }
      const s = distanceAt(leg, elapsed);
      const v = speedAt(leg, elapsed);
      const trackCap = capAtS(leg, s);
      const conflict = isTaspatLeg(leg) && leg.taspatConflict;
      return make(
        trip,
        s,
        STATUS_RUNNING,
        v,
        from,
        to,
        index,
        serviceDate,
        elapsed,
        model,
        trackCap,
        conflict,
      );
    }
  }

  const last = legs[legs.length - 1];
  if (last && last.leg.tJ <= elapsed && elapsed <= last.leg.tJ + policy.terminal_linger_s) {
    return make(
      trip,
      last.leg.sJ,
      STATUS_AT_STATION,
      0,
      last.from,
      last.to,
      legs.length - 1,
      serviceDate,
      elapsed,
      model,
    );
  }
  return null;
}

/**
 * Estimated positions of every visible, active trip at `instant`.
 *
 * `instant` is epoch milliseconds. The output order is date-major then trip
 * order, matching the Python reference.
 */
export function positionsAt(
  snapshot: ScheduleSnapshot,
  instant: number,
  policy: Policy = snapshot.policy,
): TrainPosition[] {
  const local = wibFromEpochMs(instant);
  const positions: TrainPosition[] = [];

  for (let k = 0; k <= snapshot.maxDayOffset; k += 1) {
    // elapsed = (instant - midnight(date(t) - k)). Because the instant's own
    // seconds-of-day are `local.secondsOfDay`, that is exactly k days + sod.
    const elapsed = k * SECONDS_PER_DAY + local.secondsOfDay;
    const serviceDateObj = addDays(local.date, -k);
    const serviceDate = `${serviceDateObj.year}-${String(serviceDateObj.month).padStart(2, "0")}-${String(serviceDateObj.day).padStart(2, "0")}`;

    for (const trip of snapshot.trips) {
      if (!isVisible(trip, policy)) continue;
      if (!isShownByClass(trip, policy)) continue;
      if (!(trip.firstAbs <= elapsed && elapsed <= trip.lastAbs)) continue;

      const legs = buildLegs(trip, policy);
      if (legs.length === 0) continue;

      const position = positionFor(trip, legs, elapsed, policy, serviceDate);
      if (position !== null) positions.push(position);
    }
  }

  return positions;
}
