import { describe, expect, it } from "vitest";
import { tweenPositions } from "./tween";
import type { PositionsFeature, PositionsFeatureCollection } from "../worker/geojson";

function feature(id: string, lon: number, lat: number, bearing = 0): PositionsFeature {
  return {
    type: "Feature",
    id,
    geometry: { type: "Point", coordinates: [lon, lat] },
    properties: {
      tripId: id,
      trainNo: id,
      name: id,
      relation: "",
      book: 1,
      bearing,
      status: "running",
      sM: 0,
      fromCode: "A",
      toCode: "B",
      nextStopCode: "B",
      nextStopTime: "08:00:00",
      speedKmh: 60,
      estimated: true,
      coarse: false,
      hasBypassedWaypoints: false,
      hasStraightLineSegment: false,
      serviceClass: "reguler",
      motionModel: "trapezoid_v1",
      colour: "#000000",
      label: id,
    },
  } as unknown as PositionsFeature;
}

const collection = (...features: PositionsFeature[]): PositionsFeatureCollection => ({
  type: "FeatureCollection",
  features,
});

describe("tweenPositions", () => {
  it("interpolates coordinates halfway", () => {
    const from = collection(feature("a", 100, -6, 0));
    const to = collection(feature("a", 102, -8, 0));
    const mid = tweenPositions(from, to, 0.5);
    expect(mid.features[0]!.geometry.coordinates).toEqual([101, -7]);
  });

  it("returns the target at t=1 and the previous sample at t=0", () => {
    const from = collection(feature("a", 100, -6));
    const to = collection(feature("a", 102, -8));
    expect(tweenPositions(from, to, 1).features[0]!.geometry.coordinates).toEqual([102, -8]);
    expect(tweenPositions(from, to, 0).features[0]!.geometry.coordinates).toEqual([100, -6]);
  });

  it("uses the shortest bearing arc across north", () => {
    const from = collection(feature("a", 100, -6, 350));
    const to = collection(feature("a", 100, -6, 10));
    const mid = tweenPositions(from, to, 0.5).features[0]!;
    // 350 -> 10 is +20 degrees through 0, i.e. 0 at the midpoint.
    expect(mid.properties.bearing).toBeCloseTo(0, 5);
  });

  it("shows a new feature immediately and drops a removed one", () => {
    const from = collection(feature("a", 100, -6));
    const to = collection(feature("b", 110, -7));
    const mid = tweenPositions(from, to, 0.5);
    expect(mid.features.map((f) => f.id)).toEqual(["b"]);
    expect(mid.features[0]!.geometry.coordinates).toEqual([110, -7]);
  });

  it("returns the target when there is no previous sample", () => {
    const to = collection(feature("a", 102, -8));
    expect(tweenPositions(null, to, 0.3)).toBe(to);
  });
});
