/**
 * Marker interpolation between two position samples.
 *
 * The worker publishes positions at 1 Hz (Live) or 4 Hz (Simulasi). Drawing
 * those samples directly makes markers jump once per second. The map tweens
 * between the previous and the new sample on the main thread, without touching
 * React state.
 *
 * Pure and unit-tested; `LiveMap` owns the requestAnimationFrame loop.
 */
import type { PositionsFeature, PositionsFeatureCollection } from "../worker/geojson";

const wrapBearing = (from: number, to: number, t: number): number => {
  let delta = ((to - from + 540) % 360) - 180;
  const value = (from + delta * t + 360) % 360;
  return Number.isFinite(value) ? value : to;
};

export function tweenPositions(
  from: PositionsFeatureCollection | null,
  to: PositionsFeatureCollection,
  t: number,
): PositionsFeatureCollection {
  const progress = Math.min(1, Math.max(0, t));
  if (!from || progress >= 1) return to;

  const previous = new Map<string, PositionsFeature>();
  for (const feature of from.features) previous.set(String(feature.id), feature);

  return {
    type: "FeatureCollection",
    features: to.features.map((target) => {
      const start = previous.get(String(target.id));
      if (!start) return target;
      const [ax, ay] = start.geometry.coordinates;
      const [bx, by] = target.geometry.coordinates;
      return {
        ...target,
        geometry: {
          type: "Point",
          coordinates: [ax + (bx - ax) * progress, ay + (by - ay) * progress],
        },
        properties: {
          ...target.properties,
          bearing: wrapBearing(start.properties.bearing, target.properties.bearing, progress),
        },
      };
    }),
  };
}
