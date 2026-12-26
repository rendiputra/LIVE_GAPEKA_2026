# DATA SCHEMA

Three layers, each with its own contract:

1. **SQLite** (`data/gapeka.db`, gitignored) — the pipeline's source of truth.
2. **Static export** (`web/public/data/`, gitignored) — what the browser reads.
3. **Python/TypeScript engine model** — what positions are computed from.

Schema changes require an ADR (`docs/decisions/`).

## 1. SQLite

`db/schema.sql` is authoritative. Tables:

| Table | Purpose |
|---|---|
| `gapeka_versions` | one row per Gapeka edition; `effective_from`, `pdf_sha256`, `status` |
| `stations` | code, printed `name`, human `official_name`, coordinate + `coord_status` + `coord_provenance` + `human_confirmed` |
| `station_coord_candidates` | every coordinate ever considered, including rejected ones (evidence is never deleted) |
| `trains` | `train_no`, `name`, `class`, `relation` |
| `trips` | one row per train per direction: `book`, `service_class`, `completeness`, `has_untimed_markers` |
| `stop_times` | the timetable: `arrive`, `depart`, `arrive_day_offset`, `depart_day_offset`, `day_offset_source`, `stop_type`, `time_source`, raw cells, `source_page` |
| `calendar` | `service_pattern` + `pattern_source` (ADR 002; the PDF states no weekday pattern) |
| `segments` | directed routed geometry per `(from_station, to_station)` pair (ADR 016 RHT): `geometry_quality`, `length_m`, `straight_m`, `detour_ratio`, `source_way_ids`, `speed_profile_json`, `speed_profile_rev_json` (ADR 014) |
| `trip_geometry_status` | per trip: `status`, `has_bypassed_waypoints`, quality counts |
| `trip_waypoint_estimates` | one row per bypassed waypoint (`bypass_between_neighbours`) |
| `overrides` | generic patch table (documented, unused by the MVP build) |

Key enums:

- `stations.coord_status`: `accepted | override | rejected | missing` — only
  `accepted` and `override` reach geometry.
- `stations.coord_provenance`: `external_match | human_override |
  override_rule_approved`. A `decided_by` starting with `rule:` marks the third.
- `stations.human_confirmed`: 0/1, a human checked it on a map. Independent of
  provenance.
- `segments.geometry_quality`: `osm_routed | osm_routed_reviewed | osm_suspect |
  straight_line | unmeasured`.
- `trip_geometry_status.status`: `complete | complete_estimated | has_fallback |
  has_unmeasured`. `osm_routed_reviewed` counts as complete (ADR 005).
- `stop_times.day_offset_source`: `printed | derived_midnight_dwell` (ADR 007).

### Time model

All timetable times are **station-local WIB**, stored as `HH:MM:SS`, with the day
carried by `arrive_day_offset` / `depart_day_offset` (seconds of day alone cannot
represent a stop that arrives 23:58 and departs 00:03). A coordinate is rejected
unless it is inside Java and snaps within `snap_accept_m`.

## 2. Static export (`python -m pipeline.export_web`)

Deterministic, content-hashed, no timestamps. Files: `manifest.json`,
`stations.json`, `segments.json`, `trips.json` (plus `name.<hash>.json` aliases).

| File | Contents |
|---|---|
| `manifest.json` | `schema`, `version_name`, `effective_from`, `policy` defaults, `max_day_offset`, `content_hash`, `counts`, `attribution` |
| `stations.json` | `code`, `official_name`, `disambiguator`, `lat`, `lon` (null when there is no coordinate) |
| `segments.json` | deduplicated polylines at precision 6 (ADR 016): one canonical record for identical single-track reverse pairs (`reversed = 1` on opposite trips), two directed records (`reversed = 0`) when double-track geometries or speed profiles differ; carries `length_m`, `quality`, `speed_profile` (and optional `speed_profile_rev` only when asymmetric, ADR 014) |
| `trips.json` | columnar per trip: `service_class`, `status`, `flags`, `hidden_by_default`, `first_s`, `last_s`, `segment_ids`, `reversed`, and `waypoints` columns (`code`, `s_m`, `arrive`, `depart`, `stop_type`, `bypassed`, `max_speed`) |

Rules:

- Only `complete` and `complete_estimated` trips are exported. `has_unmeasured`
  never appears.
- Fakultatif trips are exported with `hidden_by_default: true`.
- Single-track corridors with identical reversed geometry and symmetric speed limits are stored **once** (`from < to`, with `reversed = 1` on opposing trips); double-track corridors with distinct RHT geometries or directed speed limits are exported as **two directed records** (`reversed = 0` on each, ADR 016).
- Bypassed rows are exported with `bypassed: 1` and inherit the previous known
  distance. They are display-only: the engine never builds a leg from them.
- `-1` means "no time" in the `arrive` / `depart` columns, and "no limit / unconstrained" (NULL, `-`, or `0`) in `max_speed`.

## 3. Engine model

Python (`engine/model.py`) and TypeScript (`web/src/engine/types.ts`, `frontend/src/engine/types.ts`) mirror each
other:

| Concept | Notes |
|---|---|
| `Policy` | `calendar_policy`, `show_fakultatif`, `enforce_effective_from`, `geometry_policy`, `motion_model`, `accel_time_s`, `accel_mps2`, `decel_mps2`, `origin_lead_s`, `terminal_linger_s` |
| `Waypoint` | `station_code`, `arrive_sod` / `depart_sod`, both day offsets, cumulative `s_m`, `timed`, `bypassed`, `max_speed_kmh`, `speed_raw` |
| `SegmentGeom` | oriented coordinates + cumulative distances + oriented `speed_profile`; point lookup by bisect |
| `Trip` | waypoints, segments, `first_abs`, `last_abs`, flags (`coarse`, `has_bypassed_waypoints`, `has_straight_line_segment`) |
| `TrainPosition` | `lat`, `lon`, `bearing`, `status`, `s_m`, `from_code`, `to_code`, `next_stop_code/time`, `speed_kmh`, `motion_model`, `track_speed_limit_kmh`, `taspat_conflict`, `estimated: true` |

Motion defaults to `trapezoid_taspat_v2` (ADR 014), with `trapezoid_v1` (ADR 004)
retained via `Policy.motion_model` for the frozen `web/` baseline. Both models
are assumptions, not Gapeka data, so every position carries `estimated: true`.

Parity: `python -m pipeline.parity_frames` writes `engine/parity_frames.json`
(`trapezoid_v1`, frozen `web/` gate) and `engine/parity_frames_v2.json`
(`trapezoid_taspat_v2`, `frontend/` v2 gate); the TypeScript port must reproduce
every frame within 1 m and 0.2 km/h. A mismatch is a port bug, never a tolerance
to widen.
