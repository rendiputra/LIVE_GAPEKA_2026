"""Unit & property tests for ``trapezoid_taspat_v2`` (ADR 014, Session 2)."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from engine.model import (
    MOTION_MODEL_V1,
    MOTION_MODEL_V2,
    STATUS_RUNNING,
    Policy,
    SegmentGeom,
    Snapshot,
    Trip,
    Waypoint,
)
from engine.position import _legs, positions_at
from engine.profile import (
    SpeedZone,
    TaspatLeg,
    build_taspat_leg,
    cap_at_s,
    distance_at,
    speed_at,
)
from engine.snapshot import _oriented_speed_profile, _parse_gapeka_speed
from pipeline.rail_graph import haversine_m
from pipeline.taspat import reverse_speed_profile

WIB = timezone(timedelta(hours=7))


def _segment(
    from_code: str,
    to_code: str,
    length_m: float,
    speed_profile: tuple[tuple[float, float | None], ...] | None,
    start_lat: float = -7.0,
) -> SegmentGeom:
    metres_per_deg = haversine_m((-7.0, 110.0), (-6.999, 110.0)) * 1000.0
    degrees = length_m / metres_per_deg
    points = 11
    coords = tuple((start_lat - degrees * i / (points - 1), 110.0) for i in range(points))
    cum = [0.0]
    for a, b in zip(coords, coords[1:], strict=False):
        cum.append(cum[-1] + haversine_m(a, b))
    return SegmentGeom(
        from_code=from_code,
        to_code=to_code,
        length_m=length_m,
        quality="osm_routed",
        coordinates=coords,
        cumulative_m=tuple(cum),
        speed_profile=speed_profile,
    )


def _trip_from_segment(
    seg: SegmentGeom,
    depart_sod: int,
    arrive_sod: int,
    gapeka_kmh: float | None = 100.0,
    stop_types: tuple[str, str] = ("stop", "stop"),
    depart_day_offset: int = 0,
    arrive_day_offset: int = 0,
) -> Trip:
    wps = (
        Waypoint(
            seq=1,
            station_code=seg.from_code,
            stop_type=stop_types[0],
            arrive_sod=depart_sod,
            depart_sod=depart_sod,
            day_offset=depart_day_offset,
            arrive_day_offset=depart_day_offset,
            depart_day_offset=depart_day_offset,
            s_m=0.0,
            timed=True,
            max_speed_kmh=gapeka_kmh,
            speed_raw="" if gapeka_kmh is None else str(int(gapeka_kmh)),
        ),
        Waypoint(
            seq=2,
            station_code=seg.to_code,
            stop_type=stop_types[1],
            arrive_sod=arrive_sod,
            depart_sod=arrive_sod,
            day_offset=arrive_day_offset,
            arrive_day_offset=arrive_day_offset,
            depart_day_offset=arrive_day_offset,
            s_m=seg.length_m,
            timed=True,
            max_speed_kmh=None,
            speed_raw="0",
        ),
    )
    return Trip(
        trip_id="t-taspat",
        train_no="999",
        name="Test Taspat",
        book=1,
        service_class="reguler",
        calendar_source="assumed",
        geometry_status="complete",
        has_untimed_markers=False,
        has_bypassed_waypoints=False,
        has_straight_line_segment=False,
        waypoints=wps,
        segments=(seg,),
        first_abs=depart_sod + 86400 * depart_day_offset,
        last_abs=arrive_sod + 86400 * arrive_day_offset,
        total_length_m=seg.length_m,
    )


def _snap(trip: Trip) -> Snapshot:
    return Snapshot(
        version_id=1,
        version_name="test",
        effective_from="2026-12-01",
        effective_to=None,
        content_hash="test",
        trips=(trip,),
        max_day_offset=max(w.day_offset for w in trip.waypoints),
    )


def _at(service_date: date, seconds: float) -> datetime:
    midnight = datetime(service_date.year, service_date.month, service_date.day, tzinfo=WIB)
    return midnight + timedelta(seconds=seconds)


# --- Gapeka speed parsing (0 vs - vs NULL) ----------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("90", 90.0),
        ("120", 120.0),
        (" 75 ", 75.0),
        ("0", None),
        ("-", None),
        ("", None),
        (None, None),
        ("-20", None),
        ("abc", None),
    ],
)
def test_parse_gapeka_speed_preserves_unconstrained_without_guessing(raw, expected):
    assert _parse_gapeka_speed(raw) == expected


# --- Feasible taspat zone: smooth braking & re-acceleration -----------------


def test_feasible_slow_zone_obeys_cap_and_brakes_before_entry():
    """10 km leg with a 40 km/h middle zone (4–6 km) flanked by 100 km/h zones."""
    zones = [
        SpeedZone(4000.0, osm_kmh=100.0, gapeka_kmh=100.0),
        SpeedZone(2000.0, osm_kmh=40.0, gapeka_kmh=100.0),
        SpeedZone(4000.0, osm_kmh=100.0, gapeka_kmh=100.0),
    ]
    leg = build_taspat_leg(
        t_i=0.0,
        t_j=600.0,
        s_i=0.0,
        s_j=10000.0,
        ease_start=True,
        ease_end=True,
        zones=zones,
        accel_mps2=0.5,
        decel_mps2=0.6,
    )
    assert leg is not None
    assert leg.taspat_conflict is False
    assert leg.resolution == "feasible"
    assert distance_at(leg, 0.0) == 0.0
    assert distance_at(leg, 600.0) == 10000.0

    # Sample every second: monotonic, speed <= cap everywhere, and smooth transitions.
    prev_s = -1.0
    speeds_fast_1: list[float] = []
    speeds_slow: list[float] = []
    speeds_fast_2: list[float] = []
    for t in range(0, 601):
        s = distance_at(leg, float(t))
        v_kmh = speed_at(leg, float(t)) * 3.6
        assert s >= prev_s - 1e-9
        prev_s = s
        cap = cap_at_s(leg, s)
        assert cap is not None
        assert v_kmh <= cap + 1e-4, f"t={t}, s={s:.1f}: v={v_kmh:.2f} > cap={cap}"
        if 1500.0 <= s <= 3000.0:
            speeds_fast_1.append(v_kmh)
        elif 4000.0 <= s <= 6000.0:
            speeds_slow.append(v_kmh)
        elif 7500.0 <= s <= 8500.0:
            speeds_fast_2.append(v_kmh)

    # Train cruises faster in both 100 km/h zones than inside the 40 km/h zone.
    assert max(speeds_fast_1) > 60.0
    assert max(speeds_slow) <= 40.0 + 1e-4
    assert max(speeds_fast_2) > 60.0

    # Verify braking starts BEFORE entering s=4000 m and re-accel happens AFTER s=6000 m.
    decel_before_entry = [p for p in leg.pieces if p.accel < 0 and p.s_end <= 4000.0 + 1e-3]
    accel_after_exit = [p for p in leg.pieces if p.accel > 0 and p.s_start >= 6000.0 - 1e-3]
    assert decel_before_entry, "expected braking piece before entering 40 km/h zone"
    assert accel_after_exit, "expected re-acceleration piece after exiting 40 km/h zone"


def test_pass_waypoints_maintain_continuous_nonzero_speed():
    """pass -> pass leg has no ease to 0 at either end."""
    zones = [
        SpeedZone(2000.0, osm_kmh=100.0, gapeka_kmh=100.0),
        SpeedZone(1000.0, osm_kmh=50.0, gapeka_kmh=100.0),
        SpeedZone(2000.0, osm_kmh=100.0, gapeka_kmh=100.0),
    ]
    leg = build_taspat_leg(
        t_i=0.0,
        t_j=300.0,
        s_i=0.0,
        s_j=5000.0,
        ease_start=False,
        ease_end=False,
        zones=zones,
    )
    assert leg is not None
    assert leg.taspat_conflict is False
    # Right after depart and right before arrive, speed is non-zero cruise speed.
    assert speed_at(leg, 0.5) * 3.6 > 50.0
    assert speed_at(leg, 299.5) * 3.6 > 50.0
    assert distance_at(leg, 300.0) == 5000.0


# --- Conflict cases: floor relaxation & trapezoid_v1 fallback ---------------


def test_conflict_floor_relaxation_resolves_osm_slow_zone():
    """Simulate CKP -> CBR: 4 km at 30 km/h OSM vs 90 km/h Gapeka in 540 s."""
    zones = [
        SpeedZone(1000.0, osm_kmh=100.0, gapeka_kmh=90.0),
        SpeedZone(4000.0, osm_kmh=30.0, gapeka_kmh=90.0),
        SpeedZone(2600.0, osm_kmh=80.0, gapeka_kmh=90.0),
    ]
    leg = build_taspat_leg(
        t_i=0.0,
        t_j=540.0,
        s_i=0.0,
        s_j=7600.0,
        ease_start=True,
        ease_end=True,
        zones=zones,
    )
    assert leg is not None
    assert leg.taspat_conflict is True
    assert leg.resolution == "floor_relaxation"
    assert leg.t_min_s > 540.0
    assert leg.relaxed_floor_kmh is not None
    assert 30.0 < leg.relaxed_floor_kmh < 90.0
    assert distance_at(leg, 0.0) == 0.0
    assert distance_at(leg, 540.0) == 7600.0
    # Raw cap inside the 30 km/h zone is still reported honestly as 30.0 (not the relaxed floor).
    assert cap_at_s(leg, 3000.0) == 30.0


def test_conflict_extreme_v13_falls_back_to_trapezoid_v1():
    """Even ignoring OSM, Gapeka 50 km/h cannot cover 10 km in 300 s (120 km/h avg)."""
    zones = [SpeedZone(10000.0, osm_kmh=80.0, gapeka_kmh=50.0)]
    leg = build_taspat_leg(
        t_i=0.0,
        t_j=300.0,
        s_i=0.0,
        s_j=10000.0,
        ease_start=True,
        ease_end=True,
        zones=zones,
    )
    assert leg is not None
    assert leg.taspat_conflict is True
    assert leg.resolution == "fallback_trapezoid_v1"
    assert leg.fallback_leg is not None
    assert distance_at(leg, 0.0) == 0.0
    assert distance_at(leg, 300.0) == 10000.0
    assert cap_at_s(leg, 5000.0) == 50.0


# --- Position integration: midnight, reversed segment, null speeds, v1/v2 ---


def test_midnight_crossing_with_taspat_v2():
    seg = _segment("A", "B", 8000.0, ((4000.0, 100.0), (8000.0, 60.0)))
    trip = _trip_from_segment(
        seg,
        depart_sod=23 * 3600 + 50 * 60,
        arrive_sod=10 * 60,
        gapeka_kmh=90.0,
        depart_day_offset=0,
        arrive_day_offset=1,
    )
    snap = _snap(trip)
    pos = positions_at(snap, _at(date(2026, 12, 2), 5 * 60))
    assert len(pos) == 1
    p = pos[0]
    assert p.status == STATUS_RUNNING
    assert p.motion_model == MOTION_MODEL_V2
    assert p.estimated is True
    assert p.taspat_conflict is False
    assert p.track_speed_limit_kmh in (90.0, 60.0)


def test_reversed_segment_mirrors_speed_profile_symmetrically():
    canonical = [[2000.0, 40], [8000.0, 100]]
    db_meta = {
        "from_code": "A",
        "to_code": "B",
        "speed_profile": canonical,
        "speed_profile_rev": None,
    }
    fwd_prof = _oriented_speed_profile(db_meta, "A", 8000.0)
    rev_prof = _oriented_speed_profile(db_meta, "B", 8000.0)
    assert fwd_prof == ((2000.0, 40.0), (8000.0, 100.0))
    assert rev_prof == ((6000.0, 100.0), (8000.0, 40.0))
    assert reverse_speed_profile(canonical, 8000.0) == [[6000.0, 100], [8000.0, 40]]

    # Symmetric kinematics (a == d) on mirrored profiles: s_fwd(t) + s_rev(D - t) == L.
    seg_fwd = _segment("A", "B", 8000.0, fwd_prof)
    seg_rev = _segment("B", "A", 8000.0, rev_prof)
    pol = Policy(motion_model=MOTION_MODEL_V2, accel_mps2=0.5, decel_mps2=0.5)
    t_fwd = _trip_from_segment(seg_fwd, 0, 600, gapeka_kmh=100.0)
    t_rev = _trip_from_segment(seg_rev, 0, 600, gapeka_kmh=100.0)
    leg_fwd = _legs(t_fwd, pol)[0][0]
    leg_rev = _legs(t_rev, pol)[0][0]
    for t in (0, 60, 180, 300, 420, 540, 600):
        assert distance_at(leg_fwd, float(t)) + distance_at(
            leg_rev, float(600 - t)
        ) == pytest.approx(8000.0, abs=0.5)


def test_null_osm_and_null_gapeka_speeds_run_without_guessing():
    seg = _segment("A", "B", 6000.0, ((6000.0, None),))
    trip = _trip_from_segment(seg, 0, 400, gapeka_kmh=None)
    snap = _snap(trip)
    pos = positions_at(snap, _at(date(2026, 12, 1), 200))
    assert len(pos) == 1
    assert pos[0].status == STATUS_RUNNING
    assert pos[0].track_speed_limit_kmh is None
    assert pos[0].taspat_conflict is False


def test_policy_v1_vs_v2_cache_isolation():
    seg = _segment("A", "B", 10000.0, ((5000.0, 100.0), (10000.0, 40.0)))
    trip = _trip_from_segment(seg, 0, 600, gapeka_kmh=100.0)
    snap = _snap(trip)
    p_v1 = positions_at(snap, _at(date(2026, 12, 1), 300), Policy(motion_model=MOTION_MODEL_V1))[0]
    p_v2 = positions_at(snap, _at(date(2026, 12, 1), 300), Policy(motion_model=MOTION_MODEL_V2))[0]
    assert p_v1.motion_model == MOTION_MODEL_V1
    assert p_v1.track_speed_limit_kmh is None
    assert p_v2.motion_model == MOTION_MODEL_V2
    assert p_v2.track_speed_limit_kmh is not None
    # v2 spends more distance in the first 100 km/h half than uniform v1.
    assert p_v2.s_m != pytest.approx(p_v1.s_m, abs=10.0)


# --- Hypothesis property tests ----------------------------------------------


@settings(max_examples=80, deadline=None)
@given(
    zone_specs=st.lists(
        st.tuples(
            st.floats(min_value=200.0, max_value=15000.0),
            st.one_of(st.none(), st.floats(min_value=20.0, max_value=120.0)),
            st.one_of(st.none(), st.floats(min_value=40.0, max_value=120.0)),
        ),
        min_size=1,
        max_size=6,
    ),
    duration_s=st.floats(min_value=60.0, max_value=3600.0),
    ease_start=st.booleans(),
    ease_end=st.booleans(),
)
def test_property_monotonic_exact_endpoints_and_feasible_cap_bound(
    zone_specs, duration_s, ease_start, ease_end
):
    zones = [SpeedZone(length_m=ln, osm_kmh=o, gapeka_kmh=g) for ln, o, g in zone_specs]
    total_len = sum(z.length_m for z in zones)
    leg = build_taspat_leg(
        t_i=100.0,
        t_j=100.0 + duration_s,
        s_i=500.0,
        s_j=500.0 + total_len,
        ease_start=ease_start,
        ease_end=ease_end,
        zones=zones,
    )
    assert isinstance(leg, TaspatLeg)
    assert distance_at(leg, 100.0) == pytest.approx(500.0, abs=1e-6)
    assert distance_at(leg, 100.0 + duration_s) == pytest.approx(500.0 + total_len, abs=1e-6)

    prev_s = 500.0
    samples = 40
    for i in range(samples + 1):
        t = 100.0 + duration_s * i / samples
        s = distance_at(leg, t)
        v_mps = speed_at(leg, t)
        assert 500.0 - 1e-6 <= s <= 500.0 + total_len + 1e-6
        assert s >= prev_s - 1e-6
        assert v_mps >= -1e-9
        if not leg.taspat_conflict and 0 < i < samples:
            cap_kmh = cap_at_s(leg, s)
            if cap_kmh is not None:
                assert v_mps * 3.6 <= cap_kmh + 1e-3
        prev_s = s
