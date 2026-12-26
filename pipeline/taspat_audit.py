"""Session 1 audit: OSM speed-limit (*taspat*) coverage and CKP -> CBR diagnostic.

Reads the generated SQLite database, ``data/external/java_rail_graph.json``,
``data/parsed/segments.json``, and ``data/review/taspat_unparsed_tags.json``.
Writes:

- ``data/review/taspat_coverage_report.json``
- ``docs/taspat_audit.md``

Purely observational: never modifies geometry, SQLite, or config files.

Usage:
    python -m pipeline.taspat_audit
"""

from __future__ import annotations

import json
import math
import sqlite3
from collections import Counter, defaultdict
from pathlib import Path

from engine.model import MOTION_MODEL_V2, Policy
from engine.position import _legs
from engine.profile import TaspatLeg
from engine.snapshot import load as load_snapshot
from pipeline import config_tracking, snap_pins, taspat_overrides
from pipeline.build_geometry import (
    accepted_coordinates,
    apply_bridges,
    load_bridges,
    load_config,
    load_graph,
    routing_costs,
    shortest_path,
)
from pipeline.rail_graph import EARTH_RADIUS_M, RailGraph
from pipeline.taspat import reverse_speed_profile

DB = Path("data/gapeka.db")
GRAPH_JSON = Path("data/external/java_rail_graph.json")
SEGMENTS_JSON = Path("data/parsed/segments.json")
UNPARSED_JSON = Path("data/review/taspat_unparsed_tags.json")
REPORT_JSON = Path("data/review/taspat_coverage_report.json")
CONFLICTS_JSON = Path("data/review/taspat_conflicts.json")
ANOMALIES_JSON = Path("data/review/taspat_osm_anomalies.json")
REPORT_MD = Path("docs/taspat_audit.md")

ROUTED_QUALITIES = ("osm_routed", "osm_routed_reviewed", "osm_suspect")
BUCKETS = ("<=30", "31-60", "61-100", ">100", "untagged")


def speed_bucket(kmh: int | float | None) -> str:
    if kmh is None:
        return "untagged"
    if kmh <= 30:
        return "<=30"
    if kmh <= 60:
        return "31-60"
    if kmh <= 100:
        return "61-100"
    return ">100"


def _seconds(value: str | None) -> int | None:
    if not value:
        return None
    parts = value.split(":")
    if len(parts) != 3:
        return None
    try:
        h, m, s = (int(p) for p in parts)
    except ValueError:
        return None
    return h * 3600 + m * 60 + s


def _min_travel_seconds(
    profile: list[list[float | int | None]],
    total_length_m: float,
    gapeka_cap_kmh: float | None,
) -> float:
    """Minimum traversal time (s) at constant cap min(gapeka, osm) per span."""
    prev = 0.0
    total_s = 0.0
    last_idx = len(profile) - 1
    for idx, entry in enumerate(profile):
        end_s = total_length_m if idx == last_idx else float(entry[0])
        span = max(0.0, end_s - prev)
        osm_kmh = entry[1]
        caps = [float(v) for v in (gapeka_cap_kmh, osm_kmh) if v is not None and v > 0]
        if caps and span > 0:
            v_mps = min(caps) / 3.6
            total_s += span / v_mps
        prev = end_s
    return total_s


def _prepare_routed_graph() -> tuple[
    dict, RailGraph, dict[str, object], dict, list[dict], list[dict]
]:
    """Build the exact post-override, post-snap RailGraph used by ``build_geometry.py``."""
    cfg = load_config()
    graph = load_graph()
    graph.bridge_gaps(cfg.get("gap_bridge_m", 0.0))
    apply_bridges(graph, load_bridges())
    speed_overrides = taspat_overrides.load()
    overrides_applied, overrides_missing = taspat_overrides.apply_to_graph(graph, speed_overrides)
    graph.classify_rht_sides(
        min_lat_m=float(cfg.get("rht_min_lateral_m", 2.5)),
        max_lat_m=float(cfg.get("rht_max_lateral_m", 20.0)),
        max_bearing_deg=float(cfg.get("rht_max_bearing_deg", 20.0)),
    )
    coordinates = accepted_coordinates()
    pins = snap_pins.load()
    pin_index = snap_pins.index(pins)
    snaps: dict[str, object] = {}
    for code, entry in sorted(coordinates.items()):
        pin = pin_index.get(code)
        snaps[code] = graph.snap(
            code,
            (entry["lat"], entry["lon"]),
            cfg["snap_accept_m"],
            cfg["snap_review_m"],
            pin_way=pin.way_id if pin else None,
        )
    return cfg, graph, snaps, pin_index, overrides_applied, overrides_missing


def _diagnose_ckp_cbr(
    conn: sqlite3.Connection,
    graph_payload: dict,
    segments_payload: dict,
    prepared: tuple[dict, RailGraph, dict[str, object], dict, list[dict], list[dict]],
) -> dict:
    """Diagnostic dump for CKP -> CBR (KA 376 Commuter Line Walahar)."""
    # 1. KA 376 timetable rows for CKP -> CBR
    ka376_row = conn.execute(
        "SELECT t.trip_id, t.train_no, tr.name, t.book, t.service_class, t.relation"
        " FROM trips t LEFT JOIN trains tr ON tr.train_no = t.train_no"
        " WHERE t.train_no = '376' ORDER BY t.trip_id LIMIT 1"
    ).fetchone()

    ka376_info: dict = {}
    gapeka_cap_kmh: float | None = None
    scheduled_duration_s: int | None = None
    if ka376_row:
        tid, train_no, name, book, svc_class, relation = ka376_row
        stops = conn.execute(
            "SELECT seq, station_code, arrive, depart, stop_type, speed_raw"
            " FROM stop_times WHERE trip_id = ? AND station_code IN ('CKP', 'CBR')"
            " ORDER BY seq",
            (tid,),
        ).fetchall()
        stop_map = {
            row[1]: {
                "seq": row[0],
                "station_code": row[1],
                "arrive": row[2],
                "depart": row[3],
                "stop_type": row[4],
                "speed_raw": row[5],
            }
            for row in stops
        }
        ckp_dep = _seconds(stop_map.get("CKP", {}).get("depart"))
        cbr_arr = _seconds(stop_map.get("CBR", {}).get("arrive"))
        if ckp_dep is not None and cbr_arr is not None:
            scheduled_duration_s = cbr_arr - ckp_dep
        raw_spd = stop_map.get("CKP", {}).get("speed_raw", "")
        if raw_spd and raw_spd.isdigit() and int(raw_spd) > 0:
            gapeka_cap_kmh = float(int(raw_spd))
        ka376_info = {
            "trip_id": tid,
            "train_no": train_no,
            "name": name,
            "book": book,
            "service_class": svc_class,
            "relation": relation,
            "ckp_stop": stop_map.get("CKP"),
            "cbr_stop": stop_map.get("CBR"),
            "scheduled_duration_s": scheduled_duration_s,
            "gapeka_printed_max_kmh": gapeka_cap_kmh,
        }

    # 2. DB segment row: prefer exact directed CKP -> CBR (ADR 016), fallback undirected.
    seg_row = conn.execute(
        "SELECT from_station, to_station, length_m, straight_m, detour_ratio,"
        " geometry_quality, source_way_ids, speed_profile_json, speed_profile_rev_json"
        " FROM segments WHERE from_station='CKP' AND to_station='CBR'"
    ).fetchone()
    if seg_row is None:
        seg_row = conn.execute(
            "SELECT from_station, to_station, length_m, straight_m, detour_ratio,"
            " geometry_quality, source_way_ids, speed_profile_json, speed_profile_rev_json"
            " FROM segments WHERE from_station='CBR' AND to_station='CKP'"
        ).fetchone()
    if seg_row is None:
        return {"error": "segment CBR-CKP not found in SQLite", "ka376": ka376_info}

    (
        from_code,
        to_code,
        length_m,
        straight_m,
        detour_ratio,
        quality,
        source_way_ids_json,
        profile_json,
        profile_rev_json,
    ) = seg_row
    canonical_profile = json.loads(profile_json) if profile_json else []
    canonical_rev = json.loads(profile_rev_json) if profile_rev_json else None
    is_reversed_for_ckp_cbr = from_code != "CKP"
    if is_reversed_for_ckp_cbr:
        ckp_to_cbr_profile = (
            canonical_rev
            if canonical_rev is not None
            else reverse_speed_profile(canonical_profile, length_m)
        )
    else:
        ckp_to_cbr_profile = canonical_profile

    # 3. Re-walk exact routed path on RailGraph to list every way run and snap info
    cfg, graph, snaps, pin_index, overrides_applied, _overrides_missing = prepared
    ways_by_id = {w["id"]: w for w in graph_payload["ways"]}
    overrides_by_way = {item["way_id"]: item for item in overrides_applied}

    snap_details = {}
    for code in ("CKP", "CBR"):
        snap = snaps[code]
        wid = graph.way_of_edge.get((snap.node_id, snap.edge[0])) if snap.edge else None
        way_meta = ways_by_id.get(wid, {}) if wid else {}
        pin = pin_index.get(code)
        snap_details[code] = {
            "in_snap_pins_yaml": pin is not None,
            "pinned_way_id": pin.way_id if pin else None,
            "band": snap.band,
            "snap_distance_m": round(snap.snap_distance_m or 0.0, 1),
            "snapped_way_id": wid,
            "snapped_way_service": way_meta.get("service") or "mainline",
            "snapped_way_name": way_meta.get("name"),
            "snapped_way_maxspeed_raw": way_meta.get("maxspeed"),
            "snapped_way_maxspeed_kmh": way_meta.get("maxspeed_forward_kmh"),
        }

    # Route CKP -> CBR using the exact same ADR 015 + ADR 016 routing costs as build_geometry.py
    costs = routing_costs(cfg)
    sb_pen = float(cfg.get("switchback_penalty_m", 300.0))
    sb_ang = float(cfg.get("switchback_angle_deg", 120.0))
    na = snaps["CKP"].node_id
    nb = snaps["CBR"].node_id
    route = shortest_path(
        graph,
        na,
        nb,
        costs=costs,
        switchback_penalty_m=sb_pen,
        switchback_angle_deg=sb_ang,
    )
    assert route is not None, "CKP -> CBR should be routable"
    routed_len, path = route

    way_runs: list[dict] = []
    cum = 0.0
    for u, v in zip(path, path[1:], strict=False):
        wid = graph.way_of_edge.get((u, v), 0)
        elen = graph.edge_length(u, v)
        svc = graph.service_of_edge.get((u, v), "unknown")
        spd = graph.maxspeed_of_edge.get((u, v))
        wmeta = ways_by_id.get(wid, {})
        if way_runs and way_runs[-1]["way_id"] == wid and way_runs[-1]["effective_kmh"] == spd:
            way_runs[-1]["length_m"] = round(way_runs[-1]["length_m"] + elen, 1)
            way_runs[-1]["end_s_m"] = round(cum + elen, 1)
            way_runs[-1]["hops"] += 1
        else:
            way_runs.append(
                {
                    "way_id": wid,
                    "name": wmeta.get("name"),
                    "service": svc,
                    "maxspeed_tags": wmeta.get("maxspeed_tags") or {},
                    "maxspeed_forward_kmh": wmeta.get("maxspeed_forward_kmh"),
                    "maxspeed_backward_kmh": wmeta.get("maxspeed_backward_kmh"),
                    "effective_kmh": spd,
                    "start_s_m": round(cum, 1),
                    "end_s_m": round(cum + elen, 1),
                    "length_m": round(elen, 1),
                    "hops": 1,
                }
            )
        cum += elen

    # Summarize length on 30 km/h vs 100 km/h vs 80 km/h vs other/untagged along CKP -> CBR
    by_speed_m: dict[str, float] = {}
    for run in way_runs:
        key = "untagged" if run["effective_kmh"] is None else str(run["effective_kmh"])
        by_speed_m[key] = round(by_speed_m.get(key, 0.0) + run["length_m"], 1)

    # Compare against parallel Cikampek-Padalarang ways in the CKP-CBR corridor
    corridor_ways = []
    for w in graph_payload["ways"]:
        if w.get("name") == "Jalur Kereta Api Cikampek–Padalarang":
            pts = [graph.coords[n] for n in w["nodes"] if n in graph.coords]
            if any(-6.470 <= lat <= -6.404 and 107.455 <= lon <= 107.485 for lat, lon in pts):
                wlen = sum(
                    graph.edge_length(a, b)
                    for a, b in zip(w["nodes"], w["nodes"][1:], strict=False)
                )
                # Edge length on unsplit graph might miss split edges; compute via coords directly
                from pipeline.rail_graph import haversine_m

                wlen = sum(
                    haversine_m(graph.coords[a], graph.coords[b])
                    for a, b in zip(w["nodes"], w["nodes"][1:], strict=False)
                    if a in graph.coords and b in graph.coords
                )
                corridor_ways.append(
                    {
                        "way_id": w["id"],
                        "service": w.get("service") or "mainline",
                        "maxspeed_tags": w.get("maxspeed_tags") or {},
                        "maxspeed_forward_kmh": w.get("maxspeed_forward_kmh"),
                        "maxspeed_backward_kmh": w.get("maxspeed_backward_kmh"),
                        "total_way_length_m": round(wlen, 1),
                        "used_in_routed_segment": any(r["way_id"] == w["id"] for r in way_runs),
                        "used_length_m": round(
                            sum(r["length_m"] for r in way_runs if r["way_id"] == w["id"]), 1
                        ),
                    }
                )
    corridor_ways.sort(key=lambda item: -item["total_way_length_m"])

    # Diagnostic counterfactual: what happens if the 30 km/h parallel way 350355790 is
    # temporarily excluded (purely observational, graph copy not persisted)?
    alt_route_info = None
    if any(r["way_id"] == 350355790 for r in way_runs):
        saved_adj = graph.adjacency
        try:
            graph.adjacency = {
                node: [e for e in edges if e.way_id != 350355790]
                for node, edges in saved_adj.items()
            }
            alt = shortest_path(graph, na, nb)
            if alt is not None:
                alt_len, alt_path = alt
                alt_spans = [
                    (graph.edge_length(u, v), graph.maxspeed_of_edge.get((u, v)))
                    for u, v in zip(alt_path, alt_path[1:], strict=False)
                ]
                from pipeline.taspat import compress_speed_profile

                alt_profile = compress_speed_profile(alt_spans, total_length_m=alt_len)
                alt_min_s = _min_travel_seconds(alt_profile, alt_len, gapeka_cap_kmh)
                alt_way_ids = []
                for u, v in zip(alt_path, alt_path[1:], strict=False):
                    wid = graph.way_of_edge.get((u, v), 0)
                    if wid and wid not in alt_way_ids:
                        alt_way_ids.append(wid)
                alt_route_info = {
                    "excluded_way_id": 350355790,
                    "routed_length_m": round(alt_len, 1),
                    "delta_length_m": round(alt_len - routed_len, 1),
                    "way_ids": alt_way_ids,
                    "speed_profile_ckp_to_cbr": alt_profile,
                    "min_travel_s_with_gapeka_cap": round(alt_min_s, 1),
                    "feasible_within_scheduled_duration": (
                        scheduled_duration_s is not None and alt_min_s <= scheduled_duration_s
                    ),
                }
        finally:
            graph.adjacency = saved_adj

    min_s_routed = _min_travel_seconds(ckp_to_cbr_profile, length_m, gapeka_cap_kmh)
    implied_avg_kmh = (
        round((length_m / 1000.0) / (scheduled_duration_s / 3600.0), 1)
        if scheduled_duration_s and scheduled_duration_s > 0
        else None
    )
    len_30 = by_speed_m.get("30", 0.0)
    time_on_30_s = round(len_30 / (30.0 / 3.6), 1) if len_30 > 0 else 0.0

    # Determine selection cause clearly from measured facts
    picked_30 = any(r["way_id"] == 350355790 for r in way_runs)
    picked_100 = any(r["way_id"] == 1180153164 for r in way_runs)
    any_pin = snap_details["CKP"]["in_snap_pins_yaml"] or snap_details["CBR"]["in_snap_pins_yaml"]
    if not any_pin and picked_100 and not picked_30:
        len_100 = sum(r["length_m"] for r in way_runs if r["way_id"] == 1180153164)
        selection_summary = (
            "Neither CKP nor CBR is pinned in snap_pins.yaml (both snapped to station sidings). "
            "Under ADR 015 structural mainline preference (siding/crossover/spur cost = "
            f"{costs['crossover']}), Dijkstra stayed on the parallel 100 km/h mainline "
            f"(way 1180153164, {len_100:.1f} m) instead of crossing over onto the 30 km/h track "
            "(way 350355790)."
        )
    elif not any_pin and picked_30 and picked_100:
        way350_runs = [r for r in way_runs if r["way_id"] == 350355790]
        way350_eff = way350_runs[0]["effective_kmh"] if way350_runs else None
        ov350 = overrides_by_way.get(350355790)
        if ov350 is not None:
            way350_desc = (
                f"way 350355790, OSM raw maxspeed={ov350['osm_raw_maxspeed']} overridden to "
                f"{way350_eff} km/h via data/config/taspat_overrides.yaml, "
                f"{sum(r['length_m'] for r in way350_runs):.1f} m"
            )
        else:
            way350_desc = (
                f"way 350355790, OSM maxspeed={way350_eff}, "
                f"{sum(r['length_m'] for r in way350_runs):.1f} m"
            )
        selection_summary = (
            "Neither CKP nor CBR is pinned in snap_pins.yaml (both snapped to station sidings). "
            "Under ADR 016 directed Right-Hand Running (RHT), CKP -> CBR exits the east siding on "
            "way 1180153164 for "
            f"{sum(r['length_m'] for r in way_runs if r['way_id'] == 1180153164):.1f} m, then "
            "takes forward crossover way 1272828855 onto its right-hand west track "
            f"({way350_desc}) + way 1180153163 (80 km/h); CBR -> CKP stays on its right-hand east "
            "track (way 1180153164, 100 km/h)."
        )
    else:
        selection_summary = (
            f"snap_pins used={any_pin}; picked way 350355790 (30 km/h)={picked_30}; "
            f"picked way 1180153164 (100 km/h)={picked_100}."
        )

    return {
        "ka376": ka376_info,
        "db_segment": {
            "canonical_from": from_code,
            "canonical_to": to_code,
            "travel_direction": "CKP -> CBR",
            "reversed_relative_to_db": is_reversed_for_ckp_cbr,
            "quality": quality,
            "length_m": length_m,
            "straight_m": straight_m,
            "detour_ratio": detour_ratio,
            "source_way_ids_canonical": json.loads(source_way_ids_json),
            "speed_profile_canonical": canonical_profile,
            "speed_profile_rev_stored": canonical_rev,
            "speed_profile_ckp_to_cbr": ckp_to_cbr_profile,
        },
        "snaps": snap_details,
        "routed_way_runs_ckp_to_cbr": way_runs,
        "routed_length_by_speed_kmh_m": by_speed_m,
        "corridor_parallel_ways": corridor_ways,
        "timing_feasibility": {
            "scheduled_duration_s": scheduled_duration_s,
            "implied_average_kmh": implied_avg_kmh,
            "time_required_on_30kmh_spans_alone_s": time_on_30_s,
            "min_travel_s_with_gapeka_cap": round(min_s_routed, 1),
            "feasible_within_scheduled_duration": (
                scheduled_duration_s is not None and min_s_routed <= scheduled_duration_s
            ),
        },
        "counterfactual_avoiding_30kmh_way": alt_route_info,
        "selection_summary": selection_summary,
    }


def build_audit(
    prepared: tuple[dict, RailGraph, dict[str, object], dict, list[dict], list[dict]] | None = None,
) -> dict:
    graph_payload = json.loads(GRAPH_JSON.read_text(encoding="utf-8"))
    segments_payload = json.loads(SEGMENTS_JSON.read_text(encoding="utf-8"))
    unparsed_payload = (
        json.loads(UNPARSED_JSON.read_text(encoding="utf-8"))
        if UNPARSED_JSON.exists()
        else {"unparsed_count": 0, "by_reason": {}, "by_tag": {}, "items": []}
    )
    if prepared is None:
        prepared = _prepare_routed_graph()
    _cfg, _graph, _snaps, _pin_index, overrides_applied, overrides_missing = prepared

    conn = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            "SELECT from_station, to_station, length_m, geometry_quality,"
            " speed_profile_json, speed_profile_rev_json"
            " FROM segments ORDER BY from_station, to_station"
        ).fetchall()

        quality_counts: Counter[str] = Counter()
        total_routed_m = 0.0
        with_maxspeed_m = 0.0
        without_maxspeed_m = 0.0
        bucket_m: dict[str, float] = {b: 0.0 for b in BUCKETS}
        exact_speed_m: dict[str, float] = {}
        exact_speed_segments: dict[str, set[str]] = {}
        segment_coverage = Counter()
        asymmetric_segments: list[str] = []
        lowest_coverage_segments: list[dict] = []

        for from_code, to_code, length_m, quality, profile_json, rev_json in rows:
            quality_counts[quality] += 1
            if quality not in ROUTED_QUALITIES or length_m is None:
                continue
            pair = f"{from_code}->{to_code}"
            total_routed_m += float(length_m)
            if rev_json is not None:
                asymmetric_segments.append(pair)
            profile = json.loads(profile_json) if profile_json else []
            seg_tagged = 0.0
            seg_untagged = 0.0
            prev = 0.0
            last_idx = len(profile) - 1
            for idx, entry in enumerate(profile):
                end_s = float(length_m) if idx == last_idx else float(entry[0])
                span = max(0.0, end_s - prev)
                limit = entry[1]
                prev = end_s
                bucket = speed_bucket(limit)
                bucket_m[bucket] += span
                if limit is None:
                    without_maxspeed_m += span
                    seg_untagged += span
                else:
                    with_maxspeed_m += span
                    seg_tagged += span
                    key = str(limit)
                    exact_speed_m[key] = exact_speed_m.get(key, 0.0) + span
                    exact_speed_segments.setdefault(key, set()).add(pair)

            if seg_tagged <= 0:
                segment_coverage["untagged_0pct"] += 1
            elif seg_untagged <= 0:
                segment_coverage["fully_tagged_100pct"] += 1
            else:
                segment_coverage["partially_tagged"] += 1

            cov_pct = (seg_tagged / float(length_m) * 100.0) if length_m > 0 else 0.0
            if cov_pct < 100.0:
                lowest_coverage_segments.append(
                    {
                        "pair": pair,
                        "length_m": round(float(length_m), 1),
                        "tagged_m": round(seg_tagged, 1),
                        "untagged_m": round(seg_untagged, 1),
                        "coverage_pct": round(cov_pct, 2),
                    }
                )

        lowest_coverage_segments.sort(key=lambda r: (r["coverage_pct"], -r["untagged_m"]))

        # OSM graph way-level stats
        ways = graph_payload["ways"]
        ways_with_any_speed = sum(
            1
            for w in ways
            if w.get("maxspeed_forward_kmh") is not None
            or w.get("maxspeed_backward_kmh") is not None
        )
        ways_asymmetric = sum(
            1 for w in ways if w.get("maxspeed_forward_kmh") != w.get("maxspeed_backward_kmh")
        )

        def pct(part: float, whole: float) -> float:
            return round((part / whole * 100.0), 2) if whole > 0 else 0.0

        buckets_summary = {}
        for b in BUCKETS:
            m = bucket_m[b]
            buckets_summary[b] = {
                "length_m": round(m, 1),
                "length_km": round(m / 1000.0, 2),
                "pct_of_routed": pct(m, total_routed_m),
                "pct_of_tagged": None if b == "untagged" else pct(m, with_maxspeed_m),
            }

        exact_speeds_summary = [
            {
                "maxspeed_kmh": float(k) if "." in k else int(k),
                "length_m": round(m, 1),
                "length_km": round(m / 1000.0, 2),
                "pct_of_routed": pct(m, total_routed_m),
                "segments_count": len(exact_speed_segments.get(k, set())),
            }
            for k, m in sorted(exact_speed_m.items(), key=lambda kv: float(kv[0]))
        ]

        ckp_cbr = _diagnose_ckp_cbr(conn, graph_payload, segments_payload, prepared)
    finally:
        conn.close()

    routed_segment_count = sum(quality_counts.get(q, 0) for q in ROUTED_QUALITIES)

    return {
        "pbf_sha256": graph_payload.get("pbf_sha256"),
        "segments_content_hash": segments_payload.get("content_hash"),
        "config_hash": config_tracking.config_hash(),
        "taspat_overrides_applied": overrides_applied,
        "taspat_overrides_missing": overrides_missing,
        "osm_graph_ways": {
            "total_routable_ways": len(ways),
            "ways_with_numeric_maxspeed": ways_with_any_speed,
            "ways_without_numeric_maxspeed": len(ways) - ways_with_any_speed,
            "ways_with_asymmetric_directional_speed": ways_asymmetric,
            "unparsed_speed_tags_count": unparsed_payload.get("unparsed_count", 0),
        },
        "segments_overview": {
            "total_segments_in_db": sum(quality_counts.values()),
            "routed_segments": routed_segment_count,
            "by_quality": dict(sorted(quality_counts.items())),
            "routed_segment_coverage_counts": dict(sorted(segment_coverage.items())),
            "asymmetric_routed_segments": len(asymmetric_segments),
        },
        "routed_length_coverage": {
            "total_routed_m": round(total_routed_m, 1),
            "total_routed_km": round(total_routed_m / 1000.0, 2),
            "with_maxspeed_m": round(with_maxspeed_m, 1),
            "with_maxspeed_km": round(with_maxspeed_m / 1000.0, 2),
            "with_maxspeed_pct": pct(with_maxspeed_m, total_routed_m),
            "without_maxspeed_m": round(without_maxspeed_m, 1),
            "without_maxspeed_km": round(without_maxspeed_m / 1000.0, 2),
            "without_maxspeed_pct": pct(without_maxspeed_m, total_routed_m),
        },
        "speed_distribution_buckets": buckets_summary,
        "speed_distribution_exact_kmh": exact_speeds_summary,
        "lowest_coverage_segments_top15": lowest_coverage_segments[:15],
        "ckp_cbr_diagnostic": ckp_cbr,
    }


def render_markdown(
    report: dict,
    conflicts_report: dict | None = None,
    anomalies_report: dict | None = None,
) -> str:
    cov = report["routed_length_coverage"]
    seg = report["segments_overview"]
    osm = report["osm_graph_ways"]
    ckp = report["ckp_cbr_diagnostic"]
    ka = ckp["ka376"]
    db_seg = ckp["db_segment"]
    timing = ckp["timing_feasibility"]
    alt = ckp["counterfactual_avoiding_30kmh_way"]

    routed_cov = seg["routed_segment_coverage_counts"]
    len_30_m = ckp["routed_length_by_speed_kmh_m"].get("30", 0.0)
    t30 = timing["time_required_on_30kmh_spans_alone_s"]

    lines = [
        "# OSM Speed-Limit (*Taspat*) Coverage & Diagnostic Audit",
        "",
        "Generated by `python -m pipeline.taspat_audit` (ADR 014, Session 1).",
        "Source data: pinned Geofabrik Java extract (`java-261119.osm.pbf`, SHA-256 "
        f"`{report['pbf_sha256']}`), SQLite `data/gapeka.db`, and tracked config hash "
        f"`{report['config_hash'][:16]}`.",
        "",
        "## 1. OSM Graph & Routed Length Coverage",
        "",
        "| Metric | Value |",
        "|---|---|",
        f"| Routable OSM `railway=rail` ways | {osm['total_routable_ways']:,} |",
        f"| Ways with valid numeric speed limit | {osm['ways_with_numeric_maxspeed']:,} |",
        f"| Ways without numeric speed limit (`null`) | {osm['ways_without_numeric_maxspeed']:,} |",
        "| Ways with asymmetric `forward != backward` speed | "
        f"{osm['ways_with_asymmetric_directional_speed']:,} |",
        f"| Unparsed/conditional OSM speed tags logged | {osm['unparsed_speed_tags_count']:,} |",
        "| Routed segments in SQLite (`osm_routed` / `osm_routed_reviewed` / `osm_suspect`) | "
        f"{seg['routed_segments']:,} / {seg['total_segments_in_db']:,} |",
        "| Asymmetric routed segments (`speed_profile_rev_json != NULL`) | "
        f"{seg['asymmetric_routed_segments']:,} |",
        "| **Total routed length** | "
        f"**{cov['total_routed_km']:,.2f} km** ({cov['total_routed_m']:,.1f} m) |",
        "| **Length WITH OSM `maxspeed`** | "
        f"**{cov['with_maxspeed_km']:,.2f} km** "
        f"({cov['with_maxspeed_m']:,.1f} m — **{cov['with_maxspeed_pct']:.2f}%**) |",
        "| **Length WITHOUT OSM `maxspeed` (`null`)** | "
        f"**{cov['without_maxspeed_km']:,.2f} km** "
        f"({cov['without_maxspeed_m']:,.1f} m — **{cov['without_maxspeed_pct']:.2f}%**) |",
        "",
        "Segment-level coverage breakdown (routed segments):",
        "",
        f"- Fully tagged (100%): **{routed_cov.get('fully_tagged_100pct', 0)}**",
        f"- Partially tagged (mix of numeric and `null` spans): "
        f"**{routed_cov.get('partially_tagged', 0)}**",
        f"- Untagged (0%): **{routed_cov.get('untagged_0pct', 0)}**",
        "",
        "## 2. Speed-Limit Distribution (Routed Length)",
        "",
        "| Speed bucket (km/h) | Routed length (km) | Routed length (m) "
        "| % of routed length | % of tagged length |",
        "|---|---:|---:|---:|---:|",
    ]
    for bucket in BUCKETS:
        b = report["speed_distribution_buckets"][bucket]
        tagged_pct = "—" if b["pct_of_tagged"] is None else f"{b['pct_of_tagged']:.2f}%"
        lines.append(
            f"| `{bucket}` | {b['length_km']:,.2f} | {b['length_m']:,.1f} | "
            f"{b['pct_of_routed']:.2f}% | {tagged_pct} |"
        )

    lines.extend(
        [
            "",
            "### Exact OSM `maxspeed` values observed on routed segments",
            "",
            "| `maxspeed` (km/h) | Length (km) | Length (m) | % of routed | Segments |",
            "|---:|---:|---:|---:|---:|",
        ]
    )
    for item in report["speed_distribution_exact_kmh"]:
        lines.append(
            f"| {item['maxspeed_kmh']} | {item['length_km']:,.2f} | {item['length_m']:,.1f} | "
            f"{item['pct_of_routed']:.2f}% | {item['segments_count']} |"
        )

    lines.extend(
        [
            "",
            "## 3. Double-Track Diagnostic: `CKP -> CBR` (KA 376 Commuter Line Walahar)",
            "",
            f"- **Trip**: `KA {ka.get('train_no')}` ({ka.get('name')}, `{ka.get('trip_id')}`, "
            f"relasi `{ka.get('relation')}`, `{ka.get('service_class')}`)",
            f"- **Gapeka schedule**: depart `CKP` `{ka.get('ckp_stop', {}).get('depart')}`, "
            f"arrive `CBR` `{ka.get('cbr_stop', {}).get('arrive')}` "
            f"(duration **{timing['scheduled_duration_s']} s** = 9m 00s); "
            f"printed `Kecepatan Maksimum` = **{ka.get('gapeka_printed_max_kmh')} km/h**",
            f"- **SQLite segment**: canonical "
            f"`{db_seg['canonical_from']} -> {db_seg['canonical_to']}` "
            f"(`reversed = {int(db_seg['reversed_relative_to_db'])}` for `CKP -> CBR`), "
            f"quality `{db_seg['quality']}`, routed length **{db_seg['length_m']:,.1f} m** "
            f"(straight {db_seg['straight_m']:,.1f} m, detour {db_seg['detour_ratio']})",
            f"- **Implied average speed**: **{timing['implied_average_kmh']} km/h**",
            "",
            "### Snap & Pin Status",
            "",
            "| Station | In `snap_pins.yaml`? | Snap band | Snap dist (m) "
            "| Snapped OSM way | Service | OSM `maxspeed` |",
            "|---|---|---|---:|---:|---|---|",
        ]
    )
    for code in ("CKP", "CBR"):
        s = ckp["snaps"][code]
        pin_yn = "yes" if s["in_snap_pins_yaml"] else "no"
        ms_raw = s["snapped_way_maxspeed_raw"] or "null"
        lines.append(
            f"| `{code}` | {pin_yn} | `{s['band']}` | {s['snap_distance_m']:.1f} | "
            f"`{s['snapped_way_id']}` | `{s['snapped_way_service']}` | {ms_raw} |"
        )

    lines.extend(
        [
            "",
            "### Finding: Which track was picked and why",
            "",
            ckp["selection_summary"],
            "",
            "### Routed OSM Way Sequence (`CKP -> CBR`)",
            "",
            "| Start (m) | End (m) | Length (m) | OSM Way ID | Service | OSM `maxspeed` | Name |",
            "|---:|---:|---:|---:|---|---|---|",
        ]
    )
    for run in ckp["routed_way_runs_ckp_to_cbr"]:
        spd = "null" if run["effective_kmh"] is None else f"{run['effective_kmh']} km/h"
        lines.append(
            f"| {run['start_s_m']:,.1f} | {run['end_s_m']:,.1f} | {run['length_m']:,.1f} | "
            f"`{run['way_id']}` | `{run['service']}` | {spd} | {run['name'] or '—'} |"
        )

    lines.extend(
        [
            "",
            "Compressed `speed_profile` oriented `CKP -> CBR` (`[end_s_m, kmh_or_null]`):",
            "",
            f"```json\n{json.dumps(db_seg['speed_profile_ckp_to_cbr'])}\n```",
            "",
            "### Parallel Mainline Ways in the `CKP–CBR` Corridor "
            "(`Jalur Kereta Api Cikampek–Padalarang`)",
            "",
            "| OSM Way ID | Full way length (m) | OSM `maxspeed` "
            "| Used in routed segment? | Used length (m) |",
            "|---:|---:|---|---|---:|",
        ]
    )
    for w in ckp["corridor_parallel_ways"]:
        spd = "null" if w["maxspeed_forward_kmh"] is None else f"{w['maxspeed_forward_kmh']} km/h"
        used_yn = "YES" if w["used_in_routed_segment"] else "no"
        lines.append(
            f"| `{w['way_id']}` | {w['total_way_length_m']:,.1f} | {spd} | "
            f"{used_yn} | {w['used_length_m']:,.1f} |"
        )

    routed_verdict = "FEASIBLE" if timing["feasible_within_scheduled_duration"] else "INFEASIBLE"
    lines.extend(
        [
            "",
            "### Schedule-Feasibility Evidence",
            "",
            f"- Routed length on `30 km/h` spans: **{len_30_m:,.1f} m** "
            f"(requires **{t30:.1f} s** = "
            f"{int(t30 // 60)}m {t30 % 60:04.1f}s at 30 km/h alone).",
            "- Minimum traversal time across the entire routed `CKP -> CBR` segment under "
            "`min(Gapeka 90, OSM maxspeed)` (ignoring acceleration ramps): "
            f"**{timing['min_travel_s_with_gapeka_cap']:.1f} s** vs scheduled "
            f"**{timing['scheduled_duration_s']} s** → **{routed_verdict}**.",
        ]
    )
    if alt:
        alt_verdict = "FEASIBLE" if alt["feasible_within_scheduled_duration"] else "INFEASIBLE"
        lines.extend(
            [
                f"- **Diagnostic counterfactual** (excluding `way {alt['excluded_way_id']}` "
                "so the route stays on parallel `way 1180153164`, `100 km/h`): routed length = "
                f"**{alt['routed_length_m']:,.1f} m** ({alt['delta_length_m']:+.1f} m vs current), "
                "minimum traversal time under `min(Gapeka 90, OSM maxspeed)` = "
                f"**{alt['min_travel_s_with_gapeka_cap']:.1f} s** vs scheduled "
                f"**{timing['scheduled_duration_s']} s** → **{alt_verdict}**.",
            ]
        )

    lines.extend(
        [
            "",
            "### Questions for Human Review",
            "",
            "1. On `CKP -> CBR`, OSM `way 350355790` (4.04 km of the double-track mainline) "
            "is tagged `maxspeed=30`, while parallel `way 1180153164` is tagged `maxspeed=100` "
            "(and Gapeka prints `90 km/jam` with a 9-minute run time). Should this be handled via:",
            "   - an OSM / `snap_pins.yaml` / routing-preference decision (e.g. directional/track "
            "pin or upstream OSM verification of `way 350355790`), and/or",
            "   - the Session 2 engine infeasibility guard (flag & fall back to `trapezoid_v1` / "
            "relax OSM cap whenever OSM *taspat* makes the scheduled duration infeasible)?",
            "",
            "## 4. Segments with Lowest OSM `maxspeed` Coverage (Top 15)",
            "",
            "| Segment | Length (m) | Tagged (m) | Untagged (m) | Coverage |",
            "|---|---:|---:|---:|---:|",
        ]
    )
    for row in report["lowest_coverage_segments_top15"]:
        lines.append(
            f"| `{row['pair']}` | {row['length_m']:,.1f} | {row['tagged_m']:,.1f} | "
            f"{row['untagged_m']:,.1f} | {row['coverage_pct']:.2f}% |"
        )

    if conflicts_report is not None:
        cs = conflicts_report["summary"]
        res = cs["by_resolution"]
        lines.extend(
            [
                "",
                "## 5. Session 2 Engine Conflict Audit (`T_min > D` under `trapezoid_taspat_v2`)",
                "",
                "Full per-leg dump: `data/review/taspat_conflicts.json` "
                "(evaluated across all complete/complete_estimated trips including fakultatif).",
                "",
                "| Metric | Value |",
                "|---|---:|",
                f"| Total timed legs evaluated | {cs['total_legs_evaluated']:,} |",
                f"| Feasible legs (`T_min <= D`) | {cs['feasible_legs']:,} |",
                f"| **Conflict legs (`T_min > D`)** | "
                f"**{cs['conflict_legs']:,}** ({cs['conflict_pct']:.2f}%) |",
                f"| Resolved via floor relaxation | {res.get('floor_relaxation', 0):,} |",
                "| Resolved via `trapezoid_v1` fallback | "
                f"{res.get('fallback_trapezoid_v1', 0):,} |",
                f"| Unique conflicting leg pairs (`from -> to`) | "
                f"{cs['unique_conflict_leg_pairs']:,} |",
                f"| Conflict legs traversing `service=crossover` | "
                f"{cs['conflicts_with_crossover']:,} |",
                f"| Conflict legs traversing `service=siding` | {cs['conflicts_with_siding']:,} |",
                f"| Conflict legs traversing `crossover` OR `siding` | "
                f"{cs['conflicts_with_crossover_or_siding']:,} |",
                f"| Conflict legs on `mainline` only | {cs['conflicts_mainline_only']:,} |",
                "",
                "### Conflicting Leg Corridors (Top 30 by affected legs)",
                "",
                "| Leg (`from -> to`) | Legs | Floor relax | v1 fallback | Max excess (s) "
                "| Min OSM | Gapeka max | Crossover | Siding | Sample trains |",
                "|---|---:|---:|---:|---:|---:|---:|---|---|---|",
            ]
        )
        for row in conflicts_report["by_corridor"][:30]:
            min_osm = "null" if row["min_osm_kmh"] is None else f"{row['min_osm_kmh']:.0f}"
            gap_max = "null" if row["gapeka_max_kmh"] is None else f"{row['gapeka_max_kmh']:.0f}"
            cx = "yes" if row["has_crossover"] else "no"
            sd = "yes" if row["has_siding"] else "no"
            trains = ", ".join(row["sample_trains"])
            lines.append(
                f"| `{row['leg_pair']}` | {row['conflict_legs']} | "
                f"{row.get('floor_relaxation', 0)} | {row.get('fallback_trapezoid_v1', 0)} | "
                f"{row['max_excess_s']:.1f} | {min_osm} | {gap_max} | {cx} | {sd} | {trains} |"
            )

        lines.extend(
            [
                "",
                "### Applied `taspat_overrides.yaml` Decisions",
                "",
            ]
        )
        overrides_applied = report.get("taspat_overrides_applied") or []
        if overrides_applied:
            lines.extend(
                [
                    "| OSM Way ID | OSM raw | Override (km/h) "
                    "| Edges updated | Decided by | Date |",
                    "|---:|---|---:|---:|---|---|",
                ]
            )
            for ov in overrides_applied:
                lines.append(
                    f"| `{ov['way_id']}` | `{ov['osm_raw_maxspeed']}` | "
                    f"{ov['maxspeed_kmh']} | {ov['directed_edges_updated']} | "
                    f"`{ov['decided_by']}` | {ov['date']} |"
                )
        else:
            lines.append("None.")

    if anomalies_report is not None:
        asum = anomalies_report["summary"]
        lines.extend(
            [
                "",
                "## 6. Java-Wide Asymmetric Double-Track OSM Anomaly Scan (Report Only)",
                "",
                "Full candidate dump: `data/review/taspat_osm_anomalies.json` "
                "(opposing right-hand double-track corridors where parallel track "
                f"`maxspeed` differs by >= {asum['min_delta_kmh']:.0f} km/h AND triggers "
                "`taspat_conflict = true`; **nothing is auto-overridden**).",
                "",
                "| Metric | Value |",
                "|---|---:|",
                "| Double-track conflict corridors scanned | "
                f"{asum['double_track_conflict_corridors_scanned']} |",
                "| Way-level asymmetric candidates (>= 40 km/h delta) | "
                f"{asum['way_anomaly_candidates']} |",
                f"| Unique candidate OSM ways | {asum['unique_candidate_way_ids']} |",
                f"| Affected conflict legs across candidates | {asum['affected_conflict_legs']} |",
                "",
            ]
        )
        candidates = anomalies_report.get("candidates") or []
        if candidates:
            lines.extend(
                [
                    "| Corridor (`from -> to`) | OSM Way ID | Service | Way `maxspeed` "
                    "| Parallel `maxspeed` | Delta | Used length (m) | Conflict legs "
                    "| Sample trains |",
                    "|---|---:|---|---:|---:|---:|---:|---:|---|",
                ]
            )
            for row in candidates:
                trains = ", ".join(row["sample_trains"])
                lines.append(
                    f"| `{row['segment_pair']}` | `{row['way_id']}` | `{row['service']}` | "
                    f"{row['maxspeed_kmh']:.0f} | {row['parallel_maxspeed_kmh']:.0f} | "
                    f"+{row['delta_kmh']:.0f} | {row['used_length_m']:,.1f} | "
                    f"{row['conflict_legs_count']} | {trains} |"
                )
        else:
            lines.append(
                "No remaining unresolved double-track corridors meet the "
                ">= 40 km/h parallel-track mismatch + `taspat_conflict = true` criteria."
            )

    lines.append("")
    return "\n".join(lines)


def build_conflict_audit(segments_payload: dict) -> dict:
    """Audit EVERY timed leg where ``T_min > D`` under ``trapezoid_taspat_v2``."""
    snapshot = load_snapshot()
    policy = Policy(
        motion_model=MOTION_MODEL_V2,
        show_fakultatif=True,
        geometry_policy="allow_fallback",
    )
    seg_meta: dict[tuple[str, str], dict] = {}
    for seg in segments_payload["segments"]:
        seg_meta[(seg["from_code"], seg["to_code"])] = seg

    total_legs = 0
    feasible_legs = 0
    conflicts: list[dict] = []
    by_resolution: Counter[str] = Counter()
    by_service_class: Counter[str] = Counter()
    corridor_agg: dict[tuple[str, str], dict] = {}

    for trip in snapshot.trips:
        # Precompute segment offsets along this trip to map legs -> crossed segments.
        seg_spans: list[tuple[float, float, str, str]] = []
        offset = 0.0
        for seg in trip.segments:
            seg_spans.append((offset, offset + seg.length_m, seg.from_code, seg.to_code))
            offset += seg.length_m

        for leg, a, b in _legs(trip, policy):
            if not isinstance(leg, TaspatLeg):
                continue
            total_legs += 1
            by_resolution[leg.resolution] += 1
            if not leg.taspat_conflict:
                feasible_legs += 1
                continue

            by_service_class[trip.service_class] += 1
            crossed: list[str] = []
            has_crossover = False
            has_siding = False
            has_spur = False
            max_special_share = 0.0
            min_osm: float | None = None
            gapeka_caps: list[float] = []

            for s0, s1, fc, tc in seg_spans:
                if s1 <= leg.s_i + 1e-6 or s0 >= leg.s_j - 1e-6:
                    continue
                meta = seg_meta.get((fc, tc)) or seg_meta.get((tc, fc))
                if meta:
                    canonical = f"{meta['from_code']}->{meta['to_code']}"
                    if canonical not in crossed:
                        crossed.append(canonical)
                    sc = meta.get("service_counts") or {}
                    if sc.get("crossover", 0) > 0:
                        has_crossover = True
                    if sc.get("siding", 0) > 0:
                        has_siding = True
                    if sc.get("spur", 0) > 0:
                        has_spur = True
                    max_special_share = max(
                        max_special_share, float(meta.get("special_service_share") or 0.0)
                    )
                    for _end_s, spd in meta.get("speed_profile") or []:
                        if spd is not None:
                            min_osm = spd if min_osm is None else min(min_osm, float(spd))

            for wp in trip.waypoints:
                if a.seq <= wp.seq < b.seq and wp.max_speed_kmh is not None:
                    gapeka_caps.append(wp.max_speed_kmh)

            duration_s = round(leg.duration, 1)
            t_min_s = round(leg.t_min_s, 1)
            excess_s = round(leg.t_min_s - leg.duration, 1)
            item = {
                "trip_id": trip.trip_id,
                "train_no": trip.train_no,
                "book": trip.book,
                "service_class": trip.service_class,
                "from_code": a.station_code,
                "to_code": b.station_code,
                "seq_from": a.seq,
                "seq_to": b.seq,
                "length_m": round(leg.length, 1),
                "duration_s": duration_s,
                "t_min_s": t_min_s,
                "excess_s": excess_s,
                "implied_avg_kmh": round((leg.length / 1000.0) / (leg.duration / 3600.0), 1),
                "resolution": leg.resolution,
                "relaxed_floor_kmh": (
                    None if leg.relaxed_floor_kmh is None else round(leg.relaxed_floor_kmh, 1)
                ),
                "gapeka_max_kmh": max(gapeka_caps) if gapeka_caps else None,
                "min_osm_kmh": min_osm,
                "segments_crossed": crossed,
                "has_crossover": has_crossover,
                "has_siding": has_siding,
                "has_spur": has_spur,
                "has_crossover_or_siding": has_crossover or has_siding,
                "max_special_service_share": round(max_special_share, 4),
            }
            conflicts.append(item)

            key = (a.station_code, b.station_code)
            agg = corridor_agg.get(key)
            if agg is None:
                agg = {
                    "leg_pair": f"{a.station_code}->{b.station_code}",
                    "conflict_legs": 0,
                    "floor_relaxation": 0,
                    "fallback_trapezoid_v1": 0,
                    "max_excess_s": excess_s,
                    "min_osm_kmh": min_osm,
                    "gapeka_max_kmh": item["gapeka_max_kmh"],
                    "has_crossover": has_crossover,
                    "has_siding": has_siding,
                    "has_crossover_or_siding": has_crossover or has_siding,
                    "segments_crossed": crossed,
                    "sample_trains": [],
                }
                corridor_agg[key] = agg
            agg["conflict_legs"] += 1
            agg[leg.resolution] = agg.get(leg.resolution, 0) + 1
            agg["max_excess_s"] = max(agg["max_excess_s"], excess_s)
            if len(agg["sample_trains"]) < 5 and trip.train_no not in agg["sample_trains"]:
                agg["sample_trains"].append(trip.train_no)

    conflicts.sort(key=lambda r: (-r["excess_s"], r["trip_id"], r["seq_from"]))
    corridors = sorted(
        corridor_agg.values(), key=lambda r: (-r["conflict_legs"], -r["max_excess_s"])
    )

    crossover_count = sum(1 for c in conflicts if c["has_crossover"])
    siding_count = sum(1 for c in conflicts if c["has_siding"])
    either_count = sum(1 for c in conflicts if c["has_crossover_or_siding"])
    neither_count = len(conflicts) - either_count

    return {
        "policy": policy.as_dict(),
        "snapshot_content_hash": snapshot.content_hash,
        "config_hash": config_tracking.config_hash(),
        "summary": {
            "total_legs_evaluated": total_legs,
            "feasible_legs": feasible_legs,
            "conflict_legs": len(conflicts),
            "conflict_pct": round(len(conflicts) / total_legs * 100.0, 2) if total_legs else 0.0,
            "by_resolution": dict(sorted(by_resolution.items())),
            "by_service_class": dict(sorted(by_service_class.items())),
            "unique_conflict_leg_pairs": len(corridors),
            "conflicts_with_crossover": crossover_count,
            "conflicts_with_siding": siding_count,
            "conflicts_with_crossover_or_siding": either_count,
            "conflicts_mainline_only": neither_count,
            "corridors_with_crossover": sum(1 for r in corridors if r["has_crossover"]),
            "corridors_with_siding": sum(1 for r in corridors if r["has_siding"]),
            "corridors_with_crossover_or_siding": sum(
                1 for r in corridors if r["has_crossover_or_siding"]
            ),
            "corridors_mainline_only": sum(
                1 for r in corridors if not r["has_crossover_or_siding"]
            ),
        },
        "by_corridor": corridors,
        "conflicts": conflicts,
    }


def build_asymmetric_anomalies(
    graph_payload: dict,
    segments_payload: dict,
    conflicts_report: dict,
    prepared: tuple[dict, RailGraph, dict[str, object], dict, list[dict], list[dict]],
    min_delta_kmh: float = 40.0,
) -> dict:
    """Scan Java-wide double-track corridors for >=40 km/h opposing maxspeed mismatches.

    Report only — never auto-overrides any OSM tag. Checks every double-track
    corridor where opposing right-hand tracks have distinct physical geometry,
    at least one leg triggers ``taspat_conflict = true``, and a traversed way
    along the conflicting direction is >= ``min_delta_kmh`` slower than its
    parallel opposing mainline track.
    """
    cfg, graph, snaps, _pin_index, _overrides_applied, _overrides_missing = prepared
    ways_by_id = {w["id"]: w for w in graph_payload["ways"]}
    seg_by_pair: dict[tuple[str, str], dict] = {
        (s["from_code"], s["to_code"]): s for s in segments_payload["segments"]
    }

    # Group conflict legs by every directed segment crossed.
    conflicts_by_seg: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for item in conflicts_report["conflicts"]:
        for seg_str in item.get("segments_crossed") or []:
            if "->" not in seg_str:
                continue
            fc, tc = seg_str.split("->", 1)
            conflicts_by_seg[(fc, tc)].append(item)

    # Spatial grid over all undirected mainline edges (way_id != 0) for parallel track lookup.
    min_lat_m = float(cfg.get("rht_min_lateral_m", 2.5))
    max_lat_m = float(cfg.get("rht_max_lateral_m", 20.0))
    max_bearing_deg = float(cfg.get("rht_max_bearing_deg", 20.0))
    cos_thresh = math.cos(math.radians(max_bearing_deg))
    deg_lat_m = EARTH_RADIUS_M * math.pi / 180.0
    cell = 0.0005
    pad_deg = max(0.00025, (max_lat_m + 5.0) / deg_lat_m)

    mainline_edges: list[tuple[float, float, float, float, int, int, int]] = []
    seen_undir: set[tuple[int, int]] = set()
    grid: dict[tuple[int, int], list[int]] = defaultdict(list)
    for u in sorted(graph.adjacency):
        for edge in graph.adjacency[u]:
            if edge.way_id == 0:
                continue
            if graph.service_of_edge.get((u, edge.b)) != "mainline":
                continue
            key = (u, edge.b) if u < edge.b else (edge.b, u)
            if key in seen_undir:
                continue
            seen_undir.add(key)
            lat1, lon1 = graph.coords[key[0]]
            lat2, lon2 = graph.coords[key[1]]
            idx = len(mainline_edges)
            mainline_edges.append((lat1, lon1, lat2, lon2, key[0], key[1], edge.way_id))
            min_i = int(math.floor((min(lat1, lat2) - pad_deg) / cell))
            max_i = int(math.floor((max(lat1, lat2) + pad_deg) / cell))
            min_j = int(math.floor((min(lon1, lon2) - pad_deg) / cell))
            max_j = int(math.floor((max(lon1, lon2) + pad_deg) / cell))
            for gi in range(min_i, max_i + 1):
                for gj in range(min_j, max_j + 1):
                    grid[(gi, gj)].append(idx)

    costs = routing_costs(cfg)
    sb_pen = float(cfg.get("switchback_penalty_m", 300.0))
    sb_ang = float(cfg.get("switchback_angle_deg", 120.0))

    corridors_scanned = 0
    candidates: list[dict] = []
    affected_conflict_ids: set[tuple[str, int, int]] = set()

    for (fc, tc), seg_conflicts in sorted(conflicts_by_seg.items()):
        seg = seg_by_pair.get((fc, tc))
        opp = seg_by_pair.get((tc, fc))
        if not seg or not opp:
            continue
        if seg.get("quality") not in ROUTED_QUALITIES or opp.get("quality") not in ROUTED_QUALITIES:
            continue
        coords_fwd = (seg.get("geometry") or {}).get("coordinates") or []
        coords_opp = (opp.get("geometry") or {}).get("coordinates") or []
        if not coords_fwd or not coords_opp or coords_fwd == list(reversed(coords_opp)):
            continue

        snap_a, snap_b = snaps.get(fc), snaps.get(tc)
        if not snap_a or not snap_b or snap_a.node_id is None or snap_b.node_id is None:
            continue
        route = shortest_path(
            graph,
            snap_a.node_id,
            snap_b.node_id,
            costs=costs,
            switchback_penalty_m=sb_pen,
            switchback_angle_deg=sb_ang,
        )
        if route is None:
            continue
        corridors_scanned += 1
        _rlen, path = route
        opp_way_ids = set(opp.get("source_way_ids") or [])

        way_stats: dict[int, dict] = {}
        for u, v in zip(path, path[1:], strict=False):
            wid = graph.way_of_edge.get((u, v), 0)
            if wid == 0:
                continue
            elen = graph.edge_length(u, v)
            spd = graph.maxspeed_of_edge.get((u, v))
            svc = graph.service_of_edge.get((u, v), "mainline")
            st = way_stats.get(wid)
            if st is None:
                wmeta = ways_by_id.get(wid, {})
                st = {
                    "way_id": wid,
                    "way_name": wmeta.get("name"),
                    "service": svc,
                    "osm_raw_maxspeed": wmeta.get("maxspeed"),
                    "maxspeed_kmh": float(spd) if spd is not None else None,
                    "used_length_m": 0.0,
                    "matched_parallel_length_m": 0.0,
                    "parallel_way_ids": set(),
                    "parallel_speeds": set(),
                    "on_opposing_routed_segment": False,
                }
                way_stats[wid] = st
            st["used_length_m"] += elen
            if spd is None:
                continue
            spd_f = float(spd)
            if st["maxspeed_kmh"] is None or spd_f < st["maxspeed_kmh"]:
                st["maxspeed_kmh"] = spd_f

            lat1, lon1 = graph.coords[u]
            lat2, lon2 = graph.coords[v]
            mlat = 0.5 * (lat1 + lat2)
            mlon = 0.5 * (lon1 + lon2)
            deg_lon_m = deg_lat_m * math.cos(math.radians(mlat))
            dx = (lon2 - lon1) * deg_lon_m
            dy = (lat2 - lat1) * deg_lat_m
            seg_len = math.hypot(dx, dy)
            if seg_len < 1e-6:
                continue
            tx, ty = dx / seg_len, dy / seg_len

            gi = int(math.floor(mlat / cell))
            gj = int(math.floor(mlon / cell))
            opp_matches: list[tuple[int, float, bool]] = []
            for cidx in grid.get((gi, gj), ()):
                clat1, clon1, clat2, clon2, cu, cv, cwid = mainline_edges[cidx]
                if cwid == wid or cu in (u, v) or cv in (u, v):
                    continue
                cdx = (clon2 - clon1) * deg_lon_m
                cdy = (clat2 - clat1) * deg_lat_m
                clen = math.hypot(cdx, cdy)
                if clen < 1e-6:
                    continue
                ctx, cty = cdx / clen, cdy / clen
                dot = tx * ctx + ty * cty
                if abs(dot) < cos_thresh:
                    continue
                ax = (clon1 - mlon) * deg_lon_m
                ay = (clat1 - mlat) * deg_lat_m
                proj_s = (-ax * ctx) + (-ay * cty)
                if proj_s < -1e-6 or proj_s > clen + 1e-6:
                    continue
                proj_s = max(0.0, min(clen, proj_s))
                px = ax + proj_s * ctx
                py = ay + proj_s * cty
                dist = math.hypot(px, py)
                if dist < min_lat_m or dist > max_lat_m:
                    continue
                # Opposing direction along parallel edge (cu -> cv when dot < 0, else cv -> cu).
                opp_edge = (cu, cv) if dot < 0 else (cv, cu)
                opp_spd = graph.maxspeed_of_edge.get(opp_edge)
                if opp_spd is None:
                    continue
                opp_matches.append((cwid, float(opp_spd), cwid in opp_way_ids))

            # Prefer parallel ways actually traversed by the opposing routed segment (B -> A).
            preferred = [m for m in opp_matches if m[2]] or opp_matches
            qualifying = [m for m in preferred if m[1] - spd_f >= min_delta_kmh]
            if qualifying:
                st["matched_parallel_length_m"] += elen
                for cwid, opp_spd, in_opp in qualifying:
                    st["parallel_way_ids"].add(cwid)
                    st["parallel_speeds"].add(opp_spd)
                    if in_opp:
                        st["on_opposing_routed_segment"] = True

        res_counts = Counter(c["resolution"] for c in seg_conflicts)
        gapeka_caps = [c["gapeka_max_kmh"] for c in seg_conflicts if c["gapeka_max_kmh"]]
        sample_trains: list[str] = []
        for c in seg_conflicts:
            if c["train_no"] not in sample_trains and len(sample_trains) < 5:
                sample_trains.append(c["train_no"])

        for st in way_stats.values():
            if st["matched_parallel_length_m"] <= 0 or st["maxspeed_kmh"] is None:
                continue
            par_max = max(st["parallel_speeds"])
            for c in seg_conflicts:
                affected_conflict_ids.add((c["trip_id"], c["seq_from"], c["seq_to"]))
            candidates.append(
                {
                    "segment_pair": f"{fc}->{tc}",
                    "opposing_pair": f"{tc}->{fc}",
                    "way_id": st["way_id"],
                    "way_name": st["way_name"],
                    "service": st["service"],
                    "osm_raw_maxspeed": st["osm_raw_maxspeed"],
                    "maxspeed_kmh": st["maxspeed_kmh"],
                    "parallel_way_ids": sorted(st["parallel_way_ids"]),
                    "parallel_maxspeed_kmh": par_max,
                    "parallel_speeds_kmh": sorted(st["parallel_speeds"]),
                    "delta_kmh": round(par_max - st["maxspeed_kmh"], 1),
                    "used_length_m": round(st["used_length_m"], 1),
                    "matched_parallel_length_m": round(st["matched_parallel_length_m"], 1),
                    "on_opposing_routed_segment": st["on_opposing_routed_segment"],
                    "conflict_legs_count": len(seg_conflicts),
                    "by_resolution": dict(sorted(res_counts.items())),
                    "gapeka_max_kmh": max(gapeka_caps) if gapeka_caps else None,
                    "sample_trains": sample_trains,
                    "osm_history_url": f"https://www.openstreetmap.org/way/{st['way_id']}/history",
                }
            )

    candidates.sort(
        key=lambda r: (
            -r["conflict_legs_count"],
            -r["delta_kmh"],
            -r["used_length_m"],
            r["segment_pair"],
            r["way_id"],
        )
    )
    return {
        "config_hash": config_tracking.config_hash(),
        "segments_content_hash": segments_payload.get("content_hash"),
        "summary": {
            "min_delta_kmh": min_delta_kmh,
            "double_track_conflict_corridors_scanned": corridors_scanned,
            "way_anomaly_candidates": len(candidates),
            "unique_candidate_way_ids": len({c["way_id"] for c in candidates}),
            "affected_conflict_legs": len(affected_conflict_ids),
        },
        "candidates": candidates,
    }


def main() -> int:
    prepared = _prepare_routed_graph()
    graph_payload = json.loads(GRAPH_JSON.read_text(encoding="utf-8"))
    segments_payload = json.loads(SEGMENTS_JSON.read_text(encoding="utf-8"))
    report = build_audit(prepared=prepared)
    conflicts_report = build_conflict_audit(segments_payload)
    anomalies_report = build_asymmetric_anomalies(
        graph_payload, segments_payload, conflicts_report, prepared=prepared
    )

    REPORT_JSON.parent.mkdir(parents=True, exist_ok=True)
    REPORT_JSON.write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    CONFLICTS_JSON.write_text(
        json.dumps(conflicts_report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    ANOMALIES_JSON.write_text(
        json.dumps(anomalies_report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    REPORT_MD.parent.mkdir(parents=True, exist_ok=True)
    REPORT_MD.write_text(
        render_markdown(report, conflicts_report, anomalies_report), encoding="utf-8"
    )

    cov = report["routed_length_coverage"]
    csum = conflicts_report["summary"]
    asum = anomalies_report["summary"]
    print(f"wrote {REPORT_JSON}, {CONFLICTS_JSON}, {ANOMALIES_JSON}, and {REPORT_MD}")
    print(
        f"routed: {cov['total_routed_km']:.2f} km | "
        f"with maxspeed: {cov['with_maxspeed_km']:.2f} km ({cov['with_maxspeed_pct']:.2f}%) | "
        f"without: {cov['without_maxspeed_km']:.2f} km ({cov['without_maxspeed_pct']:.2f}%)"
    )
    print(
        f"conflicts: {csum['conflict_legs']}/{csum['total_legs_evaluated']} legs "
        f"({csum['conflict_pct']:.2f}%), {csum['unique_conflict_leg_pairs']} unique pairs, "
        f"crossover/siding: {csum['conflicts_with_crossover_or_siding']}"
    )
    print(
        f"asymmetric_osm_anomalies: {asum['way_anomaly_candidates']} candidate(s) "
        f"across {asum['unique_candidate_way_ids']} unique way(s), "
        f"affecting {asum['affected_conflict_legs']} conflict leg(s)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
