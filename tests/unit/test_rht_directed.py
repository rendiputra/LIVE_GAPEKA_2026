"""Unit tests for ADR 016: directed Right-Hand Running (RHT) rail segments.

Covers:
1. Explicit OSM directional tags (``oneway`` / ``railway:preferred_direction``)
   precedence and pure geometric RHT side classification (``right``, ``left``,
   ``middle``, ``single``) + propagation across ``snap()`` edge splits.
2. Turn-penalized edge-state Dijkstra (``switchback_penalty_m``) avoiding
   hairpin switchbacks while preserving exact physical ``length_m``.
3. ``segment_reviews`` directed ``both`` vs ``exact`` lookup semantics.
4. ``engine.snapshot`` directed segment & ``db_speed_profiles`` loading so
   opposing double-track geometries and speed profiles never overwrite each other.
5. ``pipeline.export_web`` single-track deduplication (``reversed=1``) vs
   double-track distinct directed export (``reversed=0`` on both).
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from engine.snapshot import load as load_snapshot
from pipeline import segment_reviews as sr
from pipeline.build_geometry import routing_costs, shortest_path
from pipeline.rail_graph import RailGraph, extract_way_direction, haversine_m

LAT, LON = -6.45, 107.45


def pt(dlat_m: float, dlon_m: float) -> tuple[float, float]:
    """Offset from (LAT, LON) in approximate metres (North, East)."""
    return (LAT + dlat_m / 111_195.0, LON + dlon_m / 110_490.0)


# --- 1. Explicit OSM direction tags & geometric RHT classification -----------


def test_extract_way_direction_precedence():
    assert extract_way_direction({"oneway": "yes", "preferred_direction": "both"}) == (
        "preferred",
        "against",
    )
    assert extract_way_direction({"oneway": "-1"}) == ("against", "preferred")
    assert extract_way_direction({"preferred_direction": "forward"}) == ("preferred", "against")
    assert extract_way_direction({"preferred_direction": "backward"}) == ("against", "preferred")
    assert extract_way_direction({"preferred_direction": "both"}) == ("both", "both")
    assert extract_way_direction({"oneway": "no"}) == ("both", "both")
    assert extract_way_direction({}) == (None, None)


def test_geometric_rht_classifies_double_middle_and_single_tracks():
    """North-South parallel tracks spaced 5 m apart, plus an isolated single track."""
    coords = {
        # West track (x = 0 m): going South (2 -> 1), parallel track is on LEFT (East) => RIGHT
        # going North (1 -> 2), parallel track is on RIGHT (East) => LEFT
        1: pt(0, 0),
        2: pt(200, 0),
        # Center track (x = 5 m): parallel tracks on BOTH left and right => MIDDLE
        3: pt(0, 5),
        4: pt(200, 5),
        # East track (x = 10 m): going North (5 -> 6), parallel track is on LEFT (West) => RIGHT
        5: pt(0, 10),
        6: pt(200, 10),
        # Isolated single track (x = 200 m): no parallel track within 20 m => SINGLE
        7: pt(0, 200),
        8: pt(200, 200),
    }
    ways = [
        {"id": 10, "nodes": [1, 2], "service": None},
        {"id": 20, "nodes": [3, 4], "service": None},
        {"id": 30, "nodes": [5, 6], "service": None},
        {"id": 40, "nodes": [7, 8], "service": None},
    ]
    graph = RailGraph.from_ways(ways, coords)
    sides = graph.classify_rht_sides(min_lat_m=2.5, max_lat_m=20.0, max_bearing_deg=20.0)

    # West outer track: Southbound (2->1) is right-hand; Northbound (1->2) is left (oncoming)
    assert sides[(2, 1)] == "right"
    assert sides[(1, 2)] == "left"
    # Center track is middle in both directions
    assert sides[(3, 4)] == "middle"
    assert sides[(4, 3)] == "middle"
    # East outer track: Northbound (5->6) is right-hand; Southbound (6->5) is left (oncoming)
    assert sides[(5, 6)] == "right"
    assert sides[(6, 5)] == "left"
    # Isolated track is single in both directions
    assert sides[(7, 8)] == "single"
    assert sides[(8, 7)] == "single"


def test_snap_split_propagates_rht_side_and_explicit_direction():
    """Snapping a station onto a double-track edge preserves directional metadata."""
    coords = {
        1: pt(0, 0),
        2: pt(400, 0),
        3: pt(0, 5),
        4: pt(400, 5),
    }
    ways = [
        {"id": 10, "nodes": [1, 2], "service": None, "preferred_direction": "backward"},
        {"id": 20, "nodes": [3, 4], "service": None, "preferred_direction": "forward"},
    ]
    graph = RailGraph.from_ways(ways, coords)
    graph.classify_rht_sides()
    snap = graph.snap("STA", pt(200, 5.1), 300, 1000)
    assert snap.node_id is not None
    nid = snap.node_id

    assert graph.rht_side_of_edge[(3, nid)] == "right"
    assert graph.rht_side_of_edge[(nid, 4)] == "right"
    assert graph.rht_side_of_edge[(4, nid)] == "left"
    assert graph.rht_side_of_edge[(nid, 3)] == "left"
    assert graph.preferred_dir_of_edge[(3, nid)] == "preferred"
    assert graph.preferred_dir_of_edge[(nid, 4)] == "preferred"
    assert graph.preferred_dir_of_edge[(4, nid)] == "against"
    assert graph.preferred_dir_of_edge[(nid, 3)] == "against"


def test_explicit_osm_direction_overrides_geometric_rht():
    """If an OSM way explicitly sets oneway/preferred_direction, it takes precedence."""
    coords = {
        # Both tracks joined at ends (node 0 -> split -> node 9)
        0: pt(-100, 2.5),
        1: pt(0, 0),
        2: pt(1000, 0),
        3: pt(0, 5),
        4: pt(1000, 5),
        9: pt(1100, 2.5),
    }
    # Deliberately tag the WEST track (geometrically 'left' heading North) as explicit oneway=yes
    # and the EAST track (geometrically 'right' heading North) as preferred_direction=backward.
    ways = [
        {"id": 1, "nodes": [0, 1], "service": "crossover"},
        {"id": 2, "nodes": [0, 3], "service": "crossover"},
        {"id": 10, "nodes": [1, 2], "service": None, "oneway": "yes"},
        {"id": 20, "nodes": [3, 4], "service": None, "preferred_direction": "backward"},
        {"id": 3, "nodes": [2, 9], "service": "crossover"},
        {"id": 4, "nodes": [4, 9], "service": "crossover"},
    ]
    graph = RailGraph.from_ways(ways, coords)
    graph.classify_rht_sides()
    costs = routing_costs({"cost_mainline": 1.0, "cost_mainline_left": 1.15})

    _len_n, path_north = shortest_path(graph, 0, 9, costs=costs)
    _len_s, path_south = shortest_path(graph, 9, 0, costs=costs)
    assert path_north == [0, 1, 2, 9]
    assert path_south == [9, 4, 3, 0]


# --- 2. Turn-penalized edge-state Dijkstra -----------------------------------


def test_edge_state_dijkstra_avoids_hairpin_switchback_and_keeps_true_length():
    """Moderate switchback penalty blocks a rear-crossover U-turn while keeping exact length_m."""
    # Station A sits at node 2 on the West (left/oncoming heading North) track.
    # A trailing rear crossover runs diagonally from node 1 (-40, 0) to node 5 (-20, 5),
    # creating a ~166 deg hairpin switchback (2 -> 1 -> 5 -> 6), whereas continuing
    # straight North along the West track (2 -> 3 -> 4) has zero switchbacks.
    coords = {
        1: pt(-40, 0),
        2: pt(0, 0),  # start station A (on West track)
        3: pt(1000, 0),
        4: pt(1050, 2.5),  # goal station B
        5: pt(-20, 5),
        6: pt(1000, 5),
    }
    ways = [
        {"id": 10, "nodes": [1, 2, 3], "service": None},  # West track (left heading North)
        {"id": 20, "nodes": [5, 6], "service": None},  # East track (right heading North)
        {"id": 30, "nodes": [1, 5], "service": "crossover"},
        {"id": 40, "nodes": [3, 4], "service": "crossover"},
        {"id": 50, "nodes": [6, 4], "service": "crossover"},
    ]
    graph = RailGraph.from_ways(ways, coords)
    graph.classify_rht_sides()
    costs = routing_costs(
        {"cost_mainline": 1.0, "cost_mainline_left": 1.15, "cost_crossover": 1.15}
    )

    # Plain node-Dijkstra (sb=0) backs up 40 m to node 1, reverses 180 deg onto East track!
    len_plain, path_plain = shortest_path(graph, 2, 4, costs=costs, switchback_penalty_m=0.0)
    assert 5 in path_plain and 6 in path_plain

    # Turn-penalized edge-state Dijkstra (sb=300 m) rejects the hairpin reversal and goes straight.
    len_guard, path_guard = shortest_path(
        graph, 2, 4, costs=costs, switchback_penalty_m=300.0, switchback_angle_deg=120.0
    )
    assert path_guard == [2, 3, 4]
    expected_physical = haversine_m(coords[2], coords[3]) + haversine_m(coords[3], coords[4])
    assert len_guard == pytest.approx(expected_physical, rel=1e-9)
    assert len_guard < len_plain


def test_edge_state_dijkstra_still_connects_when_switchback_is_only_path():
    """A finite switchback penalty never disconnects a dead-end terminus reversal."""
    coords = {
        1: pt(0, 0),
        2: pt(100, 0),  # dead-end switchback node
        3: pt(0, 5),
    }
    ways = [
        {"id": 10, "nodes": [1, 2], "service": None},
        {"id": 20, "nodes": [2, 3], "service": "siding"},
    ]
    graph = RailGraph.from_ways(ways, coords)
    length, path = shortest_path(
        graph, 1, 3, costs=routing_costs({}), switchback_penalty_m=300.0, switchback_angle_deg=120.0
    )
    assert path == [1, 2, 3]
    expected = haversine_m(coords[1], coords[2]) + haversine_m(coords[2], coords[3])
    assert length == pytest.approx(expected, rel=1e-9)


# --- 3. Directed segment_reviews.yaml semantics ------------------------------


def test_segment_reviews_direction_both_vs_exact(tmp_path):
    path = tmp_path / "segment_reviews.yaml"
    path.write_text(
        """
reviews:
  - from: "CA"
    to: "PWK"
    decision: "accept_route"
    reason: "symmetric loop"
    decided_by: "human"
    date: "2026-12-26"
  - from: "CKI"
    to: "GDD"
    direction: "exact"
    decision: "needs_bridge"
    reason: "one-sided detour only"
    decided_by: "human"
    date: "2026-12-26"
""",
        encoding="utf-8",
    )
    reviews = sr.load(path)
    assert len(reviews) == 2
    idx = sr.index(reviews)
    # Default direction="both" matches both directions
    assert ("CA", "PWK") in idx and ("PWK", "CA") in idx
    assert idx[("CA", "PWK")].decision == sr.ACCEPT_ROUTE
    # direction="exact" matches ONLY (CKI, GDD)
    assert ("CKI", "GDD") in idx
    assert ("GDD", "CKI") not in idx
    assert idx[("CKI", "GDD")].decision == sr.NEEDS_BRIDGE


# --- 4. engine/snapshot.py directed profile non-clobbering -------------------


def test_snapshot_loads_directed_segments_without_clobbering_opposing_speed_profiles(tmp_path):
    """Opposing directed rows (A->B at 30 km/h, B->A at 100 km/h) must stay distinct."""
    db_path = tmp_path / "test.db"
    seg_path = tmp_path / "segments.json"

    schema_sql = Path("db/schema.sql").read_text(encoding="utf-8")
    conn = sqlite3.connect(db_path)
    conn.executescript(schema_sql)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS trip_waypoint_estimates"
        " (trip_id TEXT, seq INTEGER, station_code TEXT, method TEXT)"
    )
    conn.execute(
        "INSERT INTO gapeka_versions (id, name, effective_from, effective_to, pdf_sha256, status)"
        " VALUES (1, 'Gapeka Test', '2026-12-01', NULL, 'abc', 'validated')"
    )
    conn.executemany(
        "INSERT INTO stations (code, name, official_name, lat, lon, coord_status,"
        " coord_source, coord_source_id, coord_match, coord_confidence, coord_retrieved)"
        " VALUES (?, ?, ?, ?, ?, 'accepted', 'osm', 'n1', 'code', 'high', '2026-11-19')",
        [
            ("CKP", "Cikampek", "Cikampek", -6.406, 107.458),
            ("CBR", "Cibungur", "Cibungur", -6.469, 107.479),
        ],
    )
    conn.executemany(
        "INSERT INTO trains (train_no, name, class, relation) VALUES (?, ?, ?, ?)",
        [
            ("138", "Parahyangan", "EKSEKUTIF", "GMR-BD"),
            ("137", "Parahyangan", "EKSEKUTIF", "BD-GMR"),
        ],
    )
    conn.executemany(
        "INSERT INTO trips (trip_id, train_no, version_id, book, service_class,"
        " service_class_source, completeness, source_pages)"
        " VALUES (?, ?, 1, 1, 'reguler', 'summary_table', 'complete', '[1]')",
        [("b1-138-v1-01", "138"), ("b1-137-v1-01", "137")],
    )
    conn.executemany(
        "INSERT INTO stop_times (trip_id, seq, station_code, arrive, depart, day_offset,"
        " arrive_day_offset, depart_day_offset, stop_type, time_source, speed_raw, source_page)"
        " VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'stop', 'printed', ?, 1)",
        [
            ("b1-138-v1-01", 1, "CKP", None, "08:44:00", "100"),
            ("b1-138-v1-01", 2, "CBR", "08:52:00", None, "-"),
            ("b1-137-v1-01", 1, "CBR", None, "13:55:00", "100"),
            ("b1-137-v1-01", 2, "CKP", "14:03:00", None, "-"),
        ],
    )
    conn.executemany(
        "INSERT INTO trip_geometry_status (trip_id, status, has_bypassed_waypoints, osm_routed)"
        " VALUES (?, 'complete', 0, 1)",
        [("b1-138-v1-01",), ("b1-137-v1-01",)],
    )
    # Distinct opposing tracks & speed profiles!
    geom_ckp_cbr = {"type": "LineString", "coordinates": [[107.458, -6.406], [107.479, -6.469]]}
    geom_cbr_ckp = {"type": "LineString", "coordinates": [[107.4791, -6.469], [107.4581, -6.406]]}
    conn.executemany(
        "INSERT INTO segments (from_station, to_station, geometry, length_m, straight_m,"
        " detour_ratio, geometry_quality, source_way_ids,"
        " speed_profile_json, speed_profile_rev_json)"
        " VALUES (?, ?, ?, ?, ?, 1.0, 'osm_routed', '[]', ?, NULL)",
        [
            ("CKP", "CBR", json.dumps(geom_ckp_cbr), 7677.1, 7228.2, json.dumps([[7677.1, 30]])),
            ("CBR", "CKP", json.dumps(geom_cbr_ckp), 7677.8, 7228.2, json.dumps([[7677.8, 100]])),
        ],
    )
    conn.commit()
    conn.close()

    seg_path.write_text(
        json.dumps(
            {
                "content_hash": "deadbeef",
                "segments": [
                    {
                        "from_code": "CKP",
                        "to_code": "CBR",
                        "quality": "osm_routed",
                        "length_m": 7677.1,
                        "speed_profile": [[7677.1, 30]],
                        "speed_profile_rev": None,
                        "geometry": geom_ckp_cbr,
                    },
                    {
                        "from_code": "CBR",
                        "to_code": "CKP",
                        "quality": "osm_routed",
                        "length_m": 7677.8,
                        "speed_profile": [[7677.8, 100]],
                        "speed_profile_rev": None,
                        "geometry": geom_cbr_ckp,
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    snap = load_snapshot(db_path=db_path, segments_path=seg_path)
    by_id = {t.trip_id: t for t in snap.trips}
    seg_se = by_id["b1-138-v1-01"].segments[0]
    seg_nw = by_id["b1-137-v1-01"].segments[0]

    assert seg_se.from_code == "CKP" and seg_se.to_code == "CBR"
    assert seg_se.length_m == pytest.approx(7677.1)
    assert seg_se.speed_profile == ((7677.1, 30.0),)
    assert seg_se.coordinates[0][1] == pytest.approx(107.458)

    assert seg_nw.from_code == "CBR" and seg_nw.to_code == "CKP"
    assert seg_nw.length_m == pytest.approx(7677.8)
    assert seg_nw.speed_profile == ((7677.8, 100.0),)
    assert seg_nw.coordinates[0][1] == pytest.approx(107.4791)


# --- 5. export_web.py single-track deduplication vs double-track split -------


def test_export_web_deduplicates_single_track_and_splits_double_track(tmp_path, monkeypatch):
    """Single-track pairs export once with reversed=1; double-track pairs export twice."""
    from pipeline import export_web

    db_path = tmp_path / "test.db"
    parsed_dir = tmp_path / "parsed"
    parsed_dir.mkdir()
    seg_path = parsed_dir / "segments.json"

    schema_sql = Path("db/schema.sql").read_text(encoding="utf-8")
    conn = sqlite3.connect(db_path)
    conn.executescript(schema_sql)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS trip_waypoint_estimates"
        " (trip_id TEXT, seq INTEGER, station_code TEXT, method TEXT)"
    )
    conn.execute(
        "INSERT INTO gapeka_versions (id, name, effective_from, effective_to, pdf_sha256, status)"
        " VALUES (1, 'Gapeka Test', '2026-12-01', NULL, 'abc', 'validated')"
    )
    conn.executemany(
        "INSERT INTO stations (code, name, official_name, lat, lon, coord_status,"
        " coord_source, coord_source_id, coord_match, coord_confidence, coord_retrieved)"
        " VALUES (?, ?, ?, ?, ?, 'accepted', 'osm', 'n1', 'code', 'high', '2026-11-19')",
        [
            ("A", "St A", "St A", -6.40, 107.45),
            ("B", "St B", "St B", -6.45, 107.46),
            ("C", "St C", "St C", -6.50, 107.47),
        ],
    )
    conn.executemany(
        "INSERT INTO trains (train_no, name, class, relation) VALUES (?, ?, 'EKSEKUTIF', 'A-C')",
        [("1", "Forward"), ("2", "Backward")],
    )
    conn.executemany(
        "INSERT INTO trips (trip_id, train_no, version_id, book, service_class,"
        " service_class_source, completeness, source_pages)"
        " VALUES (?, ?, 1, 1, 'reguler', 'summary_table', 'complete', '[1]')",
        [("b1-1-v1-01", "1"), ("b1-2-v1-01", "2")],
    )
    conn.executemany(
        "INSERT INTO stop_times (trip_id, seq, station_code, arrive, depart, day_offset,"
        " arrive_day_offset, depart_day_offset, stop_type, time_source, speed_raw, source_page)"
        " VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'stop', 'printed', ?, 1)",
        [
            ("b1-1-v1-01", 1, "A", None, "08:00:00", "80"),
            ("b1-1-v1-01", 2, "B", "08:10:00", "08:11:00", "80"),
            ("b1-1-v1-01", 3, "C", "08:20:00", None, "-"),
            ("b1-2-v1-01", 1, "C", None, "09:00:00", "80"),
            ("b1-2-v1-01", 2, "B", "09:10:00", "09:11:00", "80"),
            ("b1-2-v1-01", 3, "A", "09:20:00", None, "-"),
        ],
    )
    conn.executemany(
        "INSERT INTO trip_geometry_status (trip_id, status, has_bypassed_waypoints, osm_routed)"
        " VALUES (?, 'complete', 0, 2)",
        [("b1-1-v1-01",), ("b1-2-v1-01",)],
    )

    # A <-> B is IDENTICAL single-track (exact reverse coordinates, symmetric speed).
    # B <-> C is DISTINCT double-track (parallel coordinates offset by ~10 m, different speeds).
    ab_coords = [[107.45, -6.40], [107.46, -6.45]]
    ba_coords = list(reversed(ab_coords))
    bc_coords = [[107.46, -6.45], [107.47, -6.50]]
    cb_coords = [[107.4701, -6.50], [107.4601, -6.45]]

    seg_rows = [
        ("A", "B", ab_coords, 5600.0, [[5600.0, 80]]),
        ("B", "A", ba_coords, 5600.0, [[5600.0, 80]]),
        ("B", "C", bc_coords, 5610.0, [[5610.0, 30]]),
        ("C", "B", cb_coords, 5615.0, [[5615.0, 100]]),
    ]
    for fc, tc, coords, l_m, sp in seg_rows:
        conn.execute(
            "INSERT INTO segments (from_station, to_station, geometry, length_m, straight_m,"
            " detour_ratio, geometry_quality, source_way_ids,"
            " speed_profile_json, speed_profile_rev_json)"
            " VALUES (?, ?, ?, ?, ?, 1.0, 'osm_routed', '[]', ?, NULL)",
            (
                fc,
                tc,
                json.dumps({"type": "LineString", "coordinates": coords}),
                l_m,
                l_m,
                json.dumps(sp),
            ),
        )
    conn.commit()
    conn.close()

    seg_path.write_text(
        json.dumps(
            {
                "content_hash": "cafebabe",
                "segments": [
                    {
                        "from_code": fc,
                        "to_code": tc,
                        "quality": "osm_routed",
                        "length_m": l_m,
                        "speed_profile": sp,
                        "speed_profile_rev": None,
                        "geometry": {"type": "LineString", "coordinates": coords},
                    }
                    for fc, tc, coords, l_m, sp in seg_rows
                ],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr(export_web, "DB", db_path)
    monkeypatch.setattr(export_web, "REVIEW_DIR", tmp_path / "review")
    monkeypatch.setattr(
        export_web, "load", lambda: load_snapshot(db_path=db_path, segments_path=seg_path)
    )
    orig_path = export_web.Path

    def patched_path(arg):
        if arg == "data/parsed":
            return parsed_dir
        return orig_path(arg)

    monkeypatch.setattr(export_web, "Path", patched_path)

    out_dir = tmp_path / "out"
    summary = export_web.export(out_dir, variant="frontend")
    exported_segs = json.loads((out_dir / "segments.json").read_text(encoding="utf-8"))["segments"]
    exported_trips = {
        t["trip_id"]: t
        for t in json.loads((out_dir / "trips.json").read_text(encoding="utf-8"))["trips"]
    }

    # 1 single-track (A->B) + 2 double-track (B->C, C->B) = 3 exported segments (not 4!)
    assert len(exported_segs) == 3
    assert summary["export_dedup"]["single_track_dedup_pairs"] == 1
    assert summary["export_dedup"]["double_track_directed_pairs"] == 1

    # Forward trip (A->B->C): both hops reversed=0
    t1 = exported_trips["b1-1-v1-01"]
    assert t1["reversed"] == [0, 0]
    # Backward trip (C->B->A): C->B is distinct double-track (reversed=0),
    # B->A reuses A->B (reversed=1).
    t2 = exported_trips["b1-2-v1-01"]
    assert t2["reversed"] == [0, 1]
    assert t2["segment_ids"][1] == t1["segment_ids"][0]
    assert t2["segment_ids"][0] != t1["segment_ids"][1]
