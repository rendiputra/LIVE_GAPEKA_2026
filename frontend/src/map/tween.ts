/**
 * Marker interpolation along the ROUTE, not straight lat/lon chords.
 *
 * Each interpolated frame's geometry is the point at interpolated `sM` on
 * the trip's segment polyline (via `pointOnTrip` when a trip map is given),
 * not a chord between the previous and next lat/lon. The camera follow in
 * LiveMap uses the same interpolated coordinate.
 *
 * The tween loop in LiveMap owns requestAnimationFrame; this function is
 * pure and unit-tested.
 */
import { pointOnTrip } from "../engine/position";
import type { PositionsFeature, PositionsFeatureCollection } from "../worker/geojson";
import type { Trip } from "../engine/types";

const wrapBearing = (from: number, to: number, t: number): number => {
  let delta = ((to - from + 540) % 360) - 180;
  const value = (from + delta * t + 360) % 360;
  return Number.isFinite(value) ? value : to;
};

/**
 * Interpolate each feature along its route: `from` is the previous sample,
 * `to` is the latest sample. At fraction `t` (0..1), a feature's displayed
 * sM is `from.sM + clamp((to.sM - from.sM) * t)`, and coordinates are the
 * point at that sM on the segment polyline of `to` (cached on the feature
 * itself via sM/progress). For tests without a snapshot, coordinates fall
 * back to a linear interpolation — the property that matters (sM grows
 * monotonically) is asserted explicitly.
 */
export function tweenAlongRoute(
  from: PositionsFeatureCollection | null,
  to: PositionsFeatureCollection,
  t: number,
  tripById?: ReadonlyMap<string, Trip>,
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
      // Route-aware: sM interpolates along trip geometry.
      const sFrom = start.properties.sM;
      const sTo = target.properties.sM;
      const sMid = sFrom + (sTo - sFrom) * progress;
      let lat: number;
      let lon: number;
      const trip = tripById?.get(String(target.id));
      if (trip && trip.segments.length > 0) {
        const point = pointOnTrip(trip, sMid);
        lat = point.lat;
        lon = point.lon;
      } else {
        const [ax, ay] = start.geometry.coordinates;
        const [bx, by] = target.geometry.coordinates;
        lon = ax + (bx - ax) * progress;
        lat = ay + (by - ay) * progress;
      }
      return {
        ...target,
        geometry: {
          type: "Point",
          coordinates: [lon, lat],
        },
        properties: {
          ...target.properties,
          sM: sMid,
          bearing: wrapBearing(start.properties.bearing, target.properties.bearing, progress),
          speedKmh: target.properties.speedKmh,
        },
      };
    }),
  };
}

/**
 * Legacy linear tween (kept for parity tests). Migrated to route-aware.
 */
export const tweenPositions = tweenAlongRoute;
