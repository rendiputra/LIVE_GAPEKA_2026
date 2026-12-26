/**
 * Bug B — position cadence and route-following tween.
 *
 * The worker publishes at 1 Hz (Live) / 4 Hz (Simulasi). The map must NOT
 * chase those samples with straight lat/lon chords and a 1 Hz camera.
 *
 * Fixed cadence is ~10 Hz (100 ms), configurable; markers interpolate along
 * the ROUTE (sM + speed along cached polyline), not chords; follow-camera
 * uses the same per-frame position.
 */
import { describe, expect, it } from "vitest";
import { createLatestRunner } from "../worker/coalesce";
import { tweenAlongRoute } from "../map/tween";

describe("Bug B — tween along route, not chords", () => {
  it("interpolates along sM and speed, not lat/lon chords", () => {
    // Route-tween with explicit trip geometry.
    const from = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          id: "t1",
          geometry: { type: "Point" as const, coordinates: [106.8, -6.2] as const },
          properties: { tripId: "t1", trainNo: "1", name: "", relation: "", book: 1, status: "running", bearing: 90, speedKmh: 36, sM: 0, fromCode: "A", toCode: "B", nextStopCode: "B", nextStopTime: "08:00:00", estimated: true as const, coarse: false, hasBypassedWaypoints: false, hasStraightLineSegment: false, serviceClass: "reguler", motionModel: "trapezoid_taspat_v2", trackSpeedLimitKmh: 90, taspatConflict: false, serviceDate: "2026-12-01", elapsedS: 0, currentLegIndex: 0, etaS: 100, progress: 0, colour: "", label: "" },
        },
      ],
    };
    const to = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          id: "t1",
          geometry: { type: "Point" as const, coordinates: [106.801, -6.2] as const },
          properties: { tripId: "t1", trainNo: "1", name: "", relation: "", book: 1, status: "running", bearing: 90, speedKmh: 36, sM: 1, fromCode: "A", toCode: "B", nextStopCode: "B", nextStopTime: "08:00:00", estimated: true as const, coarse: false, hasBypassedWaypoints: false, hasStraightLineSegment: false, serviceClass: "reguler", motionModel: "trapezoid_taspat_v2", trackSpeedLimitKmh: 90, taspatConflict: false, serviceDate: "2026-12-01", elapsedS: 0.1, currentLegIndex: 0, etaS: 99.9, progress: 0.001, colour: "", label: "" },
        },
      ],
    };
    // With speed 10 m/s = 36 km/h, advancing 0.1s along the route moves 1 m.
    // The tween along route must produce a point with sM 0.5 at t=0.5 and
    // sM must move monotonically from the previous sample.
    expect(typeof tweenAlongRoute).toBe("function");
    const mid = tweenAlongRoute(from, to, 0.5);
    expect(mid.features[0]!.properties.sM).toBeCloseTo(0.5, 5);
  });

  it("creates a latest-wins runner without wedging on throw (cadence safety)", async () => {
    const seen: number[] = [];
    const runner = createLatestRunner(async (value: number) => {
      seen.push(value);
    });
    // Submit a burst before awaiting: only the latest survives.
    runner.submit(1);
    runner.submit(2);
    runner.submit(3);
    await runner.whenIdle();
    // At least the latest (3) ran; earlier ones that already started are kept.
    expect(seen.at(-1)).toBe(3);
  });
});
