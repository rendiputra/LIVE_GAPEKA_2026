/**
 * Fix 3 + ADR 016: the physical rail network geometry.
 *
 * `trips.flatMap(t => t.segments)` repeats the same segments across hundreds of
 * trains. Single-track reverse pairs must collapse to ONE physical LineString
 * (no double-stroking), while double-track Right-Hand Running (RHT) corridors
 * keep BOTH parallel tracks so opposing rails render cleanly in Default mode.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { buildSnapshot } from "../engine/load";
import { railNetworkGeoJSON, uniqueRailSegments } from "./layers";
import { readExportedBundle, segmentGeom, trip, waypoint } from "../engine/testUtils";
import type { ScheduleSnapshot } from "../engine/types";

let snapshot: ScheduleSnapshot;
let expectedSegments: number;

beforeAll(async () => {
  const bundle = await readExportedBundle();
  expectedSegments = bundle.manifest.counts.segments;
  snapshot = buildSnapshot(bundle);
});

describe("uniqueRailSegments", () => {
  it("matches manifest.counts.segments by deduplicating single-track and keeping double-track", () => {
    const flattened = snapshot.trips.flatMap((t) => t.segments);
    const unique = uniqueRailSegments(snapshot.trips);

    // The naive list is far larger than the physical network.
    expect(flattened.length).toBeGreaterThan(unique.length * 3);
    expect(unique).toHaveLength(expectedSegments);
    expect(unique.length).toBeGreaterThan(391);

    // Double-track CKP <-> CBR must retain BOTH opposing parallel tracks.
    const ckpToCbr = unique.find((s) => s.fromCode === "CKP" && s.toCode === "CBR");
    const cbrToCkp = unique.find((s) => s.fromCode === "CBR" && s.toCode === "CKP");
    expect(ckpToCbr).toBeDefined();
    expect(cbrToCkp).toBeDefined();
    expect(ckpToCbr!.lengthM).not.toBe(cbrToCkp!.lengthM);
  });

  it("collapses identical single-track reverse pairs to 1 line and keeps parallel double-track as 2", () => {
    const singleFwd = segmentGeom({
      fromCode: "A",
      toCode: "B",
      lengthM: 1000,
      coordinates: [
        { lat: -6.4, lon: 107.45 },
        { lat: -6.41, lon: 107.45 },
      ],
    });
    const singleRev = segmentGeom({
      fromCode: "B",
      toCode: "A",
      lengthM: 1000,
      coordinates: [
        { lat: -6.41, lon: 107.45 },
        { lat: -6.4, lon: 107.45 },
      ],
    });
    const doubleWest = segmentGeom({
      fromCode: "C",
      toCode: "D",
      lengthM: 1000,
      coordinates: [
        { lat: -6.42, lon: 107.45 },
        { lat: -6.43, lon: 107.45 },
      ],
    });
    const doubleEast = segmentGeom({
      fromCode: "D",
      toCode: "C",
      lengthM: 1000,
      coordinates: [
        { lat: -6.43, lon: 107.45005 },
        { lat: -6.42, lon: 107.45005 },
      ],
    });
    const t1 = trip({
      tripId: "t1",
      waypoints: [
        waypoint({ seq: 0, stationCode: "A", sM: 0 }),
        waypoint({ seq: 1, stationCode: "D", sM: 2000 }),
      ],
      segments: [singleFwd, doubleWest],
      firstAbs: 0,
      lastAbs: 600,
    });
    const t2 = trip({
      tripId: "t2",
      waypoints: [
        waypoint({ seq: 0, stationCode: "D", sM: 0 }),
        waypoint({ seq: 1, stationCode: "A", sM: 2000 }),
      ],
      segments: [doubleEast, singleRev],
      firstAbs: 0,
      lastAbs: 600,
    });

    const unique = uniqueRailSegments([t1, t2]);
    // 1 single-track (A-B deduplicated) + 2 parallel double-track (C-D and D-C) = 3
    expect(unique).toHaveLength(3);
  });

  it("keeps positive length and multi-point geometry on every segment", () => {
    for (const segment of uniqueRailSegments(snapshot.trips)) {
      expect(segment.lengthM).toBeGreaterThan(0);
      expect(segment.coordinates.length).toBeGreaterThan(1);
    }
  });

  it("is empty for a snapshot with no trips", () => {
    expect(uniqueRailSegments([])).toEqual([]);
  });
});

describe("railNetworkGeoJSON", () => {
  it("emits one LineString per unique physical segment matching manifest.counts.segments", () => {
    const collection = railNetworkGeoJSON(snapshot.trips);
    expect(collection.type).toBe("FeatureCollection");
    expect(collection.features).toHaveLength(expectedSegments);
    for (const feature of collection.features) {
      expect(feature.geometry.type).toBe("LineString");
    }
  });

  it("orders coordinates as [lon, lat]", () => {
    const [feature] = railNetworkGeoJSON(snapshot.trips).features;
    const geometry = feature!.geometry as {
      type: "LineString";
      coordinates: ReadonlyArray<readonly [number, number]>;
    };
    const [lon, lat] = geometry.coordinates[0]!;
    // Every Java station is inside this box; swapped coordinates would leave it.
    expect(lat).toBeGreaterThan(-9.5);
    expect(lat).toBeLessThan(-5.5);
    expect(lon).toBeGreaterThan(105);
    expect(lon).toBeLessThan(115);
  });

  it("uses stable unique ids derived from the directed station pair", () => {
    const ids = railNetworkGeoJSON(snapshot.trips).features.map((feature) => feature.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});