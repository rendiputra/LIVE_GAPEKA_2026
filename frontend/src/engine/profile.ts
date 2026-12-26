/**
 * Trapezoidal motion profiles — the TypeScript port of `engine/profile.py`:
 * `trapezoid_v1` (ADR 004) and `trapezoid_taspat_v2` (ADR 014).
 *
 * PURE: no I/O, no clock, no randomness.
 *
 * Both models are ASSUMPTIONS about how trains move, not something the Gapeka
 * states. Arithmetic is deliberately written in the exact same order as the
 * Python reference so both produce matching IEEE-754 doubles.
 */

import { DEFAULT_ACCEL_MPS2, DEFAULT_DECEL_MPS2 } from "./types";

/** Default easing duration; mirrors `Policy.accel_time_s`. */
export const DEFAULT_ACCEL_TIME_S = 60;

export const TIME_TOL_S = 1e-6;
export const BISECT_MAX_ITER = 64;
export const MAX_UNCONSTRAINED_MPS = 1000.0;

// ---------------------------------------------------------------------------
// trapezoid_v1 (ADR 004 — retained for v1 policy & extreme V13 fallback)
// ---------------------------------------------------------------------------

export interface Leg {
  /** seconds, absolute since service-date midnight */
  readonly tI: number;
  readonly tJ: number;
  /** metres along the trip polyline */
  readonly sI: number;
  readonly sJ: number;
  readonly easeStartS: number;
  readonly easeEndS: number;
  readonly cruiseMps: number;
}

export interface LegInput {
  readonly tI: number;
  readonly tJ: number;
  readonly sI: number;
  readonly sJ: number;
  readonly easeStart: boolean;
  readonly easeEnd: boolean;
  readonly accelTimeS?: number;
}

export function legDuration(leg: Leg | TaspatLeg): number {
  return leg.tJ - leg.tI;
}

export function legLength(leg: Leg | TaspatLeg): number {
  return leg.sJ - leg.sI;
}

/** Build a `trapezoid_v1` leg, or `null` when degenerate (no time or distance). */
export function buildLeg(input: LegInput): Leg | null {
  const { tI, tJ, sI, sJ, easeStart, easeEnd } = input;
  const accelTimeS = input.accelTimeS ?? DEFAULT_ACCEL_TIME_S;

  const duration = tJ - tI;
  const length = sJ - sI;
  if (duration <= 0 || length <= 0) return null;

  // A leg may not spend more than a third of its time easing at each end.
  let easeS = easeStart ? Math.min(accelTimeS, duration / 3.0) : 0;
  let easeE = easeEnd ? Math.min(accelTimeS, duration / 3.0) : 0;

  // Guard: the eased portions must leave a positive cruise interval.
  if (easeS + easeE >= duration) {
    const scale = (duration / (easeS + easeE + 1e-9)) * 0.99;
    easeS *= scale;
    easeE *= scale;
  }

  const cruiseTime = duration - easeS / 2.0 - easeE / 2.0;
  if (cruiseTime <= 0) return null;

  return {
    tI,
    tJ,
    sI,
    sJ,
    easeStartS: easeS,
    easeEndS: easeE,
    cruiseMps: length / cruiseTime,
  };
}

// ---------------------------------------------------------------------------
// trapezoid_taspat_v2 (ADR 014 — exact piecewise acceleration-limited solver)
// ---------------------------------------------------------------------------

export interface SpeedZone {
  readonly lengthM: number;
  readonly osmKmh: number | null;
  readonly gapekaKmh: number | null;
}

export function rawZoneCapKmh(zone: SpeedZone): number | null {
  if (zone.osmKmh !== null && zone.gapekaKmh !== null) {
    return Math.min(zone.osmKmh, zone.gapekaKmh);
  }
  if (zone.gapekaKmh !== null) return zone.gapekaKmh;
  return zone.osmKmh;
}

export interface ProfilePiece {
  readonly tStart: number;
  readonly tEnd: number;
  readonly sStart: number;
  readonly sEnd: number;
  readonly vStart: number;
  readonly accel: number;
  readonly rawCapKmh: number | null;
}

export type TaspatResolution =
  | "feasible"
  | "floor_relaxation"
  | "fallback_trapezoid_v1";

export interface TaspatLeg {
  readonly kind: "taspat_v2";
  readonly tI: number;
  readonly tJ: number;
  readonly sI: number;
  readonly sJ: number;
  readonly pieces: readonly ProfilePiece[];
  readonly pieceEndTimes: readonly number[];
  readonly zoneEndS: readonly number[];
  readonly zoneRawCapKmh: readonly (number | null)[];
  readonly taspatConflict: boolean;
  readonly resolution: TaspatResolution;
  readonly tMinS: number;
  readonly cruiseMps: number;
  readonly relaxedFloorKmh: number | null;
  readonly fallbackLeg: Leg | null;
}

export interface TaspatLegInput {
  readonly tI: number;
  readonly tJ: number;
  readonly sI: number;
  readonly sJ: number;
  readonly easeStart: boolean;
  readonly easeEnd: boolean;
  readonly zones: readonly SpeedZone[];
  readonly accelMps2?: number;
  readonly decelMps2?: number;
  readonly accelTimeS?: number;
}

export function isTaspatLeg(leg: Leg | TaspatLeg): leg is TaspatLeg {
  return "kind" in leg && leg.kind === "taspat_v2";
}

function bisectLeft(values: readonly number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function normalizeZones(zones: readonly SpeedZone[], targetLengthM: number): SpeedZone[] {
  const merged: SpeedZone[] = [];
  for (const z of zones) {
    if (z.lengthM <= 0) continue;
    const osm = z.osmKmh !== null && z.osmKmh > 0 ? z.osmKmh : null;
    const gap = z.gapekaKmh !== null && z.gapekaKmh > 0 ? z.gapekaKmh : null;
    const prev = merged[merged.length - 1];
    if (prev !== undefined && prev.osmKmh === osm && prev.gapekaKmh === gap) {
      merged[merged.length - 1] = {
        lengthM: prev.lengthM + z.lengthM,
        osmKmh: osm,
        gapekaKmh: gap,
      };
    } else {
      merged.push({ lengthM: z.lengthM, osmKmh: osm, gapekaKmh: gap });
    }
  }

  if (merged.length === 0) {
    return [{ lengthM: targetLengthM, osmKmh: null, gapekaKmh: null }];
  }

  let total = 0;
  for (const z of merged) total += z.lengthM;
  if (total <= 0) {
    return [{ lengthM: targetLengthM, osmKmh: null, gapekaKmh: null }];
  }
  if (Math.abs(total - targetLengthM) > 1e-9) {
    const scale = targetLengthM / total;
    return merged.map((z) => ({
      lengthM: z.lengthM * scale,
      osmKmh: z.osmKmh,
      gapekaKmh: z.gapekaKmh,
    }));
  }
  return merged;
}

function boundarySpeeds(
  lengths: readonly number[],
  capsMps: readonly number[],
  easeStart: boolean,
  easeEnd: boolean,
  a: number,
  d: number,
): number[] {
  const n = lengths.length;
  const v = new Array<number>(n + 1).fill(0);
  v[0] = easeStart ? 0.0 : capsMps[0]!;
  v[n] = easeEnd ? 0.0 : capsMps[n - 1]!;
  for (let k = 1; k < n; k += 1) {
    const c0 = capsMps[k - 1]!;
    const c1 = capsMps[k]!;
    v[k] = c0 < c1 ? c0 : c1;
  }

  // Forward pass (acceleration limited by a)
  for (let k = 0; k < n; k += 1) {
    const vk = v[k]!;
    if (Number.isFinite(vk)) {
      const vmax = Math.sqrt(vk * vk + 2.0 * a * lengths[k]!);
      if (vmax < v[k + 1]!) v[k + 1] = vmax;
    }
  }

  // Backward pass (braking limited by d)
  for (let k = n - 1; k >= 0; k -= 1) {
    const vnext = v[k + 1]!;
    if (Number.isFinite(vnext)) {
      const vmax = Math.sqrt(vnext * vnext + 2.0 * d * lengths[k]!);
      if (vmax < v[k]!) v[k] = vmax;
    }
  }

  return v;
}

function envelopeTime(
  lengths: readonly number[],
  capsMps: readonly number[],
  easeStart: boolean,
  easeEnd: boolean,
  a: number,
  d: number,
): number {
  const v = boundarySpeeds(lengths, capsMps, easeStart, easeEnd, a, d);
  const inv2a = 0.5 / a;
  const inv2d = 0.5 / d;
  const denom = a + d;
  let totalT = 0.0;

  for (let k = 0; k < lengths.length; k += 1) {
    const dx = lengths[k]!;
    const u = capsMps[k]!;
    const v0 = v[k]!;
    const v1 = v[k + 1]!;

    if (!Number.isFinite(v0) || !Number.isFinite(v1)) {
      // Completely unconstrained pass-through span -> zero minimum time.
      continue;
    }

    const vTriSq = (2.0 * a * d * dx + d * v0 * v0 + a * v1 * v1) / denom;
    const uSq = u * u;
    if (Number.isFinite(u) && vTriSq >= uSq) {
      const dtA = u > v0 ? (u - v0) / a : 0.0;
      const dsA = u > v0 ? (uSq - v0 * v0) * inv2a : 0.0;
      const dtD = u > v1 ? (u - v1) / d : 0.0;
      const dsD = u > v1 ? (uSq - v1 * v1) * inv2d : 0.0;
      const dsC = dx - dsA - dsD;
      const dtC = dsC > 0.0 ? dsC / u : 0.0;
      totalT += dtA + dtC + dtD;
    } else {
      const vpSq = Math.max(v0 * v0, v1 * v1, vTriSq);
      const vp = Math.sqrt(vpSq);
      const dtA = vp > v0 ? (vp - v0) / a : 0.0;
      const dtD = vp > v1 ? (vp - v1) / d : 0.0;
      totalT += dtA + dtD;
    }
  }

  return totalT;
}

function buildPieces(
  tI: number,
  tJ: number,
  sI: number,
  sJ: number,
  lengths: readonly number[],
  capsMps: readonly number[],
  rawCapsKmh: readonly (number | null)[],
  easeStart: boolean,
  easeEnd: boolean,
  a: number,
  d: number,
): { readonly pieces: readonly ProfilePiece[]; readonly peakMps: number } {
  const v = boundarySpeeds(lengths, capsMps, easeStart, easeEnd, a, d);
  const inv2a = 0.5 / a;
  const inv2d = 0.5 / d;
  const denom = a + d;

  const pieces: ProfilePiece[] = [];
  let curT = tI;
  let curS = sI;
  let peakMps = 0.0;

  for (let k = 0; k < lengths.length; k += 1) {
    const dx = lengths[k]!;
    const u = capsMps[k]!;
    const rawCap = rawCapsKmh[k]!;
    const v0 = v[k]!;
    const v1 = v[k + 1]!;
    const zoneSEnd = curS + dx;

    const vTriSq = (2.0 * a * d * dx + d * v0 * v0 + a * v1 * v1) / denom;
    const uSq = u * u;
    if (vTriSq >= uSq) {
      const dtA = u > v0 ? (u - v0) / a : 0.0;
      const dsA = u > v0 ? (uSq - v0 * v0) * inv2a : 0.0;
      const dtD = u > v1 ? (u - v1) / d : 0.0;
      const dsD = u > v1 ? (uSq - v1 * v1) * inv2d : 0.0;
      const dsC = Math.max(0.0, dx - dsA - dsD);
      const dtC = dsC > 0.0 ? dsC / u : 0.0;
      peakMps = Math.max(peakMps, u);

      if (dtA > 1e-12) {
        const nextT = curT + dtA;
        const nextS = Math.min(zoneSEnd, curS + dsA);
        pieces.push({
          tStart: curT,
          tEnd: nextT,
          sStart: curS,
          sEnd: nextS,
          vStart: v0,
          accel: a,
          rawCapKmh: rawCap,
        });
        curT = nextT;
        curS = nextS;
      }
      if (dtC > 1e-12) {
        const nextT = curT + dtC;
        const nextS = Math.min(zoneSEnd, curS + dsC);
        pieces.push({
          tStart: curT,
          tEnd: nextT,
          sStart: curS,
          sEnd: nextS,
          vStart: u,
          accel: 0.0,
          rawCapKmh: rawCap,
        });
        curT = nextT;
        curS = nextS;
      }
      if (dtD > 1e-12) {
        const nextT = curT + dtD;
        pieces.push({
          tStart: curT,
          tEnd: nextT,
          sStart: curS,
          sEnd: zoneSEnd,
          vStart: u,
          accel: -d,
          rawCapKmh: rawCap,
        });
        curT = nextT;
        curS = zoneSEnd;
      }
    } else {
      const vp = Math.sqrt(Math.max(v0 * v0, v1 * v1, vTriSq));
      peakMps = Math.max(peakMps, vp);
      const dtA = vp > v0 ? (vp - v0) / a : 0.0;
      const dsA = vp > v0 ? (vp * vp - v0 * v0) * inv2a : 0.0;
      const dtD = vp > v1 ? (vp - v1) / d : 0.0;

      if (dtA > 1e-12) {
        const nextT = curT + dtA;
        const nextS = Math.min(zoneSEnd, curS + dsA);
        pieces.push({
          tStart: curT,
          tEnd: nextT,
          sStart: curS,
          sEnd: nextS,
          vStart: v0,
          accel: a,
          rawCapKmh: rawCap,
        });
        curT = nextT;
        curS = nextS;
      }
      if (dtD > 1e-12) {
        const nextT = curT + dtD;
        pieces.push({
          tStart: curT,
          tEnd: nextT,
          sStart: curS,
          sEnd: zoneSEnd,
          vStart: vp,
          accel: -d,
          rawCapKmh: rawCap,
        });
        curT = nextT;
        curS = zoneSEnd;
      }
    }

    curS = zoneSEnd;
  }

  // Pin final piece endpoints to exact (tJ, sJ), eliminating sub-microsecond drift.
  if (pieces.length > 0) {
    const last = pieces[pieces.length - 1]!;
    pieces[pieces.length - 1] = {
      ...last,
      tEnd: tJ,
      sEnd: sJ,
    };
  }

  return { pieces, peakMps };
}

/** Build a `trapezoid_taspat_v2` leg, or `null` when degenerate. */
export function buildTaspatLeg(input: TaspatLegInput): TaspatLeg | null {
  const { tI, tJ, sI, sJ, easeStart, easeEnd, zones } = input;
  const accelMps2 = input.accelMps2 ?? DEFAULT_ACCEL_MPS2;
  const decelMps2 = input.decelMps2 ?? DEFAULT_DECEL_MPS2;
  const accelTimeS = input.accelTimeS ?? DEFAULT_ACCEL_TIME_S;

  const duration = tJ - tI;
  const length = sJ - sI;
  if (duration <= 0 || length <= 0) return null;

  const norm = normalizeZones(zones, length);
  const lengths = norm.map((z) => z.lengthM);
  const osmMps = norm.map((z) => (z.osmKmh === null ? null : z.osmKmh / 3.6));
  const gapekaMps = norm.map((z) => (z.gapekaKmh === null ? null : z.gapekaKmh / 3.6));
  const rawCapsKmh = norm.map((z) => rawZoneCapKmh(z));
  const rawCapsMps = rawCapsKmh.map((c) => (c === null ? Number.POSITIVE_INFINITY : c / 3.6));

  const zoneEndS: number[] = [];
  let accS = sI;
  for (const z of norm) {
    accS += z.lengthM;
    zoneEndS.push(accS);
  }
  zoneEndS[zoneEndS.length - 1] = sJ;

  // 1. Minimum traversal time T_min under raw min(v_gapeka, v_osm).
  const tMin = envelopeTime(lengths, rawCapsMps, easeStart, easeEnd, accelMps2, decelMps2);

  // 2. Feasible case (T_min <= D): binary search for v_cruise so T(v_cruise) == D.
  if (tMin <= duration + TIME_TOL_S) {
    const avgMps = length / duration;
    const finiteRaw = rawCapsMps.filter((c) => Number.isFinite(c));
    const allFinite = finiteRaw.length === rawCapsMps.length;

    let vLo = Math.max(1e-4, 0.5 * avgMps);
    let vHi: number;
    if (allFinite) {
      vHi = Math.max(...finiteRaw);
    } else {
      vHi = Math.max(avgMps * 2.0 + 10.0, ...finiteRaw);
      while (vHi < MAX_UNCONSTRAINED_MPS) {
        const capsHi = rawCapsMps.map((c) => (!Number.isFinite(c) ? vHi : Math.min(c, vHi)));
        if (
          envelopeTime(lengths, capsHi, easeStart, easeEnd, accelMps2, decelMps2) <=
          duration + TIME_TOL_S
        ) {
          break;
        }
        vHi = Math.min(MAX_UNCONSTRAINED_MPS, vHi * 2.0);
      }
    }

    while (vLo > 1e-6) {
      const capsLo = rawCapsMps.map((c) => Math.min(c, vLo));
      if (envelopeTime(lengths, capsLo, easeStart, easeEnd, accelMps2, decelMps2) >= duration) {
        break;
      }
      vLo *= 0.5;
    }

    let bestV = vHi;
    if (Math.abs(tMin - duration) > TIME_TOL_S) {
      let lo = vLo;
      let hi = vHi;
      for (let iter = 0; iter < BISECT_MAX_ITER; iter += 1) {
        const mid = 0.5 * (lo + hi);
        const capsMid = rawCapsMps.map((c) => (!Number.isFinite(c) ? mid : Math.min(c, mid)));
        const tMid = envelopeTime(lengths, capsMid, easeStart, easeEnd, accelMps2, decelMps2);
        bestV = mid;
        if (Math.abs(tMid - duration) <= TIME_TOL_S) break;
        if (tMid > duration) lo = mid;
        else hi = mid;
      }
    }

    const chosenCaps = rawCapsMps.map((c) => (!Number.isFinite(c) ? bestV : Math.min(c, bestV)));
    const { pieces, peakMps } = buildPieces(
      tI,
      tJ,
      sI,
      sJ,
      lengths,
      chosenCaps,
      rawCapsKmh,
      easeStart,
      easeEnd,
      accelMps2,
      decelMps2,
    );
    return {
      kind: "taspat_v2",
      tI,
      tJ,
      sI,
      sJ,
      pieces,
      pieceEndTimes: pieces.map((p) => p.tEnd),
      zoneEndS,
      zoneRawCapKmh: rawCapsKmh,
      taspatConflict: false,
      resolution: "feasible",
      tMinS: tMin,
      cruiseMps: peakMps,
      relaxedFloorKmh: null,
      fallbackLeg: null,
    };
  }

  // 3. Conflict case (T_min > D): flag taspatConflict = true.
  const hasOsm = osmMps.some((v) => v !== null);
  const gapekaOnlyCaps = gapekaMps.map((g) => (g === null ? Number.POSITIVE_INFINITY : g));
  const tGapekaOnly = envelopeTime(
    lengths,
    gapekaOnlyCaps,
    easeStart,
    easeEnd,
    accelMps2,
    decelMps2,
  );

  if (hasOsm && tGapekaOnly <= duration + TIME_TOL_S) {
    // 3a. Floor relaxation: effective cap = min(v_gapeka, max(v_osm, v_floor)).
    const floorCaps = (vFloor: number): number[] =>
      osmMps.map((o, idx) => {
        const g = gapekaMps[idx]!;
        if (o === null) return g === null ? vFloor : g;
        const relaxed = o > vFloor ? o : vFloor;
        return g === null ? relaxed : Math.min(g, relaxed);
      });

    const finiteOsm = osmMps.filter((o): o is number => o !== null);
    const finiteGap = gapekaMps.filter((g): g is number => g !== null);
    let lo = Math.min(...finiteOsm);
    let hi: number;
    if (finiteGap.length === gapekaMps.length) {
      hi = Math.max(...finiteGap);
    } else {
      hi = Math.max((length / duration) * 2.0 + 10.0, ...finiteOsm, ...finiteGap);
      while (hi < MAX_UNCONSTRAINED_MPS) {
        if (
          envelopeTime(lengths, floorCaps(hi), easeStart, easeEnd, accelMps2, decelMps2) <=
          duration + TIME_TOL_S
        ) {
          break;
        }
        hi = Math.min(MAX_UNCONSTRAINED_MPS, hi * 2.0);
      }
    }

    const tHi = envelopeTime(lengths, floorCaps(hi), easeStart, easeEnd, accelMps2, decelMps2);
    if (tHi <= duration + TIME_TOL_S) {
      let bestFloor = hi;
      for (let iter = 0; iter < BISECT_MAX_ITER; iter += 1) {
        const mid = 0.5 * (lo + hi);
        const tMid = envelopeTime(
          lengths,
          floorCaps(mid),
          easeStart,
          easeEnd,
          accelMps2,
          decelMps2,
        );
        bestFloor = mid;
        if (Math.abs(tMid - duration) <= TIME_TOL_S) break;
        if (tMid > duration) lo = mid;
        else hi = mid;
      }

      const chosenCaps = floorCaps(bestFloor);
      const { pieces, peakMps } = buildPieces(
        tI,
        tJ,
        sI,
        sJ,
        lengths,
        chosenCaps,
        rawCapsKmh,
        easeStart,
        easeEnd,
        accelMps2,
        decelMps2,
      );
      return {
        kind: "taspat_v2",
        tI,
        tJ,
        sI,
        sJ,
        pieces,
        pieceEndTimes: pieces.map((p) => p.tEnd),
        zoneEndS,
        zoneRawCapKmh: rawCapsKmh,
        taspatConflict: true,
        resolution: "floor_relaxation",
        tMinS: tMin,
        cruiseMps: peakMps,
        relaxedFloorKmh: bestFloor * 3.6,
        fallbackLeg: null,
      };
    }
  }

  // 3b. Extreme V13 / kinematic fallback: even Gapeka-only cannot meet D.
  const fallback = buildLeg({ tI, tJ, sI, sJ, easeStart, easeEnd, accelTimeS });
  if (fallback === null) return null;
  return {
    kind: "taspat_v2",
    tI,
    tJ,
    sI,
    sJ,
    pieces: [],
    pieceEndTimes: [],
    zoneEndS,
    zoneRawCapKmh: rawCapsKmh,
    taspatConflict: true,
    resolution: "fallback_trapezoid_v1",
    tMinS: tMin,
    cruiseMps: fallback.cruiseMps,
    relaxedFloorKmh: null,
    fallbackLeg: fallback,
  };
}

/** Distance along a `TaspatLeg` at absolute time `t` in O(log P). */
export function taspatDistanceAt(leg: TaspatLeg, t: number): number {
  if (t <= leg.tI) return leg.sI;
  if (t >= leg.tJ) return leg.sJ;
  if (leg.fallbackLeg !== null) return distanceAt(leg.fallbackLeg, t);
  if (leg.pieces.length === 0) return leg.sI;

  const idx = bisectLeft(leg.pieceEndTimes, t);
  if (idx >= leg.pieces.length) return leg.sJ;
  const p = leg.pieces[idx]!;
  const dt = Math.max(0.0, Math.min(p.tEnd - p.tStart, t - p.tStart));
  const s = p.sStart + p.vStart * dt + 0.5 * p.accel * dt * dt;
  if (s < p.sStart) return p.sStart;
  if (s > p.sEnd) return p.sEnd;
  return s;
}

/** Speed in m/s along a `TaspatLeg` at absolute time `t` in O(log P). */
export function taspatSpeedAt(leg: TaspatLeg, t: number): number {
  if (t <= leg.tI || t >= leg.tJ) return 0.0;
  if (leg.fallbackLeg !== null) return speedAt(leg.fallbackLeg, t);
  if (leg.pieces.length === 0) return 0.0;

  let idx = bisectLeft(leg.pieceEndTimes, t);
  if (idx >= leg.pieces.length) idx = leg.pieces.length - 1;
  const p = leg.pieces[idx]!;
  const dt = Math.max(0.0, Math.min(p.tEnd - p.tStart, t - p.tStart));
  return Math.max(0.0, p.vStart + p.accel * dt);
}

/** Active raw track/Gapeka speed cap (km/h) at distance `sM`, or `null`. */
export function capAtS(leg: Leg | TaspatLeg, sM: number): number | null {
  if (!isTaspatLeg(leg) || leg.zoneEndS.length === 0) return null;
  let idx = bisectLeft(leg.zoneEndS, sM);
  if (idx >= leg.zoneRawCapKmh.length) idx = leg.zoneRawCapKmh.length - 1;
  return leg.zoneRawCapKmh[idx] ?? null;
}

/** Distance along the leg at absolute time `t` (clamped to the leg). */
export function distanceAt(leg: Leg | TaspatLeg, t: number): number {
  if (isTaspatLeg(leg)) return taspatDistanceAt(leg, t);
  if (t <= leg.tI) return leg.sI;
  if (t >= leg.tJ) return leg.sJ;

  const v = leg.cruiseMps;
  const dt = t - leg.tI;
  const duration = leg.tJ - leg.tI;
  const aS = leg.easeStartS;
  const aE = leg.easeEndS;

  if (aS > 0 && dt < aS) {
    const accel = v / aS;
    return leg.sI + 0.5 * accel * dt * dt;
  }

  const cruiseStart = aS;
  const cruiseEnd = duration - aE;
  if (dt <= cruiseEnd) {
    return leg.sI + 0.5 * v * aS + v * (dt - cruiseStart);
  }

  const remaining = leg.tJ - t;
  const decel = aE > 0 ? v / aE : 0;
  return leg.sJ - 0.5 * decel * remaining * remaining;
}

/** Speed in m/s at absolute time `t` (0 at an eased end). */
export function speedAt(leg: Leg | TaspatLeg, t: number): number {
  if (isTaspatLeg(leg)) return taspatSpeedAt(leg, t);
  if (t <= leg.tI || t >= leg.tJ) return 0;
  const v = leg.cruiseMps;
  const aS = leg.easeStartS;
  const aE = leg.easeEndS;
  const dt = t - leg.tI;
  const remaining = leg.tJ - t;

  if (aS > 0 && dt < aS) return (v / aS) * dt;
  if (aE > 0 && remaining < aE) return (v / aE) * remaining;
  return v;
}
