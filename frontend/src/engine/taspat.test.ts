/**
 * Targeted tests & worker tick benchmark for `trapezoid_taspat_v2` (ADR 014 / Session 3).
 *
 * Mirrors the Python reference edge cases:
 * - KA 376 (`b2-376-v1-01`, `CKP -> CBR`, 12:31-12:40 WIB) on real exported data
 * - KA 105 (`b1-105-v1-01`, `KH -> LBG`, 10:17-10:21 WIB) mainline 30 km/h braking + re-accel
 * - Reversed symmetric & asymmetric `speed_profile_rev` orientation
 * - `pass` (Ls) continuity without stop ease
 * - `taspat_conflict` floor-relaxation & extreme V13 `trapezoid_v1` fallback
 * - Cached `positionsAt` tick latency benchmark at peak real trains & simulated 500+ active trains
 */
import { beforeAll, describe, expect, it } from "vitest";
import { buildSnapshot, orientSegment, reverseSpeedProfile } from "./load";
import { buildLegs, positionsAt } from "./position";
import {
  buildTaspatLeg,
  capAtS,
  distanceAt,
  isTaspatLeg,
  speedAt,
  type SpeedZone,
} from "./profile";
import { readExportedBundle, segmentGeom, trip, waypoint } from "./testUtils";
import { midnightEpochMs } from "./time";
import {
  DEFAULT_POLICY,
  MOTION_MODEL_V1,
  MOTION_MODEL_V2,
  type ScheduleSnapshot,
  type Trip,
} from "./types";

const SERVICE_MIDNIGHT = midnightEpochMs({ year: 2026, month: 12, day: 1 });

describe("trapezoid_taspat_v2 unit edge cases", () => {
  it("obeys slow-zone cap, brakes before entry, and re-accelerates after exit", () => {
    const zones: SpeedZone[] = [
      { lengthM: 4000, osmKmh: 100, gapekaKmh: 100 },
      { lengthM: 2000, osmKmh: 40, gapekaKmh: 100 },
      { lengthM: 4000, osmKmh: 100, gapekaKmh: 100 },
    ];
    const leg = buildTaspatLeg({
      tI: 0,
      tJ: 600,
      sI: 0,
      sJ: 10_000,
      easeStart: true,
      easeEnd: true,
      zones,
    });
    expect(leg).not.toBeNull();
    expect(leg!.taspatConflict).toBe(false);
    expect(leg!.resolution).toBe("feasible");
    expect(distanceAt(leg!, 0)).toBe(0);
    expect(distanceAt(leg!, 600)).toBe(10_000);

    let prevS = -1;
    let maxFast1 = 0;
    let maxSlow = 0;
    let maxFast2 = 0;
    for (let t = 0; t <= 600; t += 1) {
      const s = distanceAt(leg!, t);
      const vKmh = speedAt(leg!, t) * 3.6;
      expect(s).toBeGreaterThanOrEqual(prevS - 1e-9);
      prevS = s;
      const cap = capAtS(leg!, s)!;
      expect(vKmh).toBeLessThanOrEqual(cap + 1e-4);
      if (s >= 1500 && s <= 3000) maxFast1 = Math.max(maxFast1, vKmh);
      if (s >= 4000 && s <= 6000) maxSlow = Math.max(maxSlow, vKmh);
      if (s >= 7500 && s <= 8500) maxFast2 = Math.max(maxFast2, vKmh);
    }
    expect(maxFast1).toBeGreaterThan(60);
    expect(maxSlow).toBeLessThanOrEqual(40 + 1e-4);
    expect(maxFast2).toBeGreaterThan(60);
  });

  it("keeps pass (Ls) waypoints continuous with non-zero boundary speed", () => {
    const leg = buildTaspatLeg({
      tI: 0,
      tJ: 300,
      sI: 0,
      sJ: 5000,
      easeStart: false,
      easeEnd: false,
      zones: [
        { lengthM: 2000, osmKmh: 100, gapekaKmh: 100 },
        { lengthM: 1000, osmKmh: 50, gapekaKmh: 100 },
        { lengthM: 2000, osmKmh: 100, gapekaKmh: 100 },
      ],
    });
    expect(leg).not.toBeNull();
    expect(leg!.taspatConflict).toBe(false);
    expect(speedAt(leg!, 0.5) * 3.6).toBeGreaterThan(50);
    expect(speedAt(leg!, 299.5) * 3.6).toBeGreaterThan(50);
    expect(distanceAt(leg!, 300)).toBe(5000);
  });

  it("resolves T_min > D OSM conflict via deterministic floor relaxation", () => {
    const leg = buildTaspatLeg({
      tI: 0,
      tJ: 540,
      sI: 0,
      sJ: 7600,
      easeStart: true,
      easeEnd: true,
      zones: [
        { lengthM: 1000, osmKmh: 100, gapekaKmh: 90 },
        { lengthM: 4000, osmKmh: 30, gapekaKmh: 90 },
        { lengthM: 2600, osmKmh: 80, gapekaKmh: 90 },
      ],
    });
    expect(leg).not.toBeNull();
    expect(leg!.taspatConflict).toBe(true);
    expect(leg!.resolution).toBe("floor_relaxation");
    expect(leg!.relaxedFloorKmh).not.toBeNull();
    expect(leg!.relaxedFloorKmh!).toBeGreaterThan(30);
    expect(leg!.relaxedFloorKmh!).toBeLessThan(90);
    expect(distanceAt(leg!, 0)).toBe(0);
    expect(distanceAt(leg!, 540)).toBe(7600);
    // Raw track cap stays honest (30 km/h), never replaced with solver floor.
    expect(capAtS(leg!, 3000)).toBe(30);
  });

  it("falls back to trapezoid_v1 on extreme V13 leg while flagging taspatConflict", () => {
    const leg = buildTaspatLeg({
      tI: 0,
      tJ: 300,
      sI: 0,
      sJ: 10_000,
      easeStart: true,
      easeEnd: true,
      zones: [{ lengthM: 10_000, osmKmh: 80, gapekaKmh: 50 }],
    });
    expect(leg).not.toBeNull();
    expect(leg!.taspatConflict).toBe(true);
    expect(leg!.resolution).toBe("fallback_trapezoid_v1");
    expect(leg!.fallbackLeg).not.toBeNull();
    expect(distanceAt(leg!, 0)).toBe(0);
    expect(distanceAt(leg!, 300)).toBe(10_000);
    expect(capAtS(leg!, 5000)).toBe(50);
  });

  it("orients reversed symmetric and asymmetric speed_profile_rev cleanly", () => {
    const coords = [
      { lat: -6.2, lon: 106.8 },
      { lat: -6.25, lon: 106.8 },
    ];
    // Symmetric: mirrors intervals across lengthM
    const sym = segmentGeom({
      fromCode: "A",
      toCode: "B",
      lengthM: 8000,
      coordinates: coords,
      speedProfile: [
        [2000, 40],
        [8000, 100],
      ],
    });
    const symRev = orientSegment(sym, true);
    expect(symRev.speedProfile).toEqual([
      [6000, 100],
      [8000, 40],
    ]);
    expect(reverseSpeedProfile(symRev.speedProfile!, 8000)).toEqual(sym.speedProfile);

    // Asymmetric: uses explicit speedProfileRev instead of mirror
    const asym = segmentGeom({
      fromCode: "A",
      toCode: "B",
      lengthM: 8000,
      coordinates: coords,
      speedProfile: [
        [3000, 100],
        [8000, 80],
      ],
      speedProfileRev: [
        [5000, 80],
        [8000, 50],
      ],
    });
    const asymRev = orientSegment(asym, true);
    expect(asymRev.speedProfile).toEqual([
      [5000, 80],
      [8000, 50],
    ]);
  });

  it("caches legs per (trip, policy) and separates v1 vs v2", () => {
    const seg = segmentGeom({
      fromCode: "A",
      toCode: "B",
      lengthM: 10_000,
      coordinates: [
        { lat: -6.2, lon: 106.8 },
        { lat: -6.29, lon: 106.8 },
      ],
      speedProfile: [
        [5000, 100],
        [10_000, 40],
      ],
    });
    const t = trip({
      tripId: "t-cache",
      waypoints: [
        waypoint({ seq: 0, stationCode: "A", arriveSod: 0, departSod: 0, sM: 0, maxSpeedKmh: 100 }),
        waypoint({ seq: 1, stationCode: "B", arriveSod: 600, departSod: 600, sM: 10_000 }),
      ],
      segments: [seg],
      firstAbs: 0,
      lastAbs: 600,
      totalLengthM: 10_000,
    });
    const legsV2First = buildLegs(t, { ...DEFAULT_POLICY, motion_model: MOTION_MODEL_V2 });
    const legsV2Second = buildLegs(t, { ...DEFAULT_POLICY, motion_model: MOTION_MODEL_V2 });
    const legsV1 = buildLegs(t, { ...DEFAULT_POLICY, motion_model: MOTION_MODEL_V1 });
    // Strict reference equality proves O(1) cache hit without rebuilding.
    expect(legsV2Second).toBe(legsV2First);
    expect(isTaspatLeg(legsV2First[0]!.leg)).toBe(true);
    expect(isTaspatLeg(legsV1[0]!.leg)).toBe(false);
  });
});

describe("real Gapeka 2026 taspat trajectories & worker tick benchmark", () => {
  let snapshot: ScheduleSnapshot;

  beforeAll(async () => {
    snapshot = buildSnapshot(await readExportedBundle());
  });

  it("reproduces KA 376 (b2-376-v1-01, CKP -> CBR, 12:31-12:40 WIB) conflict-free", () => {
    const samples: Array<{ tS: number; speedKmh: number; cap: number | null; conflict: boolean }> =
      [];
    for (let tS = 45_120; tS <= 45_540; tS += 60) {
      const pos = positionsAt(snapshot, SERVICE_MIDNIGHT + tS * 1000).find(
        (p) => p.tripId === "b2-376-v1-01",
      );
      expect(pos).toBeDefined();
      expect(pos!.fromCode).toBe("CKP");
      expect(pos!.toCode).toBe("CBR");
      expect(pos!.motionModel).toBe(MOTION_MODEL_V2);
      expect(pos!.taspatConflict).toBe(false);
      samples.push({
        tS,
        speedKmh: pos!.speedKmh,
        cap: pos!.trackSpeedLimitKmh,
        conflict: pos!.taspatConflict,
      });
    }
    expect(samples[0]!.cap).toBe(90);
    expect(samples[samples.length - 1]!.cap).toBe(80);
    for (const sample of samples) {
      expect(sample.speedKmh).toBeCloseTo(55.1, 0);
    }
  });

  it("reproduces KA 105 (b1-105-v1-01, KH -> LBG, 10:17-10:21 WIB) 30 km/h braking & re-accel", () => {
    const at = (tS: number) =>
      positionsAt(snapshot, SERVICE_MIDNIGHT + tS * 1000).find(
        (p) => p.tripId === "b1-105-v1-01",
      )!;
    const pSlow = at(37_050); // 10:17:30 inside 30 km/h zone
    const pAccel = at(37_080); // 10:18:00 re-accelerating
    const pCruise = at(37_110); // 10:18:30 cruising on 110 km/h mainline

    expect(pSlow.fromCode).toBe("KH");
    expect(pSlow.toCode).toBe("LBG");
    expect(pSlow.taspatConflict).toBe(false);
    expect(pSlow.trackSpeedLimitKmh).toBe(30);
    expect(pSlow.speedKmh).toBeLessThanOrEqual(30.05);

    expect(pAccel.trackSpeedLimitKmh).toBe(110);
    expect(pAccel.speedKmh).toBeGreaterThan(50);
    expect(pAccel.speedKmh).toBeLessThan(80);

    expect(pCruise.trackSpeedLimitKmh).toBe(110);
    expect(pCruise.speedKmh).toBeGreaterThan(100);
    expect(pCruise.speedKmh).toBeLessThanOrEqual(110);
  });

  it("meets fast cached tick latency at peak active trains and simulated 500+ load", () => {
    // Peak hour: 17:00 WIB (120 active reguler trains)
    const peakInstant = SERVICE_MIDNIGHT + 17 * 3600 * 1000;
    // Warm cache once (mirrors worker startup / first tick)
    const warm = positionsAt(snapshot, peakInstant);
    expect(warm.length).toBeGreaterThanOrEqual(100);

    const peakTimes: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now();
      positionsAt(snapshot, peakInstant + i * 1000);
      peakTimes.push(performance.now() - t0);
    }
    peakTimes.sort((a, b) => a - b);
    const peakMedian = peakTimes[Math.floor(peakTimes.length / 2)]!;
    const peakP95 = peakTimes[Math.floor(peakTimes.length * 0.95)]!;

    // Simulated 500+ simultaneously active trains: clone the ~120 peak-active
    // trips 5x (~550-600 active trains per tick).
    const activeIds = new Set(warm.map((p) => p.tripId));
    const activeTrips = snapshot.trips.filter((t) => activeIds.has(t.tripId));
    const clonedTrips: Trip[] = [];
    for (let copy = 0; copy < 5; copy += 1) {
      for (const t of activeTrips) {
        clonedTrips.push({ ...t, tripId: `${t.tripId}-c${copy}` });
      }
    }
    const heavySnapshot: ScheduleSnapshot = { ...snapshot, trips: clonedTrips };
    const heavyWarm = positionsAt(heavySnapshot, peakInstant);
    expect(heavyWarm.length).toBeGreaterThanOrEqual(500);

    const heavyTimes: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      positionsAt(heavySnapshot, peakInstant + i * 1000);
      heavyTimes.push(performance.now() - t0);
    }
    heavyTimes.sort((a, b) => a - b);
    const heavyMedian = heavyTimes[Math.floor(heavyTimes.length / 2)]!;
    const heavyP95 = heavyTimes[Math.floor(heavyTimes.length * 0.95)]!;

    console.log(
      `worker_tick_bench: peak(${warm.length} trains) median=${peakMedian.toFixed(2)}ms ` +
        `p95=${peakP95.toFixed(2)}ms | heavy(${heavyWarm.length} trains) ` +
        `median=${heavyMedian.toFixed(2)}ms p95=${heavyP95.toFixed(2)}ms`,
    );

    // Budget: well within a 16.6 ms 60 fps frame even at 500+ active trains.
    expect(peakP95).toBeLessThan(15);
    expect(heavyP95).toBeLessThan(50);
  });
});
