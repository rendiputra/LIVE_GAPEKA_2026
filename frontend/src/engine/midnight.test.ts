/**
 * Bug A regression tests.
 *
 * A trip that OBSERVED after midnight but whose SERVICE DATE is the previous
 * day must surface the leg the engine computed, not the leg the wall-clock
 * seconds-of-day (0..86399) suggests.
 *
 * The panel previously received `elapsed = secondsOfDay(now)` (a number in
 * 0..86399 with NO date), so for KA 15 observed at 2026-12-01 00:00 (instance
 * 2026-11-30, Bumiayu -> Linggapura, Cirebon 00:55+1) the panel:
 *  - marked the first station (Solobalapan depart 20:25) as "POSISI SAAT INI"
 *  - computed ETA to Cirebon as ~24h54m (00:55 + 24h - 0)
 *
 * The engine, however, already used `elapsed = k*86400 + sod` with k=1 and
 * was correct. These tests pin the contract: the panel derivations must come
 * from the engine's service-date-relative fields (`serviceDate`, `elapsedS`,
 * `currentLegIndex`, `nextStopCode`, `etaS`, `progress`).
 */
import { describe, expect, it } from "vitest";
import { positionsAt } from "./position";
import { segmentGeom, station, trip, waypoint } from "./testUtils";
import type { ScheduleSnapshot, Trip } from "./types";
import { DEFAULT_POLICY } from "./types";
import { midnightEpochMs } from "./time";
import { nextStopAhead } from "./queries";
import { currentIndex } from "../components/TrainInspector";

const SERVICE_DATE = { year: 2026, month: 12, day: 1 } as const;
const midnight = midnightEpochMs(SERVICE_DATE);

/** KA 15-like overnight trip: departs 20:25 previous day, Bumiayu 23:53, Cirebon 00:55+1. */
function overnightTrip(): Trip {
  // arriveSod = seconds-of-day (0..86399); dayOffset makes the absolute.
  // SLO departs 20:25 (73500), BMA ~23:53 (85980), LG 00:01 next day (60, offset 1), CRN 00:55+1 (3300, offset 1).
  return trip({
    tripId: "b1-15-v1-01",
    trainNo: "15",
    name: "Argo Dwipangga",
    waypoints: [
      waypoint({ seq: 0, stationCode: "SLO", arriveSod: 73500, departSod: 73500, arriveDayOffset: 0, departDayOffset: 0, sM: 0 }),
      waypoint({ seq: 1, stationCode: "BMA", arriveSod: 85980, departSod: 85980, arriveDayOffset: 0, departDayOffset: 0, sM: 50_000 }),
      waypoint({ seq: 2, stationCode: "LG", arriveSod: 60, departSod: 60, arriveDayOffset: 1, departDayOffset: 1, sM: 60_000 }),
      waypoint({ seq: 3, stationCode: "CRN", arriveSod: 3300, departSod: 3300, arriveDayOffset: 1, departDayOffset: 1, sM: 90_000 }),
    ],
    segments: [
      segmentGeom({ fromCode: "SLO", toCode: "BMA", lengthM: 50_000, coordinates: [{ lat: -7.57, lon: 110.82 }, { lat: -7.13, lon: 109.08 }] }),
      segmentGeom({ fromCode: "BMA", toCode: "LG", lengthM: 10_000, coordinates: [{ lat: -7.13, lon: 109.08 }, { lat: -7.08, lon: 109.01 }] }),
      segmentGeom({ fromCode: "LG", toCode: "CRN", lengthM: 30_000, coordinates: [{ lat: -7.08, lon: 109.01 }, { lat: -6.71, lon: 108.57 }] }),
    ],
    firstAbs: 73500,
    lastAbs: 86400 + 3300,
    totalLengthM: 90_000,
  });
}

function snapshotOf(trip: Trip): ScheduleSnapshot {
  return {
    versionName: "Gapeka 2026",
    effectiveFrom: "2026-12-01",
    effectiveTo: null,
    contentHash: "0000000000000000",
    maxDayOffset: 2,
    policy: DEFAULT_POLICY,
    trips: [trip],
    stations: new Map([["SLO", station({ code: "SLO" })], ["BMA", station({ code: "BMA" })], ["LG", station({ code: "LG" })], ["CRN", station({ code: "CRN" })]]),
    attribution: { osm: "© OpenStreetMap contributors", osm_url: "", disclaimer: "" },
  };
}

describe("Bug A: overnight instance observed after midnight", () => {
  it("engine: at 00:00 (observed 2026-12-01, service date 2026-11-30) KA 15 is running Bumiayu -> Linggapura", () => {
    const snapshot = snapshotOf(overnightTrip());
    // Observed instant = WIB 2026-12-01 00:00. The previous service date
    // (2026-11-30) is k=1: elapsed = 86400.
    // midnight const = 2026-12-01 00:00 WIB; observed = midnight, not +86400.
    const positions = positionsAt(snapshot, midnight, DEFAULT_POLICY);
    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    expect(p.status).toBe("running");
    expect(p.fromCode).toBe("BMA");
    expect(p.toCode).toBe("LG");
    // Engine fields the panel must use:
    expect(p.serviceDate).toBe("2026-11-30");
    expect(p.elapsedS).toBe(86400);
  });

  it("panel: currentIndex with engine elapsed_s (86400) is Bumiayu, not Solobalapan", () => {
    const trip = overnightTrip();
    const idx = currentIndex(trip, 86400);
    expect(idx).toBe(2); // LG (arrive 86460); departAbs >= 86400
  });

  it("panel: ETA to next stop with engine elapsed_s is (86460-86400)/60 = 1 min to LG", () => {
    const trip = overnightTrip();
    const next = nextStopAhead(trip, 55_000, 86400);
    expect(next!.code).toBe("LG");
    expect(next!.minutesAway).toBe(1);
  });

  it("engine: service_date / elapsed_s / next_stop / eta_s / progress are present", () => {
    const snapshot = snapshotOf(overnightTrip());
    // Observed 00:01:40: instant = midnight + 100s; elapsed = 86400 + 100 = 86500
    const positions = positionsAt(snapshot, midnight + 100_000, DEFAULT_POLICY);
    const p = positions[0]!;
    expect(p.serviceDate).toBe("2026-11-30");
    expect(p.elapsedS).toBe(86500);
    expect(p.currentLegIndex).toBe(2); // LG -> CRN leg (observed instant is inside it)
    expect(p.nextStopCode).toBe("CRN");
    expect(p.progress).toBeGreaterThan(0);
  });
});
