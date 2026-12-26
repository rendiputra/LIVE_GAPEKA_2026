"""B1: export the schedule for the static web app.

Writes ``web/public/data/`` (gitignored) with a compact, deterministic payload:

- ``manifest.json``  — version, effective date, policy defaults, counts, attribution
- ``stations.json``  — code, official name, lat, lon
- ``segments.json``  — unique polylines, polyline-encoded at precision 6, length_m
- ``trips.json``     — columnar integer arrays per trip, referring to segment ids

No timestamps, no Python object ids, sorted everywhere: two runs produce
byte-identical files. Files also carry a content-hashed alias so a browser can
cache-bust without a build step.

Trips with ``has_unmeasured`` are never exported. Fakultatif trips ARE exported
and flagged ``hidden_by_default`` so the UI can show them behind a toggle.

Usage:
    python -m pipeline.export_web
"""

from __future__ import annotations

import gzip
import hashlib
import json
import sqlite3
from pathlib import Path

from engine.model import MOTION_MODEL_V1, MOTION_MODEL_V2, Policy
from engine.snapshot import load
from pipeline import station_aliases

OUT = Path("web/public/data")
DB = Path("data/gapeka.db")
REVIEW_DIR = Path("data/review")
SCHEMA_VERSION = 1
POLYLINE_PRECISION = 6

# `web` is the Phase 6 baseline (unchanged bytes). `frontend` is the ADR 002
# amendment (2026-11-23): the new UI shows no preview banner, so the string is
# not shipped to it at all. Only the manifest's attribution differs; the data
# files and the content hash are identical.
VARIANTS = ("web", "frontend")

STOP_TYPES = ("stop", "pass", "unknown_untimed")
CLASSES = ("reguler", "fakultatif", "unknown")

FLAG_COARSE = 1
FLAG_BYPASSED = 2
FLAG_STRAIGHT_LINE = 4


def _seconds(value: str | None) -> int | None:
    """'HH:MM:SS' -> seconds of day."""
    if not value:
        return None
    parts = value.split(":")
    if len(parts) != 3:
        return None
    try:
        hours, minutes, seconds = (int(part) for part in parts)
    except ValueError:
        return None
    return hours * 3600 + minutes * 60 + seconds


def encode_polyline(points: list[tuple[float, float]], precision: int = POLYLINE_PRECISION) -> str:
    """Google polyline encoding, scaled to ``precision`` decimal places."""
    factor = 10**precision
    last_lat = last_lon = 0
    out: list[str] = []

    def encode_value(value: int) -> str:
        value = ~(value << 1) if value < 0 else (value << 1)
        chunks = []
        while value >= 0x20:
            chunks.append(chr((0x20 | (value & 0x1F)) + 63))
            value >>= 5
        chunks.append(chr(value + 63))
        return "".join(chunks)

    for lat, lon in points:
        ilat = round(lat * factor)
        ilon = round(lon * factor)
        out.append(encode_value(ilat - last_lat))
        out.append(encode_value(ilon - last_lon))
        last_lat, last_lon = ilat, ilon
    return "".join(out)


def _parse_max_speed(raw: str | None) -> int | float:
    """Parse printed Gapeka Kecepatan Maksimum to km/h, or -1 when unconstrained."""
    if raw is None:
        return -1
    text = str(raw).strip()
    if not text or text == "-":
        return -1
    try:
        value = float(text)
    except ValueError:
        return -1
    if value <= 0:
        return -1
    return int(value) if value.is_integer() else round(value, 3)


def _read_stop_rows() -> dict[str, list[dict]]:
    """Every printed row per trip, including the ones the bypass skipped.

    T4: a station without a coordinate (STM, TPR, CIK) is bypassed for geometry,
    but it is still a row in the PDF and must appear in the UI stop list. The
    bypassed rows carry ``bypassed = 1`` and inherit the previous known distance.
    """
    connection = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        rows = connection.execute(
            "SELECT trip_id, seq, station_code, arrive, depart, arrive_day_offset,"
            " depart_day_offset, stop_type, time_source, speed_raw FROM stop_times"
            " ORDER BY trip_id, seq"
        ).fetchall()
        bypassed = {
            (row[0], row[1])
            for row in connection.execute("SELECT trip_id, seq FROM trip_waypoint_estimates")
        }
    finally:
        connection.close()

    out: dict[str, list[dict]] = {}
    for (
        trip_id,
        seq,
        code,
        arrive,
        depart,
        arrive_offset,
        depart_offset,
        stop_type,
        time_source,
        speed_raw,
    ) in rows:
        out.setdefault(trip_id, []).append(
            {
                "seq": seq,
                "code": code,
                "arrive": arrive,
                "depart": depart,
                "arrive_offset": arrive_offset,
                "depart_offset": depart_offset,
                "stop_type": stop_type,
                "time_source": time_source,
                "max_speed": _parse_max_speed(speed_raw),
                "bypassed": 1 if (trip_id, seq) in bypassed else 0,
            }
        )
    return out


def _read_stations() -> dict[str, dict]:
    connection = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        rows = connection.execute(
            "SELECT code, name, official_name, lat, lon FROM stations"
        ).fetchall()
    finally:
        connection.close()
    aliases = station_aliases.load()
    out = {}
    for code, name, official, lat, lon in rows:
        entry = aliases.get(code, {})
        out[code] = {
            "code": code,
            "official_name": official or entry.get("official_name") or name,
            "disambiguator": entry.get("disambiguator"),
            "lat": lat,
            "lon": lon,
        }
    return out


def build_payload() -> dict:
    snapshot = load()
    # The export is policy-independent: it contains every showable trip and lets
    # the UI apply `hidden_by_default`. No Policy is used here on purpose.
    stations = _read_stations()
    by_code = {code: index for index, code in enumerate(sorted(stations))}
    all_stop_rows = _read_stop_rows()

    # --- deduplicated directed segments (ADR 016) --------------------------
    # Single-track pairs whose A->B and B->A geometries are exact reverses and
    # whose edge speed limits are symmetric export ONCE (in lexicographic
    # from < to order) with reversed=1 on the opposing trip, preserving F1
    # compactness and 100% compatibility with frozen `web/`.
    # Double-track pairs (different polylines or asymmetric directed speeds)
    # export BOTH directed records with reversed=0 on each direction.
    raw_records = json.loads((Path("data/parsed") / "segments.json").read_text(encoding="utf-8"))[
        "segments"
    ]
    by_directed: dict[tuple[str, str], dict] = {
        (record["from_code"], record["to_code"]): record for record in raw_records
    }

    def _is_identical_single_track(a: str, b: str) -> bool:
        ab = by_directed.get((a, b))
        ba = by_directed.get((b, a))
        if ab is None or ba is None:
            return False
        if ab.get("speed_profile_rev") is not None or ba.get("speed_profile_rev") is not None:
            return False
        ab_coords = (ab.get("geometry") or {}).get("coordinates") or []
        ba_coords = (ba.get("geometry") or {}).get("coordinates") or []
        return bool(ab_coords) and ab_coords == list(reversed(ba_coords))

    segment_index: dict[tuple[str, tuple[str, str]], int] = {}
    segments: list[dict] = []
    dedup_single_pairs: set[tuple[str, str]] = set()
    dedup_double_pairs: set[tuple[str, str]] = set()
    dedup_oneway_pairs: set[tuple[str, str]] = set()

    def _append_segment_record(record: dict, include_rev: bool) -> int:
        points = [
            (coordinate[1], coordinate[0])
            for coordinate in (record.get("geometry") or {}).get("coordinates", [])
        ]
        sid = len(segments)
        seg_entry: dict = {
            "from": record["from_code"],
            "to": record["to_code"],
            "length_m": round(float(record["length_m"]), 1),
            "quality": record["quality"],
            "polyline": encode_polyline(points),
            "points": len(points),
            "speed_profile": record.get("speed_profile"),
        }
        if include_rev and record.get("speed_profile_rev") is not None:
            seg_entry["speed_profile_rev"] = record["speed_profile_rev"]
        segments.append(seg_entry)
        return sid

    def segment_id(segment) -> tuple[int, int]:
        a, b = segment.from_code, segment.to_code
        undir = (a, b) if a < b else (b, a)

        if _is_identical_single_track(a, b):
            # Identical single-track reverse pair: export once in canonical a < b order.
            dedup_single_pairs.add(undir)
            key = ("undir", undir)
            if key not in segment_index:
                segment_index[key] = _append_segment_record(by_directed[undir], include_rev=False)
            reversed_flag = 0 if (a, b) == undir else 1
            return segment_index[key], reversed_flag

        if (a, b) in by_directed:
            # Distinct double-track direction, asymmetric single-track, or one-way-only.
            if (b, a) in by_directed:
                dedup_double_pairs.add(undir)
            else:
                dedup_oneway_pairs.add(undir)
            key = ("dir", (a, b))
            if key not in segment_index:
                segment_index[key] = _append_segment_record(by_directed[(a, b)], include_rev=False)
            return segment_index[key], 0

        if (b, a) in by_directed:
            # Legacy undirected fallback (only when data/parsed/segments.json is undirected).
            dedup_single_pairs.add(undir)
            key = ("undir", (b, a))
            if key not in segment_index:
                segment_index[key] = _append_segment_record(by_directed[(b, a)], include_rev=True)
            return segment_index[key], 1

        raise ValueError(f"no routed segment for {a}->{b}")

    trips: list[dict] = []
    for trip in snapshot.trips:
        if trip.geometry_status not in ("complete", "complete_estimated"):
            continue  # never export has_unmeasured / has_fallback

        segment_ids: list[int] = []
        reversed_flags: list[int] = []
        for segment in trip.segments:
            sid, reversed_flag = segment_id(segment)
            segment_ids.append(sid)
            reversed_flags.append(reversed_flag)

        flags = 0
        if trip.has_untimed_markers:
            flags |= FLAG_COARSE
        if trip.has_bypassed_waypoints:
            flags |= FLAG_BYPASSED
        if trip.has_straight_line_segment:
            flags |= FLAG_STRAIGHT_LINE

        # Waypoints come from the DB rows so bypassed stations are still listed.
        distance_by_seq = {w.seq: w.s_m for w in trip.waypoints}
        rows = {
            "code": [],
            "s_m": [],
            "arrive": [],
            "depart": [],
            "stop_type": [],
            "bypassed": [],
            "max_speed": [],
        }
        last_distance = 0.0
        trip_stops = all_stop_rows.get(trip.trip_id, [])
        for index, stop in enumerate(trip_stops):
            distance = distance_by_seq.get(stop["seq"])
            if distance is None:
                # Bypassed: no distance of its own, so it sits where the last
                # known point was. The flag tells the UI it is an estimate.
                distance = last_distance
            else:
                last_distance = distance
            arrive_sod = None if stop["arrive"] is None else _seconds(stop["arrive"])
            depart_sod = None if stop["depart"] is None else _seconds(stop["depart"])
            # Mirror engine/snapshot.py exactly: the first row has arrive=depart,
            # the last has depart=arrive, and a pass row with only one time shares
            # it. Without this the TypeScript port sees a different timetable.
            if arrive_sod is None and depart_sod is not None and index == 0:
                arrive_sod = depart_sod
            if depart_sod is None and arrive_sod is not None and index == len(trip_stops) - 1:
                depart_sod = arrive_sod
            if stop["stop_type"] == "pass" and arrive_sod is None:
                arrive_sod = depart_sod
            arrive_abs = (
                None if arrive_sod is None else arrive_sod + 86400 * int(stop["arrive_offset"] or 0)
            )
            depart_abs = (
                None if depart_sod is None else depart_sod + 86400 * int(stop["depart_offset"] or 0)
            )
            rows["code"].append(by_code.get(stop["code"], -1))
            rows["s_m"].append(round(distance, 1))
            rows["arrive"].append(-1 if arrive_abs is None else int(arrive_abs))
            rows["depart"].append(-1 if depart_abs is None else int(depart_abs))
            rows["stop_type"].append(
                STOP_TYPES.index(stop["stop_type"]) if stop["stop_type"] in STOP_TYPES else 0
            )
            rows["bypassed"].append(int(stop["bypassed"]))
            rows["max_speed"].append(stop["max_speed"])

        trips.append(
            {
                "trip_id": trip.trip_id,
                "train_no": trip.train_no,
                "name": trip.name or "",
                "relation": "",
                "service_class": trip.service_class if trip.service_class in CLASSES else "unknown",
                "status": trip.geometry_status,
                "flags": flags,
                "hidden_by_default": trip.service_class != "reguler",
                "first_s": int(trip.first_abs),
                "last_s": int(trip.last_abs),
                "length_m": round(trip.total_length_m, 1),
                "segment_ids": segment_ids,
                "reversed": reversed_flags,
                "waypoints": rows,
            }
        )

    # relation comes from the DB (trips.relation), so the panel can show it.
    connection = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        relations = {
            row[0]: row[1] for row in connection.execute("SELECT trip_id, relation FROM trips")
        }
        # F2: the train's NAME lives in `trains.name`. The old fallback wrote
        # `train_no` into `name`, so every trip rendered as "KA 50 - 50".
        train_names = {
            row[0]: (row[1] or "").strip()
            for row in connection.execute("SELECT train_no, name FROM trains")
        }
    finally:
        connection.close()
    for trip in trips:
        trip["relation"] = relations.get(trip["trip_id"], "") or ""
        if not trip["name"].strip():
            # Empty means the PDF printed no name; the UI then shows "KA <no>"
            # once, never the number twice.
            trip["name"] = train_names.get(trip["train_no"], "")

    return {
        "stations": stations,
        "segments": segments,
        "trips": trips,
        "snapshot": snapshot,
        "export_dedup": {
            "db_directed_segments": len(by_directed),
            "exported_segments": len(segments),
            "single_track_dedup_pairs": len(dedup_single_pairs),
            "double_track_directed_pairs": len(dedup_double_pairs),
            "one_way_pairs": len(dedup_oneway_pairs),
        },
    }


def _hash(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()[:16]


def export(out: Path = OUT, variant: str = "web") -> dict:
    if variant not in VARIANTS:
        raise ValueError(f"unknown variant {variant!r}; expected one of {VARIANTS}")
    out.mkdir(parents=True, exist_ok=True)
    # Remove hash-named files from previous runs. They are content-addressed, so a
    # stale one is never referenced, but leaving them makes the bundle grow on
    # every export and hides the real size.
    for stale in out.glob("*.json"):
        if stale.name.count(".") >= 2:
            stale.unlink()
    payload = build_payload()
    snapshot = payload["snapshot"]

    stations = {
        "schema": SCHEMA_VERSION,
        "stations": [payload["stations"][code] for code in sorted(payload["stations"])],
    }
    segments = {
        "schema": SCHEMA_VERSION,
        "precision": POLYLINE_PRECISION,
        "segments": payload["segments"],
    }
    trips = {
        "schema": SCHEMA_VERSION,
        "stop_types": list(STOP_TYPES),
        "trips": payload["trips"],
    }

    contents: dict[str, bytes] = {}
    for name, data in (("stations", stations), ("segments", segments), ("trips", trips)):
        contents[name] = json.dumps(data, separators=(",", ":"), sort_keys=True).encode()

    combined = hashlib.sha256()
    for name in sorted(contents):
        combined.update(contents[name])
    content_hash = combined.hexdigest()[:16]

    attribution = {
        "osm": "© OpenStreetMap contributors",
        "osm_url": "https://www.openstreetmap.org/copyright",
        "disclaimer": (
            "Posisi estimasi berdasarkan jadwal Gapeka 2026, bukan posisi aktual. "
            "Diasumsikan tepat waktu dan beroperasi setiap hari."
        ),
        "preview_banner": ("Preview Gapeka 2026 (berlaku resmi mulai 1 Desember 2026)"),
    }
    if variant == "frontend":
        # ADR 002 amendment: no preview banner in the frontend. Dropping the key
        # (rather than shipping it unused) means the UI cannot render it by
        # accident. The disclaimer stays; it moves into the "Tentang" modal.
        attribution.pop("preview_banner")

    policy_model = MOTION_MODEL_V1 if variant == "web" else MOTION_MODEL_V2
    manifest = {
        "schema": SCHEMA_VERSION,
        "version_name": snapshot.version_name,
        "effective_from": snapshot.effective_from,
        "effective_to": snapshot.effective_to,
        "policy": Policy(motion_model=policy_model).as_dict(),
        "content_hash": content_hash,
        "max_day_offset": snapshot.max_day_offset,
        "counts": {
            "stations": len(stations["stations"]),
            "segments": len(segments["segments"]),
            "trips": len(trips["trips"]),
        },
        "attribution": attribution,
        "files": {},
    }

    for name, body in contents.items():
        filename = f"{name}.{_hash(body)}.json"
        (out / filename).write_bytes(body)
        # A stable alias too: the UI can load `trips.json` and cache-bust by hash.
        (out / f"{name}.json").write_bytes(body)
        manifest["files"][name] = filename

    for name, body in contents.items():
        (out / f"{name}.json").write_bytes(body)

    manifest_body = json.dumps(manifest, indent=1, sort_keys=True).encode()
    (out / "manifest.json").write_bytes(manifest_body)

    sizes = {}
    for name, body in contents.items():
        sizes[name] = {
            "raw": len(body),
            "gzip": len(gzip.compress(body, 9)),
        }
    sizes["manifest"] = {"raw": len(manifest_body), "gzip": len(gzip.compress(manifest_body, 9))}
    sizes["total"] = {
        "raw": sum(item["raw"] for item in sizes.values()),
        "gzip": sum(item["gzip"] for item in sizes.values()),
    }

    summary = {
        "content_hash": content_hash,
        "variant": variant,
        "max_day_offset": snapshot.max_day_offset,
        "manifest": manifest,
        "sizes": sizes,
        "trips": len(trips["trips"]),
        "segments": len(segments["segments"]),
        "stations": len(stations["stations"]),
        "export_dedup": payload["export_dedup"],
    }
    # A variant-specific artefact: the frontend export must not overwrite the
    # `web/` baseline report that `make reports` reads.
    report = REVIEW_DIR / ("web_export.json" if variant == "web" else f"{variant}_export.json")
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(summary, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    return summary


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Export the schedule for the static site.")
    parser.add_argument(
        "--out",
        type=Path,
        default=OUT,
        help=f"output directory (default: {OUT})",
    )
    parser.add_argument(
        "--variant",
        choices=VARIANTS,
        default="web",
        help="web = Phase 6 baseline; frontend = no preview banner (ADR 002 amendment)",
    )
    args = parser.parse_args(argv)

    summary = export(args.out, variant=args.variant)
    sizes = summary["sizes"]
    print(f"wrote {args.out} (content hash {summary['content_hash']}, variant {args.variant})")
    print(
        f"  stations {summary['stations']}, segments {summary['segments']}, "
        f"trips {summary['trips']}"
    )
    for name, size in sizes.items():
        print(f"  {name:9s} raw {size['raw'] / 1024:8.1f} kB   gzip {size['gzip'] / 1024:8.1f} kB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
