"""Trapezoidal motion profiles: ``trapezoid_v1`` (ADR 004) and ``trapezoid_taspat_v2`` (ADR 014).

PURE: no I/O, no clock, no randomness.

``trapezoid_v1`` (frozen Phase 5 / ``web/`` baseline):
- ``D = T_j - T_i`` seconds, ``L = S_j - S_i`` metres;
- an end gets an acceleration/deceleration phase ONLY if that row is a ``stop``;
- ``a_s = min(accel_time_s, D/3)``, ``a_e`` likewise;
- cruise speed ``v = L / (D - a_s/2 - a_e/2)``.

``trapezoid_taspat_v2`` (ADR 014):
- Combines per-segment OSM speed limits (``v_osm``) with printed Gapeka
  ``Kecepatan Maksimum`` (``v_gapeka``): raw cap ``min(v_gapeka, v_osm)`` where
  present, never guessing missing values.
- Builds the exact continuous forward/backward acceleration-limited velocity
  envelope with constant service acceleration ``accel_mps2`` and deceleration
  ``decel_mps2`` (``v = 0`` at ends ONLY when that waypoint is a ``stop``).
- Feasible case (``T_min <= D``): deterministic binary search for cruise cap
  ``v_cruise`` so total traversal time equals ``D`` within ``1e-6 s``.
- Conflict case (``T_min > D``): flags ``taspat_conflict = True`` and performs
  deterministic floor relaxation via binary search — raising ``v_floor`` so
  effective cap becomes ``min(v_gapeka, max(v_osm, v_floor))`` until
  ``T(v_floor) == D``. Only if even ``v_gapeka`` alone cannot meet ``D``
  (extreme V13 leg) does it fall back deterministically to ``trapezoid_v1``
  while keeping ``taspat_conflict = True``.

Both models are ASSUMPTIONS about how trains move, not something the Gapeka
states. Outputs always carry ``estimated = True`` and ``motion_model``.
"""

from __future__ import annotations

import bisect
import math
from collections.abc import Sequence
from dataclasses import dataclass

TIME_TOL_S = 1e-6
BISECT_MAX_ITER = 64
MAX_UNCONSTRAINED_MPS = 1000.0


# ---------------------------------------------------------------------------
# trapezoid_v1 (ADR 004 — preserved intact for web/ baseline & v1 fallback)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Leg:
    """One timed leg between waypoint i and waypoint j (``trapezoid_v1``)."""

    t_i: float  # seconds (absolute, since service-date midnight)
    t_j: float
    s_i: float  # metres along the trip polyline
    s_j: float
    ease_start_s: float
    ease_end_s: float
    cruise_mps: float

    @property
    def duration(self) -> float:
        return self.t_j - self.t_i

    @property
    def length(self) -> float:
        return self.s_j - self.s_i


def build_leg(
    t_i: float,
    t_j: float,
    s_i: float,
    s_j: float,
    ease_start: bool,
    ease_end: bool,
    accel_time_s: float,
) -> Leg | None:
    """Build a ``trapezoid_v1`` leg, or None when degenerate (no time or distance)."""
    duration = t_j - t_i
    length = s_j - s_i
    if duration <= 0 or length <= 0:
        return None

    # A leg may not spend more than a third of its time easing at each end.
    ease_s = 0.0 if not ease_start else min(accel_time_s, duration / 3.0)
    ease_e = 0.0 if not ease_end else min(accel_time_s, duration / 3.0)

    # Guard: the eased portions must leave a positive cruise interval.
    if ease_s + ease_e >= duration:
        scale = duration / (ease_s + ease_e + 1e-9) * 0.99
        ease_s *= scale
        ease_e *= scale

    cruise_time = duration - ease_s / 2.0 - ease_e / 2.0
    if cruise_time <= 0:
        return None
    return Leg(
        t_i=t_i,
        t_j=t_j,
        s_i=s_i,
        s_j=s_j,
        ease_start_s=ease_s,
        ease_end_s=ease_e,
        cruise_mps=length / cruise_time,
    )


def distance_at(leg: Leg | TaspatLeg, t: float) -> float:
    """Distance along the leg at absolute time ``t`` (clamped to the leg)."""
    if isinstance(leg, TaspatLeg):
        return taspat_distance_at(leg, t)
    if t <= leg.t_i:
        return leg.s_i
    if t >= leg.t_j:
        return leg.s_j

    v = leg.cruise_mps
    dt = t - leg.t_i
    duration = leg.duration
    a_s = leg.ease_start_s
    a_e = leg.ease_end_s

    if a_s > 0 and dt < a_s:
        accel = v / a_s
        return leg.s_i + 0.5 * accel * dt * dt

    cruise_start = a_s
    cruise_end = duration - a_e
    if dt <= cruise_end:
        return leg.s_i + 0.5 * v * a_s + v * (dt - cruise_start)

    remaining = leg.t_j - t
    decel = v / a_e if a_e > 0 else 0.0
    return leg.s_j - 0.5 * decel * remaining * remaining


def speed_at(leg: Leg | TaspatLeg, t: float) -> float:
    """Speed in m/s at absolute time ``t`` (0 at an eased end)."""
    if isinstance(leg, TaspatLeg):
        return taspat_speed_at(leg, t)
    if t <= leg.t_i or t >= leg.t_j:
        return 0.0
    v = leg.cruise_mps
    a_s = leg.ease_start_s
    a_e = leg.ease_end_s
    dt = t - leg.t_i
    remaining = leg.t_j - t

    if a_s > 0 and dt < a_s:
        return (v / a_s) * dt
    if a_e > 0 and remaining < a_e:
        return (v / a_e) * remaining
    return v


# ---------------------------------------------------------------------------
# trapezoid_taspat_v2 (ADR 014 — exact piecewise acceleration-limited solver)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SpeedZone:
    """One distance span inside a leg with OSM and Gapeka speed caps (km/h)."""

    length_m: float
    osm_kmh: float | None
    gapeka_kmh: float | None

    @property
    def raw_cap_kmh(self) -> float | None:
        if self.osm_kmh is not None and self.gapeka_kmh is not None:
            return min(self.osm_kmh, self.gapeka_kmh)
        if self.gapeka_kmh is not None:
            return self.gapeka_kmh
        return self.osm_kmh


@dataclass(frozen=True)
class ProfilePiece:
    """One constant-acceleration motion piece: s(t) = s0 + v0*dt + 0.5*a*dt^2."""

    t_start: float
    t_end: float
    s_start: float
    s_end: float
    v_start: float
    accel: float
    raw_cap_kmh: float | None


@dataclass(frozen=True)
class TaspatLeg:
    """Precomputed piecewise motion profile for one timed leg (``trapezoid_taspat_v2``)."""

    t_i: float
    t_j: float
    s_i: float
    s_j: float
    pieces: tuple[ProfilePiece, ...]
    piece_end_times: tuple[float, ...]
    zone_end_s: tuple[float, ...]
    zone_raw_cap_kmh: tuple[float | None, ...]
    taspat_conflict: bool
    resolution: str  # "feasible" | "floor_relaxation" | "fallback_trapezoid_v1"
    t_min_s: float
    cruise_mps: float
    relaxed_floor_kmh: float | None = None
    fallback_leg: Leg | None = None

    @property
    def duration(self) -> float:
        return self.t_j - self.t_i

    @property
    def length(self) -> float:
        return self.s_j - self.s_i


def _normalize_zones(zones: Sequence[SpeedZone], target_length_m: float) -> list[SpeedZone]:
    """Merge adjacent identical (osm, gapeka) zones and align length to ``target_length_m``."""
    merged: list[SpeedZone] = []
    for z in zones:
        if z.length_m <= 0:
            continue
        osm = z.osm_kmh if (z.osm_kmh is not None and z.osm_kmh > 0) else None
        gap = z.gapeka_kmh if (z.gapeka_kmh is not None and z.gapeka_kmh > 0) else None
        if merged and merged[-1].osm_kmh == osm and merged[-1].gapeka_kmh == gap:
            prev = merged[-1]
            merged[-1] = SpeedZone(prev.length_m + z.length_m, osm, gap)
        else:
            merged.append(SpeedZone(float(z.length_m), osm, gap))

    if not merged:
        return [SpeedZone(target_length_m, None, None)]

    total = sum(z.length_m for z in merged)
    if total <= 0:
        return [SpeedZone(target_length_m, None, None)]
    if abs(total - target_length_m) > 1e-9:
        scale = target_length_m / total
        merged = [SpeedZone(z.length_m * scale, z.osm_kmh, z.gapeka_kmh) for z in merged]
    return merged


def _boundary_speeds(
    lengths: list[float],
    caps_mps: list[float],
    ease_start: bool,
    ease_end: bool,
    a: float,
    d: float,
) -> list[float]:
    """Exact maximum feasible speeds at zone boundaries via forward + backward passes."""
    n = len(lengths)
    v = [0.0] * (n + 1)
    v[0] = 0.0 if ease_start else caps_mps[0]
    v[n] = 0.0 if ease_end else caps_mps[n - 1]
    for k in range(1, n):
        c0 = caps_mps[k - 1]
        c1 = caps_mps[k]
        v[k] = c0 if c0 < c1 else c1

    # Forward pass (acceleration limited by a)
    for k in range(n):
        vk = v[k]
        if not math.isinf(vk):
            vmax = math.sqrt(vk * vk + 2.0 * a * lengths[k])
            if vmax < v[k + 1]:
                v[k + 1] = vmax

    # Backward pass (braking limited by d)
    for k in range(n - 1, -1, -1):
        vnext = v[k + 1]
        if not math.isinf(vnext):
            vmax = math.sqrt(vnext * vnext + 2.0 * d * lengths[k])
            if vmax < v[k]:
                v[k] = vmax

    return v


def _envelope_time(
    lengths: list[float],
    caps_mps: list[float],
    ease_start: bool,
    ease_end: bool,
    a: float,
    d: float,
) -> float:
    """Minimum traversal time (s) for the acceleration-limited envelope over ``caps_mps``."""
    v = _boundary_speeds(lengths, caps_mps, ease_start, ease_end, a, d)
    inv_2a = 0.5 / a
    inv_2d = 0.5 / d
    denom = a + d
    total_t = 0.0

    for k in range(len(lengths)):
        dx = lengths[k]
        u = caps_mps[k]
        v0 = v[k]
        v1 = v[k + 1]

        if math.isinf(v0) or math.isinf(v1):
            # Completely unconstrained pass-through span -> zero minimum time.
            continue

        v_tri_sq = (2.0 * a * d * dx + d * v0 * v0 + a * v1 * v1) / denom
        u_sq = u * u
        if not math.isinf(u) and v_tri_sq >= u_sq:
            dt_a = (u - v0) / a if u > v0 else 0.0
            ds_a = (u_sq - v0 * v0) * inv_2a if u > v0 else 0.0
            dt_d = (u - v1) / d if u > v1 else 0.0
            ds_d = (u_sq - v1 * v1) * inv_2d if u > v1 else 0.0
            ds_c = dx - ds_a - ds_d
            dt_c = (ds_c / u) if ds_c > 0.0 else 0.0
            total_t += dt_a + dt_c + dt_d
        else:
            vp_sq = max(v0 * v0, v1 * v1, v_tri_sq)
            vp = math.sqrt(vp_sq)
            dt_a = (vp - v0) / a if vp > v0 else 0.0
            dt_d = (vp - v1) / d if vp > v1 else 0.0
            total_t += dt_a + dt_d

    return total_t


def _build_pieces(
    t_i: float,
    t_j: float,
    s_i: float,
    s_j: float,
    lengths: list[float],
    caps_mps: list[float],
    raw_caps_kmh: list[float | None],
    ease_start: bool,
    ease_end: bool,
    a: float,
    d: float,
) -> tuple[tuple[ProfilePiece, ...], float]:
    """Construct exact piecewise constant-acceleration segments and peak speed (m/s)."""
    v = _boundary_speeds(lengths, caps_mps, ease_start, ease_end, a, d)
    inv_2a = 0.5 / a
    inv_2d = 0.5 / d
    denom = a + d

    pieces: list[ProfilePiece] = []
    cur_t = t_i
    cur_s = s_i
    peak_mps = 0.0

    for k in range(len(lengths)):
        dx = lengths[k]
        u = caps_mps[k]
        raw_cap = raw_caps_kmh[k]
        v0 = v[k]
        v1 = v[k + 1]
        zone_s_end = cur_s + dx

        v_tri_sq = (2.0 * a * d * dx + d * v0 * v0 + a * v1 * v1) / denom
        u_sq = u * u
        if v_tri_sq >= u_sq:
            dt_a = (u - v0) / a if u > v0 else 0.0
            ds_a = (u_sq - v0 * v0) * inv_2a if u > v0 else 0.0
            dt_d = (u - v1) / d if u > v1 else 0.0
            ds_d = (u_sq - v1 * v1) * inv_2d if u > v1 else 0.0
            ds_c = max(0.0, dx - ds_a - ds_d)
            dt_c = ds_c / u if ds_c > 0.0 else 0.0
            peak_mps = max(peak_mps, u)

            if dt_a > 1e-12:
                next_t = cur_t + dt_a
                next_s = min(zone_s_end, cur_s + ds_a)
                pieces.append(ProfilePiece(cur_t, next_t, cur_s, next_s, v0, a, raw_cap))
                cur_t, cur_s = next_t, next_s
            if dt_c > 1e-12:
                next_t = cur_t + dt_c
                next_s = min(zone_s_end, cur_s + ds_c)
                pieces.append(ProfilePiece(cur_t, next_t, cur_s, next_s, u, 0.0, raw_cap))
                cur_t, cur_s = next_t, next_s
            if dt_d > 1e-12:
                next_t = cur_t + dt_d
                pieces.append(ProfilePiece(cur_t, next_t, cur_s, zone_s_end, u, -d, raw_cap))
                cur_t, cur_s = next_t, zone_s_end
        else:
            vp = math.sqrt(max(v0 * v0, v1 * v1, v_tri_sq))
            peak_mps = max(peak_mps, vp)
            dt_a = (vp - v0) / a if vp > v0 else 0.0
            ds_a = (vp * vp - v0 * v0) * inv_2a if vp > v0 else 0.0
            dt_d = (vp - v1) / d if vp > v1 else 0.0

            if dt_a > 1e-12:
                next_t = cur_t + dt_a
                next_s = min(zone_s_end, cur_s + ds_a)
                pieces.append(ProfilePiece(cur_t, next_t, cur_s, next_s, v0, a, raw_cap))
                cur_t, cur_s = next_t, next_s
            if dt_d > 1e-12:
                next_t = cur_t + dt_d
                pieces.append(ProfilePiece(cur_t, next_t, cur_s, zone_s_end, vp, -d, raw_cap))
                cur_t, cur_s = next_t, zone_s_end

        cur_s = zone_s_end

    # Pin the final piece endpoints to exact (t_j, s_j) eliminating sub-microsecond drift.
    if pieces:
        last = pieces[-1]
        pieces[-1] = ProfilePiece(
            t_start=last.t_start,
            t_end=t_j,
            s_start=last.s_start,
            s_end=s_j,
            v_start=last.v_start,
            accel=last.accel,
            raw_cap_kmh=last.raw_cap_kmh,
        )
    return tuple(pieces), peak_mps


def build_taspat_leg(
    t_i: float,
    t_j: float,
    s_i: float,
    s_j: float,
    ease_start: bool,
    ease_end: bool,
    zones: Sequence[SpeedZone],
    accel_mps2: float = 0.5,
    decel_mps2: float = 0.6,
    accel_time_s: float = 60.0,
) -> TaspatLeg | None:
    """Build a ``trapezoid_taspat_v2`` leg, or None when degenerate."""
    duration = t_j - t_i
    length = s_j - s_i
    if duration <= 0 or length <= 0:
        return None

    norm = _normalize_zones(zones, length)
    lengths = [z.length_m for z in norm]
    osm_mps = [None if z.osm_kmh is None else z.osm_kmh / 3.6 for z in norm]
    gapeka_mps = [None if z.gapeka_kmh is None else z.gapeka_kmh / 3.6 for z in norm]
    raw_caps_kmh = [z.raw_cap_kmh for z in norm]
    raw_caps_mps = [math.inf if c is None else c / 3.6 for c in raw_caps_kmh]

    # Cumulative zone boundaries along the trip polyline for cap_at_s lookup.
    zone_end_s_list: list[float] = []
    acc_s = s_i
    for z in norm:
        acc_s += z.length_m
        zone_end_s_list.append(acc_s)
    zone_end_s_list[-1] = s_j
    zone_end_s = tuple(zone_end_s_list)
    zone_raw_cap = tuple(raw_caps_kmh)

    # 1. Compute exact minimum traversal time T_min under raw min(v_gapeka, v_osm).
    t_min = _envelope_time(lengths, raw_caps_mps, ease_start, ease_end, accel_mps2, decel_mps2)

    # 2. Feasible case (T_min <= D): binary search for v_cruise so T(v_cruise) == D.
    if t_min <= duration + TIME_TOL_S:
        avg_mps = length / duration
        finite_raw = [c for c in raw_caps_mps if not math.isinf(c)]
        all_finite = len(finite_raw) == len(raw_caps_mps)

        v_lo = max(1e-4, 0.5 * avg_mps)
        if all_finite:
            v_hi = max(finite_raw)
        else:
            v_hi = max([avg_mps * 2.0 + 10.0, *finite_raw])
            while v_hi < MAX_UNCONSTRAINED_MPS:
                caps_hi = [v_hi if math.isinf(c) else min(c, v_hi) for c in raw_caps_mps]
                if (
                    _envelope_time(lengths, caps_hi, ease_start, ease_end, accel_mps2, decel_mps2)
                    <= duration + TIME_TOL_S
                ):
                    break
                v_hi = min(MAX_UNCONSTRAINED_MPS, v_hi * 2.0)

        # Ensure lower bracket strictly exceeds duration.
        while v_lo > 1e-6:
            caps_lo = [min(c, v_lo) for c in raw_caps_mps]
            if (
                _envelope_time(lengths, caps_lo, ease_start, ease_end, accel_mps2, decel_mps2)
                >= duration
            ):
                break
            v_lo *= 0.5

        best_v = v_hi
        if abs(t_min - duration) > TIME_TOL_S:
            lo, hi = v_lo, v_hi
            for _ in range(BISECT_MAX_ITER):
                mid = 0.5 * (lo + hi)
                caps_mid = [mid if math.isinf(c) else min(c, mid) for c in raw_caps_mps]
                t_mid = _envelope_time(
                    lengths, caps_mid, ease_start, ease_end, accel_mps2, decel_mps2
                )
                best_v = mid
                if abs(t_mid - duration) <= TIME_TOL_S:
                    break
                if t_mid > duration:
                    lo = mid
                else:
                    hi = mid

        chosen_caps = [best_v if math.isinf(c) else min(c, best_v) for c in raw_caps_mps]
        pieces, peak_mps = _build_pieces(
            t_i,
            t_j,
            s_i,
            s_j,
            lengths,
            chosen_caps,
            raw_caps_kmh,
            ease_start,
            ease_end,
            accel_mps2,
            decel_mps2,
        )
        return TaspatLeg(
            t_i=t_i,
            t_j=t_j,
            s_i=s_i,
            s_j=s_j,
            pieces=pieces,
            piece_end_times=tuple(p.t_end for p in pieces),
            zone_end_s=zone_end_s,
            zone_raw_cap_kmh=zone_raw_cap,
            taspat_conflict=False,
            resolution="feasible",
            t_min_s=t_min,
            cruise_mps=peak_mps,
            relaxed_floor_kmh=None,
            fallback_leg=None,
        )

    # 3. Conflict case (T_min > D): flag taspat_conflict = True.
    # Check whether relaxing OSM caps (keeping Gapeka caps intact) can satisfy D.
    has_osm = any(v is not None for v in osm_mps)
    gapeka_only_caps = [math.inf if g is None else g for g in gapeka_mps]
    t_gapeka_only = _envelope_time(
        lengths, gapeka_only_caps, ease_start, ease_end, accel_mps2, decel_mps2
    )

    if has_osm and t_gapeka_only <= duration + TIME_TOL_S:
        # 3a. Floor relaxation: raise v_floor so effective cap = min(v_gapeka, max(v_osm, v_floor)).
        def _floor_caps(v_floor: float) -> list[float]:
            out: list[float] = []
            for o, g in zip(osm_mps, gapeka_mps, strict=True):
                if o is None:
                    eff = v_floor if g is None else g
                else:
                    relaxed = o if o > v_floor else v_floor
                    eff = relaxed if g is None else min(g, relaxed)
                out.append(eff)
            return out

        finite_osm = [o for o in osm_mps if o is not None]
        finite_gap = [g for g in gapeka_mps if g is not None]
        lo = min(finite_osm)
        if len(finite_gap) == len(gapeka_mps):
            hi = max(finite_gap)
        else:
            hi = max([length / duration * 2.0 + 10.0, *finite_osm, *finite_gap])
            while hi < MAX_UNCONSTRAINED_MPS:
                if (
                    _envelope_time(
                        lengths, _floor_caps(hi), ease_start, ease_end, accel_mps2, decel_mps2
                    )
                    <= duration + TIME_TOL_S
                ):
                    break
                hi = min(MAX_UNCONSTRAINED_MPS, hi * 2.0)

        t_hi = _envelope_time(
            lengths, _floor_caps(hi), ease_start, ease_end, accel_mps2, decel_mps2
        )
        if t_hi <= duration + TIME_TOL_S:
            best_floor = hi
            for _ in range(BISECT_MAX_ITER):
                mid = 0.5 * (lo + hi)
                t_mid = _envelope_time(
                    lengths, _floor_caps(mid), ease_start, ease_end, accel_mps2, decel_mps2
                )
                best_floor = mid
                if abs(t_mid - duration) <= TIME_TOL_S:
                    break
                if t_mid > duration:
                    lo = mid
                else:
                    hi = mid

            chosen_caps = _floor_caps(best_floor)
            pieces, peak_mps = _build_pieces(
                t_i,
                t_j,
                s_i,
                s_j,
                lengths,
                chosen_caps,
                raw_caps_kmh,
                ease_start,
                ease_end,
                accel_mps2,
                decel_mps2,
            )
            return TaspatLeg(
                t_i=t_i,
                t_j=t_j,
                s_i=s_i,
                s_j=s_j,
                pieces=pieces,
                piece_end_times=tuple(p.t_end for p in pieces),
                zone_end_s=zone_end_s,
                zone_raw_cap_kmh=zone_raw_cap,
                taspat_conflict=True,
                resolution="floor_relaxation",
                t_min_s=t_min,
                cruise_mps=peak_mps,
                relaxed_floor_kmh=best_floor * 3.6,
                fallback_leg=None,
            )

    # 3b. Extreme V13 / kinematic fallback: even Gapeka-only cannot meet D.
    fallback = build_leg(t_i, t_j, s_i, s_j, ease_start, ease_end, accel_time_s)
    if fallback is None:
        return None
    return TaspatLeg(
        t_i=t_i,
        t_j=t_j,
        s_i=s_i,
        s_j=s_j,
        pieces=(),
        piece_end_times=(),
        zone_end_s=zone_end_s,
        zone_raw_cap_kmh=zone_raw_cap,
        taspat_conflict=True,
        resolution="fallback_trapezoid_v1",
        t_min_s=t_min,
        cruise_mps=fallback.cruise_mps,
        relaxed_floor_kmh=None,
        fallback_leg=fallback,
    )


def taspat_distance_at(leg: TaspatLeg, t: float) -> float:
    """Distance along a ``TaspatLeg`` at absolute time ``t`` in O(log P)."""
    if t <= leg.t_i:
        return leg.s_i
    if t >= leg.t_j:
        return leg.s_j
    if leg.fallback_leg is not None:
        return distance_at(leg.fallback_leg, t)
    if not leg.pieces:
        return leg.s_i

    idx = bisect.bisect_left(leg.piece_end_times, t)
    if idx >= len(leg.pieces):
        return leg.s_j
    p = leg.pieces[idx]
    dt = max(0.0, min(p.t_end - p.t_start, t - p.t_start))
    s = p.s_start + p.v_start * dt + 0.5 * p.accel * dt * dt
    if s < p.s_start:
        return p.s_start
    if s > p.s_end:
        return p.s_end
    return s


def taspat_speed_at(leg: TaspatLeg, t: float) -> float:
    """Speed in m/s along a ``TaspatLeg`` at absolute time ``t`` in O(log P)."""
    if t <= leg.t_i or t >= leg.t_j:
        return 0.0
    if leg.fallback_leg is not None:
        return speed_at(leg.fallback_leg, t)
    if not leg.pieces:
        return 0.0

    idx = bisect.bisect_left(leg.piece_end_times, t)
    if idx >= len(leg.pieces):
        idx = len(leg.pieces) - 1
    p = leg.pieces[idx]
    dt = max(0.0, min(p.t_end - p.t_start, t - p.t_start))
    return max(0.0, p.v_start + p.accel * dt)


def cap_at_s(leg: Leg | TaspatLeg, s_m: float) -> float | None:
    """Active raw track/Gapeka speed cap (km/h) at distance ``s_m``, or None."""
    if not isinstance(leg, TaspatLeg) or not leg.zone_end_s:
        return None
    idx = bisect.bisect_left(leg.zone_end_s, s_m)
    if idx >= len(leg.zone_raw_cap_kmh):
        idx = len(leg.zone_raw_cap_kmh) - 1
    return leg.zone_raw_cap_kmh[idx]
