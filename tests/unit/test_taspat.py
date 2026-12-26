"""Unit tests for OSM speed-limit (*taspat*) parsing, merging, and reversal (ADR 014)."""

from __future__ import annotations

import pytest

from pipeline.build_geometry import path_speed_profiles, path_way_ids, shortest_path
from pipeline.rail_graph import RailGraph
from pipeline.taspat import (
    compress_speed_profile,
    extract_way_speeds,
    parse_maxspeed_kmh,
    reverse_speed_profile,
)

LAT, LON = -7.0, 110.0


def pt(dlat: float, dlon: float) -> tuple[float, float]:
    return (LAT + dlat * 0.001, LON + dlon * 0.001)


# --- tag parsing ------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("30", 30),
        ("100", 100),
        (" 80 ", 80),
        ("30 km/h", 30),
        ("30km/h", 30),
        ("30 KM/H", 30),
        ("30 km / h", 30),
        ("60 kph", 60),
        ("90kmh", 90),
        ("75.5", 75.5),
        ("75.5 km/h", 75.5),
        ("40.0", 40),
        (50, 50),
        (50.0, 50),
        (55.5, 55.5),
    ],
)
def test_parse_valid_maxspeed_values(raw, expected):
    value, reason = parse_maxspeed_kmh(raw)
    assert value == expected
    assert reason is None


@pytest.mark.parametrize("raw", [None, "", "   "])
def test_parse_absent_or_empty_returns_none_without_error(raw):
    value, reason = parse_maxspeed_kmh(raw)
    assert value is None
    assert reason is None


@pytest.mark.parametrize(
    ("raw", "expected_reason"),
    [
        ("0", "non_positive"),
        ("-30", "non_positive"),
        (0, "non_positive"),
        (-10.5, "non_positive"),
        ("60 mph", "unsupported_unit"),
        ("40 knots", "unsupported_unit"),
        ("30 @ (wet)", "conditional"),
        ("80 @ (06:00-22:00)", "conditional"),
        ("30;60", "multi_value"),
        ("60|40", "multi_value"),
        ("signals", "non_numeric"),
        ("none", "non_numeric"),
        ("variable", "non_numeric"),
        ("walk", "non_numeric"),
        (True, "non_numeric"),
    ],
)
def test_parse_invalid_or_conditional_never_guesses(raw, expected_reason):
    value, reason = parse_maxspeed_kmh(raw)
    assert value is None
    assert reason == expected_reason


# --- directional extraction & precedence -----------------------------------


def test_extract_way_speeds_symmetric_maxspeed():
    raw, fwd, bwd, unparsed = extract_way_speeds({"railway": "rail", "maxspeed": "100"})
    assert raw == {"maxspeed": "100"}
    assert fwd == 100
    assert bwd == 100
    assert unparsed == []


def test_extract_way_speeds_forward_and_backward():
    raw, fwd, bwd, unparsed = extract_way_speeds(
        {
            "maxspeed:forward": "100 km/h",
            "maxspeed:backward": "60",
        }
    )
    assert raw == {"maxspeed:forward": "100 km/h", "maxspeed:backward": "60"}
    assert fwd == 100
    assert bwd == 60
    assert unparsed == []


def test_extract_way_speeds_forward_only_leaves_backward_null():
    """Never assume backward equals forward when only maxspeed:forward is tagged."""
    _raw, fwd, bwd, unparsed = extract_way_speeds({"maxspeed:forward": "80"})
    assert fwd == 80
    assert bwd is None
    assert unparsed == []


def test_extract_way_speeds_forward_overrides_base_maxspeed():
    _raw, fwd, bwd, unparsed = extract_way_speeds(
        {
            "maxspeed": "100",
            "maxspeed:forward": "60",
        }
    )
    assert fwd == 60
    assert bwd == 100
    assert unparsed == []


def test_extract_way_speeds_railway_maxspeed_precedence():
    _raw, fwd, bwd, unparsed = extract_way_speeds(
        {
            "maxspeed": "100",
            "railway:maxspeed": "80",
            "maxspeed:backward": "50",
        }
    )
    assert fwd == 80
    assert bwd == 50
    assert unparsed == []


def test_extract_way_speeds_unparseable_higher_precedence_stays_null_and_logs():
    """Hard Rule 1: do not fall back to base maxspeed if forward tag is unparseable."""
    _raw, fwd, bwd, unparsed = extract_way_speeds(
        {
            "maxspeed": "100",
            "maxspeed:forward": "30 @ (wet)",
        }
    )
    assert fwd is None
    assert bwd == 100
    assert unparsed == [{"tag": "maxspeed:forward", "raw": "30 @ (wet)", "reason": "conditional"}]


def test_extract_way_speeds_logs_conditional_tag_without_guessing():
    raw, fwd, bwd, unparsed = extract_way_speeds(
        {
            "maxspeed": "90",
            "maxspeed:conditional": "50 @ (wet)",
        }
    )
    assert raw == {"maxspeed": "90", "maxspeed:conditional": "50 @ (wet)"}
    assert fwd == 90
    assert bwd == 90
    assert unparsed == [
        {"tag": "maxspeed:conditional", "raw": "50 @ (wet)", "reason": "conditional_tag"}
    ]


# --- profile compression, merging & reversal --------------------------------


def test_compress_merges_adjacent_identical_limits_including_nulls():
    spans = [
        (100.0, 100),
        (250.0, 100),
        (50.0, None),
        (75.0, None),
        (400.0, 30),
        (125.0, 80),
    ]
    profile = compress_speed_profile(spans, total_length_m=1000.0)
    assert profile == [
        [350.0, 100],
        [475.0, None],
        [875.0, 30],
        [1000.0, 80],
    ]


def test_compress_handles_empty_and_zero_length_spans():
    assert compress_speed_profile([]) == []
    assert compress_speed_profile([(0.0, 100), (-5.0, 80)]) == []


def test_compress_drops_sub_rounding_stub_and_remerges():
    # A 0.02 m stub with a different speed rounds to 0.0 and must not create a zero-width span.
    spans = [(0.02, 30), (100.0, 80), (100.0, 80)]
    profile = compress_speed_profile(spans, total_length_m=200.0)
    assert profile == [[200.0, 80]]


def test_reverse_speed_profile_mirrors_intervals_and_is_involution():
    original = [
        [300.0, 100],
        [450.0, None],
        [850.0, 30],
        [1000.0, 80],
    ]
    reversed_p = reverse_speed_profile(original, total_length_m=1000.0)
    assert reversed_p == [
        [150.0, 80],
        [550.0, 30],
        [700.0, None],
        [1000.0, 100],
    ]
    assert reverse_speed_profile(reversed_p, total_length_m=1000.0) == original


# --- RailGraph directional speeds, snapping, and path profiles --------------


def test_graph_snap_preserves_asymmetric_directional_speeds():
    coords = {1: pt(0, 0), 2: pt(0, 10)}
    ways = [
        {
            "id": 101,
            "nodes": [1, 2],
            "maxspeed_forward_kmh": 100,
            "maxspeed_backward_kmh": 60,
        }
    ]
    graph = RailGraph.from_ways(ways, coords)
    assert graph.maxspeed_of_edge[(1, 2)] == 100
    assert graph.maxspeed_of_edge[(2, 1)] == 60

    snap = graph.snap("MID", pt(0, 5), 300, 1000)
    assert snap.node_id is not None
    mid = snap.node_id
    # Forward direction 1 -> mid -> 2 keeps 100; reverse 2 -> mid -> 1 keeps 60.
    assert graph.maxspeed_of_edge[(1, mid)] == 100
    assert graph.maxspeed_of_edge[(mid, 2)] == 100
    assert graph.maxspeed_of_edge[(2, mid)] == 60
    assert graph.maxspeed_of_edge[(mid, 1)] == 60


def test_path_speed_profiles_symmetric_sets_rev_none():
    coords = {1: pt(0, 0), 2: pt(0, 5), 3: pt(0, 10), 4: pt(0, 15)}
    ways = [
        {"id": 10, "nodes": [1, 2, 3], "maxspeed": "100"},
        {"id": 20, "nodes": [3, 4], "maxspeed": "30"},
    ]
    graph = RailGraph.from_ways(ways, coords)
    length, path = shortest_path(graph, 1, 4)
    profile, profile_rev = path_speed_profiles(graph, path, length)

    assert len(profile) == 2
    assert profile[0][1] == 100
    assert profile[1][1] == 30
    assert profile[-1][0] == round(length, 1)
    assert profile_rev is None
    assert path_way_ids(graph, path) == [10, 20]


def test_path_speed_profiles_symmetric_ignores_rounding_drift():
    """Symmetric edges with 0.04 m rounding edges must still yield speed_profile_rev = None."""
    from pipeline.rail_graph import Edge

    graph = RailGraph(coords={1: pt(0, 0), 2: pt(0, 1), 3: pt(0, 2)})
    graph.adjacency = {
        1: [Edge(1, 2, 30.04, 10, 100)],
        2: [Edge(2, 1, 30.04, 10, 100), Edge(2, 3, 70.02, 20, 30)],
        3: [Edge(3, 2, 70.02, 20, 30)],
    }
    graph.maxspeed_of_edge = {(1, 2): 100, (2, 1): 100, (2, 3): 30, (3, 2): 30}
    profile, profile_rev = path_speed_profiles(graph, [1, 2, 3], 100.06)
    assert profile == [[30.0, 100], [100.1, 30]]
    assert profile_rev is None


def test_path_speed_profiles_asymmetric_emits_explicit_rev():
    coords = {1: pt(0, 0), 2: pt(0, 5), 3: pt(0, 10)}
    ways = [
        {
            "id": 10,
            "nodes": [1, 2],
            "maxspeed_forward_kmh": 100,
            "maxspeed_backward_kmh": 60,
        },
        {
            "id": 20,
            "nodes": [2, 3],
            "maxspeed_forward_kmh": 80,
            "maxspeed_backward_kmh": 80,
        },
    ]
    graph = RailGraph.from_ways(ways, coords)
    length, path = shortest_path(graph, 1, 3)
    profile, profile_rev = path_speed_profiles(graph, path, length)

    assert [p[1] for p in profile] == [100, 80]
    assert profile_rev is not None
    assert [p[1] for p in profile_rev] == [80, 60]
    assert profile[-1][0] == round(length, 1)
    assert profile_rev[-1][0] == round(length, 1)


def test_path_speed_profiles_handles_way_traversed_backwards():
    """If canonical route traverses a way from nodes[-1] to nodes[0], it uses backward speed."""
    coords = {1: pt(0, 0), 2: pt(0, 5), 3: pt(0, 10)}
    # Way 10 is digitized 2 -> 1, so walking 1 -> 2 traverses it BACKWARD.
    ways = [
        {
            "id": 10,
            "nodes": [2, 1],
            "maxspeed_forward_kmh": 100,
            "maxspeed_backward_kmh": 40,
        },
        {
            "id": 20,
            "nodes": [2, 3],
            "maxspeed_forward_kmh": 90,
            "maxspeed_backward_kmh": 90,
        },
    ]
    graph = RailGraph.from_ways(ways, coords)
    length, path = shortest_path(graph, 1, 3)
    profile, profile_rev = path_speed_profiles(graph, path, length)

    assert [p[1] for p in profile] == [40, 90]
    assert profile_rev is not None
    assert [p[1] for p in profile_rev] == [90, 100]


def test_write_unparsed_report_is_deterministic(tmp_path):
    import json

    from pipeline.osm_extract import write_unparsed_report

    out = tmp_path / "taspat_unparsed_tags.json"
    items = [
        {
            "way_id": 200,
            "name": "B",
            "service": None,
            "tag": "maxspeed",
            "raw": "signals",
            "reason": "non_numeric",
        },
        {
            "way_id": 100,
            "name": "A",
            "service": None,
            "tag": "maxspeed:conditional",
            "raw": "30 @ (wet)",
            "reason": "conditional_tag",
        },
    ]
    report = write_unparsed_report(items, pbf_sha256="abc123", total_ways=10, out_path=out)
    assert report["unparsed_count"] == 2
    assert report["by_reason"] == {"conditional_tag": 1, "non_numeric": 1}
    assert [i["way_id"] for i in report["items"]] == [100, 200]
    loaded = json.loads(out.read_text(encoding="utf-8"))
    assert loaded == report


def test_sqlite_segments_speed_profile_invariants():
    import json
    import sqlite3
    from pathlib import Path

    db_path = Path("data/gapeka.db")
    if not db_path.exists():
        pytest.skip("run `python -m pipeline.build_db` first")
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(segments)").fetchall()}
        if "speed_profile_json" not in cols:
            pytest.skip("database predates ADR 014; rebuild DB first")
        rows = conn.execute(
            "SELECT from_station, to_station, length_m, geometry_quality,"
            " speed_profile_json, speed_profile_rev_json FROM segments"
        ).fetchall()
    finally:
        conn.close()

    assert rows
    for from_s, to_s, length_m, quality, prof_json, rev_json in rows:
        if quality in ("osm_routed", "osm_routed_reviewed", "osm_suspect"):
            assert prof_json is not None, f"{from_s}->{to_s} missing speed_profile_json"
            profile = json.loads(prof_json)
            assert profile, f"{from_s}->{to_s} empty speed_profile"
            prev_s = 0.0
            prev_v = object()
            for end_s, limit in profile:
                assert end_s > prev_s, f"{from_s}->{to_s} non-increasing end_s: {profile}"
                assert limit != prev_v, f"{from_s}->{to_s} unmerged adjacent limits: {profile}"
                if limit is not None:
                    assert limit > 0
                prev_s = end_s
                prev_v = limit
            assert profile[-1][0] == round(float(length_m), 1), f"{from_s}->{to_s} end_s mismatch"
            if rev_json is not None:
                rev = json.loads(rev_json)
                assert rev and rev[-1][0] == round(float(length_m), 1)
        else:
            assert prof_json is None, (
                f"{from_s}->{to_s} non-routed segment should have NULL profile"
            )
            assert rev_json is None


# --- versioned taspat overrides (ADR 014 amendment, P2) ---------------------


def test_taspat_overrides_load_valid_and_real_config(tmp_path):
    from pipeline import taspat_overrides

    cfg = tmp_path / "taspat_overrides.yaml"
    cfg.write_text(
        """# test overrides
overrides:
  - way_id: 350355790
    maxspeed_kmh: 100
    osm_raw_maxspeed: "30"
    reason: "OSM v33 forgot to split way"
    evidence: "https://www.openstreetmap.org/way/350355790/history"
    decided_by: "human"
    date: "2026-12-26"
""",
        encoding="utf-8",
    )
    items = taspat_overrides.load(cfg)
    assert len(items) == 1
    assert items[0].way_id == 350355790
    assert items[0].maxspeed_kmh == 100
    assert items[0].osm_raw_maxspeed == "30"
    assert items[0].evidence == "https://www.openstreetmap.org/way/350355790/history"

    # Missing file returns empty list cleanly.
    assert taspat_overrides.load(tmp_path / "nonexistent.yaml") == []

    # Real tracked config loads cleanly and contains way 350355790 -> 100 km/h.
    real = taspat_overrides.index(taspat_overrides.load())
    assert 350355790 in real
    assert real[350355790].maxspeed_kmh == 100
    assert real[350355790].decided_by == "human"


def test_taspat_overrides_rejects_malformed_and_duplicates(tmp_path):
    from pipeline import taspat_overrides

    dup = tmp_path / "dup.yaml"
    dup.write_text(
        "overrides:\n  - way_id: 10\n    maxspeed_kmh: 80\n  - way_id: 10\n    maxspeed_kmh: 90\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicate"):
        taspat_overrides.load(dup)

    bad_speed = tmp_path / "bad.yaml"
    bad_speed.write_text(
        "overrides:\n  - way_id: 10\n    maxspeed_kmh: 0\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="positive"):
        taspat_overrides.load(bad_speed)


def test_taspat_overrides_apply_to_graph_and_report_missing():
    from pipeline import taspat_overrides
    from pipeline.taspat_overrides import TaspatOverride

    coords = {1: pt(0, 0), 2: pt(0, 5), 3: pt(0, 10)}
    ways = [
        {"id": 350355790, "nodes": [1, 2], "maxspeed": "30"},
        {"id": 1180153164, "nodes": [2, 3], "maxspeed": "80"},
    ]
    graph = RailGraph.from_ways(ways, coords)
    assert graph.maxspeed_of_edge[(1, 2)] == 30
    assert graph.maxspeed_of_edge[(2, 1)] == 30

    overrides = [
        TaspatOverride(
            way_id=350355790,
            maxspeed_kmh=100,
            osm_raw_maxspeed="30",
            reason="verified upstream defect",
            evidence="history",
            decided_by="human",
            date="2026-12-26",
        ),
        TaspatOverride(
            way_id=999999999,
            maxspeed_kmh=120,
            osm_raw_maxspeed="40",
            reason="non-existent way",
            evidence="none",
            decided_by="human",
            date="2026-12-26",
        ),
    ]
    applied, missing = taspat_overrides.apply_to_graph(graph, overrides)

    assert len(applied) == 1
    assert applied[0]["way_id"] == 350355790
    assert applied[0]["maxspeed_kmh"] == 100
    assert applied[0]["directed_edges_updated"] == 2
    assert len(missing) == 1
    assert missing[0]["way_id"] == 999999999
    assert "not found" in missing[0]["reason"]

    # Both directions updated; other way untouched.
    assert graph.maxspeed_of_edge[(1, 2)] == 100
    assert graph.maxspeed_of_edge[(2, 1)] == 100
    assert graph.maxspeed_of_edge[(2, 3)] == 80
    assert all(e.maxspeed_kmh == 100 for e in graph.adjacency[1] if e.way_id == 350355790)

    # Snapping after override inherits the overridden 100 km/h on split edges.
    snap = graph.snap("MID", pt(0, 2.5), 300, 1000)
    assert snap.node_id is not None
    assert graph.maxspeed_of_edge[(1, snap.node_id)] == 100
    assert graph.maxspeed_of_edge[(snap.node_id, 2)] == 100


def test_config_tracking_includes_taspat_overrides_and_changes_hash(tmp_path):
    from pipeline import config_tracking

    assert "taspat_overrides.yaml" in config_tracking.TRACKED
    (tmp_path / "geometry.yaml").write_text("snap_accept_m: 300\n", encoding="utf-8")
    before = config_tracking.config_hash(tmp_path)

    (tmp_path / "taspat_overrides.yaml").write_text(
        "overrides:\n  - way_id: 350355790\n    maxspeed_kmh: 100\n",
        encoding="utf-8",
    )
    with_override = config_tracking.config_hash(tmp_path)
    assert with_override != before

    (tmp_path / "taspat_overrides.yaml").write_text(
        "overrides:\n  - way_id: 350355790\n    maxspeed_kmh: 90\n",
        encoding="utf-8",
    )
    edited = config_tracking.config_hash(tmp_path)
    assert edited != with_override
    assert "taspat_overrides.yaml" in config_tracking.manifest(tmp_path)["files"]
