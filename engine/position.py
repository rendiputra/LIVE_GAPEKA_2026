"""Pure position estimation (Phase 5).

PURE by contract: input is a snapshot, an aware datetime and an explicit policy.
No database, no network, no system clock, no randomness.

Time model (E2): every Java station is WIB. Schedule times are seconds from the
start of the SERVICE DATE, plus 86400 * day_offset. For a query instant we look
at service dates date(t_local) - k for k in 0..max_day_offset, so a trip that
started "yesterday" still appears after midnight (e.g. KA 260F).
"""

from __future__ import annotations

import math
import weakref
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from engine.model import (
    MOTION_MODEL_V1,
    STATUS_AT_STATION,
    STATUS_RUNNING,
    Policy,
    SegmentGeom,
    Snapshot,
    TrainPosition,
    Trip,
    Waypoint,
)
from engine.profile import (
    Leg,
    SpeedZone,
    TaspatLeg,
    build_leg,
    build_taspat_leg,
    cap_at_s,
    distance_at,
    speed_at,
)

WIB = ZoneInfo("Asia/Jakarta")
UTC = UTC


def _local(instant: datetime) -> datetime:
    if instant.tzinfo is None:
        raise ValueError("positions_at requires an aware datetime")
    return instant.astimezone(WIB)


def _bearing(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lon1 = math.radians(a[0]), math.radians(a[1])
    lat2, lon2 = math.radians(b[0]), math.radians(b[1])
    dlon = lon2 - lon1
    x = math.sin(dlon) * math.cos(lat2)
    y = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlon)
    return (math.degrees(math.atan2(x, y)) + 360) % 360


def _point_on_trip(trip: Trip, s_m: float) -> tuple[float, float]:
    """(lat, lon) at distance ``s_m`` along the trip's oriented polyline."""
    if not trip.segments:
        raise ValueError(f"trip {trip.trip_id} has no geometry")

    offset = 0.0
    for segment in trip.segments:
        if s_m <= offset + segment.length_m or segment is trip.segments[-1]:
            return segment.point_at(max(0.0, min(segment.length_m, s_m - offset)))
        offset += segment.length_m
    return trip.segments[-1].coordinates[-1]


def _segment_at(trip: Trip, s_m: float) -> SegmentGeom:
    offset = 0.0
    for segment in trip.segments:
        if s_m <= offset + segment.length_m or segment is trip.segments[-1]:
            return segment
        offset += segment.length_m
    return trip.segments[-1]


def _bearing_at(trip: Trip, s_m: float) -> float:
    segment = _segment_at(trip, s_m)
    point = segment.point_at(0.0)
    # A short step forward gives a stable tangent without extra state.
    ahead = segment.point_at(min(segment.length_m, 25.0))
    if ahead == point and len(segment.coordinates) > 1:
        return _bearing(segment.coordinates[0], segment.coordinates[1])
    return _bearing(point, ahead)


def _timed_waypoints(trip: Trip) -> list[tuple[int, Waypoint, int]]:
    """Waypoints with a usable departure/arrival, as (abs_time, waypoint, kind)."""
    out = []
    for waypoint in trip.waypoints:
        if waypoint.depart_abs is not None:
            out.append((waypoint.depart_abs, waypoint, 0))
    return out


def _leg_zones(trip: Trip, s_i: float, s_j: float) -> list[SpeedZone]:
    """Assemble ``SpeedZone`` spans covering ``[s_i, s_j]`` from trip segments and waypoints."""
    zones: list[SpeedZone] = []
    # Map each segment index k to its departing waypoint's printed Gapeka max speed.
    # In snapshot.py, trip.segments[k] connects trip.waypoints[k] -> trip.waypoints[k + 1].
    offset = 0.0
    for idx, segment in enumerate(trip.segments):
        seg_start = offset
        seg_end = offset + segment.length_m
        offset = seg_end

        if seg_end <= s_i + 1e-6:
            continue
        if seg_start >= s_j - 1e-6:
            break

        gapeka_kmh = trip.waypoints[idx].max_speed_kmh if idx < len(trip.waypoints) else None
        clip_lo = max(0.0, s_i - seg_start)
        clip_hi = min(segment.length_m, s_j - seg_start)
        if clip_hi <= clip_lo:
            continue

        if not segment.speed_profile:
            zones.append(SpeedZone(clip_hi - clip_lo, None, gapeka_kmh))
            continue

        prev_s = 0.0
        last_p = len(segment.speed_profile) - 1
        for p_idx, (end_s, osm_kmh) in enumerate(segment.speed_profile):
            span_end = segment.length_m if p_idx == last_p else end_s
            lo = max(prev_s, clip_lo)
            hi = min(span_end, clip_hi)
            if hi > lo:
                zones.append(SpeedZone(hi - lo, osm_kmh, gapeka_kmh))
            prev_s = span_end

    if not zones:
        zones.append(SpeedZone(max(0.0, s_j - s_i), None, None))
    return zones


# Pure O(1) identity-keyed memoization cache for precomputed trip legs.
# Uses weakref finalizers so synthetic trips are collected cleanly with zero
# id()-reuse hazards and zero extra fields on the frozen Trip dataclass.
_LEG_CACHE: dict[int, tuple[weakref.ref[Trip], dict[tuple, tuple]]] = {}


def _legs(trip: Trip, policy: Policy) -> tuple[tuple[Leg | TaspatLeg, Waypoint, Waypoint], ...]:
    """Build all timed legs for a trip once and memoize by kinematic policy parameters."""
    cache_key = (
        policy.motion_model,
        policy.accel_time_s,
        policy.accel_mps2,
        policy.decel_mps2,
    )
    tid_key = id(trip)
    slot = _LEG_CACHE.get(tid_key)
    if slot is not None and slot[0]() is trip:
        cached = slot[1].get(cache_key)
        if cached is not None:
            return cached

    timed = [w for w in trip.waypoints if w.arrive_abs is not None and w.depart_abs is not None]
    legs: list[tuple[Leg | TaspatLeg, Waypoint, Waypoint]] = []
    use_v1 = policy.motion_model == MOTION_MODEL_V1

    for a, b in zip(timed, timed[1:], strict=False):
        if use_v1:
            leg: Leg | TaspatLeg | None = build_leg(
                t_i=float(a.depart_abs),
                t_j=float(b.arrive_abs),
                s_i=a.s_m,
                s_j=b.s_m,
                ease_start=a.stop_type == "stop",
                ease_end=b.stop_type == "stop",
                accel_time_s=policy.accel_time_s,
            )
        else:
            zones = _leg_zones(trip, a.s_m, b.s_m)
            leg = build_taspat_leg(
                t_i=float(a.depart_abs),
                t_j=float(b.arrive_abs),
                s_i=a.s_m,
                s_j=b.s_m,
                ease_start=a.stop_type == "stop",
                ease_end=b.stop_type == "stop",
                zones=zones,
                accel_mps2=policy.accel_mps2,
                decel_mps2=policy.decel_mps2,
                accel_time_s=policy.accel_time_s,
            )
        if leg is not None:
            legs.append((leg, a, b))

    result = tuple(legs)
    if slot is None or slot[0]() is not trip:
        ref = weakref.ref(trip, lambda _r, k=tid_key: _LEG_CACHE.pop(k, None))
        per_policy: dict[tuple, tuple] = {}
        _LEG_CACHE[tid_key] = (ref, per_policy)
    else:
        per_policy = slot[1]
    per_policy[cache_key] = result
    return result


def _next_stop(trip: Trip, s_m: float) -> tuple[str | None, str | None]:
    """The next STOP row at or beyond the current distance, and its printed time."""
    for waypoint in trip.waypoints:
        if waypoint.s_m >= s_m - 1e-6 and waypoint.stop_type == "stop":
            printed = (
                waypoint.arrive_sod if waypoint.arrive_sod is not None else waypoint.depart_sod
            )
            text = None
            if printed is not None:
                h, rem = divmod(int(printed), 3600)
                m, s = divmod(rem, 60)
                text = f"{h:02d}:{m:02d}:{s:02d}"
            return waypoint.station_code, text
    return None, None


def _active_service_dates(local: datetime, policy: Policy, max_day_offset: int):
    today = local.date()
    for k in range(0, max_day_offset + 1):
        yield today - timedelta(days=k)


def _visible(trip: Trip, policy: Policy) -> bool:
    if not trip.is_visible(policy):
        return False
    # fakultatif AND unknown classes are hidden unless explicitly shown (E3).
    return policy.show_fakultatif or trip.service_class == "reguler"


def positions_at(
    snapshot: Snapshot,
    instant: datetime,
    policy: Policy | None = None,
) -> list[TrainPosition]:
    """Estimated positions of every visible, active trip at ``instant``."""
    policy = policy or Policy()
    local = _local(instant)
    out: list[TrainPosition] = []

    for service_date in _active_service_dates(local, policy, snapshot.max_day_offset):
        midnight = datetime(service_date.year, service_date.month, service_date.day, tzinfo=WIB)
        elapsed = (local - midnight).total_seconds()

        for trip in snapshot.trips:
            if not _visible(trip, policy):
                continue
            if not (trip.first_abs <= elapsed <= trip.last_abs):
                continue

            legs = _legs(trip, policy)
            if not legs:
                continue

            position = _position_for(trip, legs, elapsed, policy, service_date.isoformat(), elapsed)
            if position is not None:
                out.append(position)
    return out


def _position_for(
    trip: Trip,
    legs: tuple[tuple[Leg | TaspatLeg, Waypoint, Waypoint], ...],
    elapsed: float,
    policy: Policy,
    service_date: str = "",
    elapsed_s: float = 0.0,
) -> TrainPosition | None:
    # Dwell at a station, or running along a leg.
    for index, (leg, a, b) in enumerate(legs):
        if (
            a.depart_abs is not None
            and a.arrive_abs is not None
            and a.arrive_abs <= elapsed < a.depart_abs
        ):
            return _make(
                trip,
                a.s_m,
                STATUS_AT_STATION,
                0.0,
                a,
                b,
                index,
                service_date,
                elapsed_s,
                motion_model=policy.motion_model,
            )
        if leg.t_i <= elapsed <= leg.t_j:
            if elapsed <= leg.t_i:
                return _make(
                    trip,
                    leg.s_i,
                    STATUS_AT_STATION,
                    0.0,
                    a,
                    b,
                    index,
                    service_date,
                    elapsed_s,
                    motion_model=policy.motion_model,
                )
            if elapsed >= leg.t_j:
                return _make(
                    trip,
                    leg.s_j,
                    STATUS_AT_STATION,
                    0.0,
                    a,
                    b,
                    index,
                    service_date,
                    elapsed_s,
                    motion_model=policy.motion_model,
                )
            s = distance_at(leg, elapsed)
            v = speed_at(leg, elapsed)
            track_cap = cap_at_s(leg, s)
            conflict = isinstance(leg, TaspatLeg) and leg.taspat_conflict
            return _make(
                trip,
                s,
                STATUS_RUNNING,
                v,
                a,
                b,
                index,
                service_date,
                elapsed_s,
                motion_model=policy.motion_model,
                track_speed_limit_kmh=track_cap,
                taspat_conflict=conflict,
            )

    last = legs[-1]
    if last[0].t_j <= elapsed <= last[0].t_j + policy.terminal_linger_s:
        return _make(
            trip,
            last[0].s_j,
            STATUS_AT_STATION,
            0.0,
            last[1],
            last[2],
            len(legs) - 1,
            service_date,
            elapsed_s,
            motion_model=policy.motion_model,
        )
    return None


def _eta_seconds(trip: Trip, s_m: float, elapsed: float) -> float | None:
    """Seconds until the next STOP arrival, using absolute elapsed (service-date)."""
    for waypoint in trip.waypoints:
        if waypoint.s_m <= s_m:
            continue
        if waypoint.stop_type != "stop":
            continue
        arrive = waypoint.arrive_abs
        if arrive is None:
            continue
        if arrive <= elapsed:
            continue
        return float(arrive - elapsed)
    return None


def _make(
    trip: Trip,
    s_m: float,
    status: str,
    speed_mps: float,
    a: Waypoint,
    b: Waypoint,
    leg_index: int = 0,
    service_date: str = "",
    elapsed_s: float = 0.0,
    motion_model: str = MOTION_MODEL_V1,
    track_speed_limit_kmh: float | None = None,
    taspat_conflict: bool = False,
) -> TrainPosition:
    lat, lon = _point_on_trip(trip, s_m)
    next_code, next_time = _next_stop(trip, s_m)
    progress = 0.0
    total = float(getattr(trip, "total_length_m", 0) or 0)
    if total > 0:
        progress = max(0.0, min(1.0, s_m / total))
    eta = _eta_seconds(trip, s_m, elapsed_s) if elapsed_s else None
    return TrainPosition(
        trip_id=trip.trip_id,
        train_no=trip.train_no,
        name=trip.name,
        lat=lat,
        lon=lon,
        bearing=_bearing_at(trip, s_m),
        status=status,
        s_m=s_m,
        from_code=a.station_code,
        to_code=b.station_code,
        next_stop_code=next_code,
        next_stop_time=next_time,
        speed_kmh=speed_mps * 3.6,
        estimated=True,
        coarse=trip.has_untimed_markers,
        has_bypassed_waypoints=trip.has_bypassed_waypoints,
        has_straight_line_segment=trip.has_straight_line_segment,
        service_class=trip.service_class,
        calendar_source=trip.calendar_source,
        service_date=service_date,
        elapsed_s=float(elapsed_s),
        current_leg_index=int(leg_index),
        eta_s=eta,
        progress=float(progress),
        motion_model=motion_model,
        track_speed_limit_kmh=track_speed_limit_kmh,
        taspat_conflict=taspat_conflict,
    )


def trajectory(
    snapshot: Snapshot,
    trip_id: str,
    service_date: date,
    policy: Policy | None = None,
    step_s: int = 60,
) -> list[dict]:
    """Sample one trip through a service date at ``step_s`` seconds."""
    policy = policy or Policy()
    trip = next((t for t in snapshot.trips if t.trip_id == trip_id), None)
    if trip is None:
        return []

    midnight = datetime(service_date.year, service_date.month, service_date.day, tzinfo=WIB)
    legs = _legs(trip, policy)
    if not legs:
        return []

    frames = []
    elapsed = trip.first_abs
    while elapsed <= trip.last_abs:
        position = _position_for(
            trip, legs, float(elapsed), policy, service_date.isoformat(), float(elapsed)
        )
        if position is not None:
            frames.append(
                {
                    "t_s": elapsed,
                    "time": (midnight + timedelta(seconds=elapsed)).isoformat(),
                    **position.as_dict(),
                }
            )
        elapsed += step_s
    return frames
