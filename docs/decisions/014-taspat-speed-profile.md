# ADR 014 — OSM per-track speed limits (*taspat*) and segment speed profiles

- Status: accepted (Sessions 1–3 complete: extraction & audit, Python reference engine `trapezoid_taspat_v2`, static export, and `frontend/` TypeScript port with 6,000/6,000 parity gate)
- Date: 2026-12-26
- Context: extracting track-level speed limits from OSM without guessing missing values

## Context

Under ADR 004 (`trapezoid_v1`), a train moves between consecutive timed waypoints
at a single constant cruise speed (with 60 s ease ramps at `stop` ends). Real
Indonesian railway lines have spatially varying track speed limits (*taspat* —
*batas kecepatan*), such as slow turnouts, junctions, bridges, urban curves
(30–50 km/h), and open mainline stretches (80–120 km/h).

The Gapeka PDF prints a `Kecepatan Maksimum (Km/Jam)` column per stop row, which
gives one train-level ceiling per station-to-station section, not sub-segment
variations. Community-mapped OpenStreetMap (OSM) / OpenRailwayMap data in our
already-pinned Geofabrik Java extract (`java-261119.osm.pbf`, stored locally as
`data/external/java-latest.osm.pbf`, SHA-256
`79b8f0630867b7ef7f61eddd11b06cffb1ecbce8f32b4d9454490dafb0963f95`) carries
`maxspeed` tags on `railway=rail` ways.

Before changing any position-engine maths, Session 1 establishes the extraction,
storage, reversal semantics, and coverage/anomaly audit (including double-track
selection issues observed on `CKP -> CBR` for KA 376 Commuter Line Walahar).

## Decision

### 1. OSM tag extraction and strict parsing

`pipeline/osm_extract.py` extracts four speed-limit tags from every routable
`railway=rail` way in the pinned Geofabrik PBF while preserving the two-pass
streaming architecture (`locations=False`; ways pass then filtered nodes pass):

- `maxspeed`
- `maxspeed:forward`
- `maxspeed:backward`
- `railway:maxspeed`

For each way, `data/external/java_rail_graph.json` retains both the raw tag
values (`maxspeed_tags`, containing only the non-empty raw tags observed on the
way, plus backward-compatible `maxspeed`) and the parsed directional numeric
limits in km/h:

- `maxspeed_forward_kmh`: numeric speed limit when traversing the way in node
  order (`nodes[0] -> ... -> nodes[-1]`), or `null`.
- `maxspeed_backward_kmh`: numeric speed limit when traversing the way in
  reverse node order (`nodes[-1] -> ... -> nodes[0]`), or `null`.

**Precedence per direction:**

- Forward along way node order: `maxspeed:forward` → `railway:maxspeed` → `maxspeed`
- Backward against way node order: `maxspeed:backward` → `railway:maxspeed` → `maxspeed`

If a higher-precedence tag is present on the way but unparseable, it does **not**
silently fall through to a different tag value without being logged; parsing
strictly follows the precedence chain on valid numeric values, and **every**
present non-empty speed tag (including any `*:conditional` or other
`maxspeed*` tag) that cannot be cleanly parsed is logged to
`data/review/taspat_unparsed_tags.json`.

**Parsing rules (Hard Rule 1 — never guess):**

- Accepted: positive numbers (`"30"`, `"100"`, `"75.5"`), optionally followed by
  explicit metric km/h suffixes (`km/h`, `kmh`, `kph`, case-insensitive, with or
  without space, e.g. `"30 km/h"`). Whole numbers normalize to integers (`30`);
  fractional values keep floats.
- Rejected (`null` + logged to `data/review/taspat_unparsed_tags.json`):
  - zero or negative values (`"0"`, `"-20"`);
  - non-metric or ambiguous units (`"60 mph"`, `"40 knots"`);
  - conditional or multi-value tags (`"30 @ (wet)"`, `"30;60"`, `"60|40"`);
  - symbolic or descriptive values (`"signals"`, `"none"`, `"variable"`, `"walk"`).
- Absent tags remain `null`. No value is ever inferred from `service=siding`,
  `highspeed=yes`, neighboring ways, or Gapeka printed speeds.

### 2. Direction-aware mapping along routed segments

In `pipeline/rail_graph.py`, every directed graph edge `(a, b)` stores its
directed `maxspeed_kmh: float | int | None`:

- For way node pair `(u, v)` in `way.nodes`:
  - edge `u -> v` receives `way["maxspeed_forward_kmh"]`;
  - edge `v -> u` receives `way["maxspeed_backward_kmh"]`.
- When `RailGraph._split_edge(a, b, projected)` splits an edge for station
  snapping, synthetic edges inherit the exact directed speed of their parent
  direction (`(a, new)` and `(new, b)` inherit `(a, b)`; `(b, new)` and
  `(new, a)` inherit `(b, a)`).
- Synthetic topology bridges (`gap_bridge`, `human_bridge`, `way_id = 0`) have
  no OSM way and receive `maxspeed_kmh = None`.

In `pipeline/build_geometry.py`, each undirected station pair `(A, B)` with
`A < B` is routed once in canonical direction `A -> B`. Walking the routed
node sequence `[n_0, n_1, ..., n_k]`:

1. Accumulate edge lengths `s_m` from `0.0` to `length_m`, recording
   `(edge_length_m, edge_maxspeed_kmh)` for each directed hop `(n_i, n_{i+1})`.
2. Merge consecutive spans whose `maxspeed_kmh` values are equal (including
   consecutive `null` spans) into a compressed list of `[end_s_m, maxspeed_kmh_or_null]`,
   where entry `i` applies over `(prev_end_s_m, end_s_m]` (`prev_end_s_m = 0.0`
   for `i = 0`), with `end_s_m` rounded to 0.1 m and the final `end_s_m` pinned
   to the segment's `length_m`.
3. Also compute the reversed direction profile `B -> A` by walking the reverse
   directed edges `[n_k -> n_{k-1} -> ... -> n_0]`.
   - When every edge along the segment is symmetric (`speed(u, v) == speed(v, u)`),
     the `B -> A` profile equals the exact geometric mirror of the canonical
     `A -> B` profile (`reverse_speed_profile(profile, length_m)`), so
     `speed_profile_rev` is stored as `null` to avoid duplication.
   - When any edge along the segment has asymmetric directional tags
     (`maxspeed:forward != maxspeed:backward`), `speed_profile_rev` stores the
     explicit compressed `B -> A` profile.
4. Segments with `quality` in `("straight_line", "unmeasured")` have no routed
   OSM track edges; their `speed_profile` and `speed_profile_rev` are `null`.

**Runtime reversal rule (handling `reversed` cleanly):**

Given a canonical segment record `(length_m, speed_profile, speed_profile_rev)`
and a trip hop's `reversed` flag (`0` = canonical `from -> to`, `1` = `to -> from`):

- If `reversed == 0`: use `speed_profile`.
- If `reversed == 1`:
  - If `speed_profile_rev` is non-null: use `speed_profile_rev` directly.
  - Otherwise: mirror `speed_profile` across `length_m`:
    an interval `[s_start, s_end]` with limit `v` maps to
    `[length_m - s_end, length_m - s_start]` with limit `v`, ordered from
    `0` to `length_m`, re-merging any adjacent equal limits.

This preserves the single-record-per-undirected-pair contract (`F1`) with zero
duplication for symmetric tracks while remaining exact for asymmetric
`maxspeed:forward` / `maxspeed:backward` ways.

### 3. Combining OSM *taspat* with printed Gapeka `Kecepatan Maksimum`

OSM *taspat* and printed Gapeka `Kecepatan Maksimum (Km/Jam)` represent
different physical constraints and come from different authorities:

| Source | Authority | Granularity | Meaning |
|---|---|---|---|
| Gapeka `stop_times.speed_raw` | Official timetable PDF | Per station-to-station hop, per train | Maximum authorised speed for that train service on that section |
| OSM `segments.speed_profile_json` | Community OSM/ODbL | Sub-segment (metre-resolved along routed ways) | Mapped track infrastructure speed limit |

When a future motion model (Session 2+) combines them over a sub-span `k` of a
timed leg `i -> j`:

- Let `v_gapeka` be the parsed positive integer from `stop_times.speed_raw`
  (`null` if `-`, `0`, empty, or non-numeric).
- Let `v_osm` be the span's value from `speed_profile` (`null` if untagged or
  unparseable).
- Effective local cap `v_cap`:
  - both non-null → `min(v_gapeka, v_osm)`
  - only `v_gapeka` non-null → `v_gapeka`
  - only `v_osm` non-null → `v_osm`
  - both null → `null` (no cap; uniform cruise under `trapezoid_v1`)
- **Timetable precedence & infeasibility guard:** Gapeka arrival/departure
  timestamps `(T_i, T_j)` remain the ground truth. If OSM limits along a leg
  would make it mathematically impossible to cover length `L` within duration
  `D = T_j - T_i` (for example, due to an OSM tagging error or routing onto a
  slower parallel track such as the `30 km/h` way on `CKP -> CBR`), the engine
  must **never** miss `T_j` or invent fake timestamps; instead it must
  proportionally relax or fall back to `trapezoid_v1` and flag the leg for
  audit. Missing values are never guessed.

### 4. Schema additions

#### SQLite (`db/schema.sql`)

Add two nullable JSON columns to `segments` (and populate the existing
`source_way_ids` column from `build_geometry.py`):

```sql
    source_way_ids          TEXT    NOT NULL DEFAULT '[]',
    speed_profile_json      TEXT,   -- JSON: [[end_s_m, maxspeed_kmh_or_null], ...] for from->to
    speed_profile_rev_json  TEXT,   -- JSON: explicit to->from profile ONLY when asymmetric, else NULL
```

- `speed_profile_json` is `NULL` for `straight_line` and `unmeasured` segments.
- `speed_profile_rev_json` is `NULL` whenever the segment is directionally
  symmetric (avoiding redundant storage) or has no routed OSM edges.
- `source_way_ids` records the ordered deduplicated OSM way IDs traversed along
  the canonical `from_station -> to_station` route (excluding synthetic bridge
  ID `0` when reporting OSM ways, or listing traversed way IDs in order).

#### Static export (`segments.json`, `trips.json`, `manifest.json`)

Updated in Session 2 (`pipeline/export_web.py`):

- **`segments.json`**: each unique canonical segment carries:
  - `"speed_profile"`: compressed array `[[end_s_m, maxspeed_kmh_or_null], ...]`
    for the canonical `from -> to` direction (or `null` when unavailable).
  - `"speed_profile_rev"`: compressed array for `to -> from`, included **only**
    when asymmetric (`speed_profile_rev_json IS NOT NULL`); omitted otherwise.
- **`trips.json`**: each trip's columnar `waypoints` object gains:
  - `"max_speed"`: printed Gapeka `Kecepatan Maksimum (Km/Jam)` departing that
    waypoint (`-1` when absent, `"-"`, `"0"`, or unparseable, matching the `-1`
    sentinel used by `arrive` and `depart`).
- **`manifest.json`**:
  - `--variant web` (frozen Phase 6 baseline) keeps
    `policy.motion_model = "trapezoid_v1"`.
  - `--variant frontend` sets `policy.motion_model = "trapezoid_taspat_v2"` along
    with `accel_mps2` and `decel_mps2`.
  - Both variants share the exact same data files (`stations.json`,
    `segments.json`, `trips.json`) and `content_hash`.

### 5. Motion model `trapezoid_taspat_v2` (Session 2)

`engine/profile.py` retains `trapezoid_v1` (ADR 004) selectable via
`Policy(motion_model="trapezoid_v1")` and adds `trapezoid_taspat_v2` (default):

- **Explicit kinematic defaults in `Policy`**:
  - `motion_model = "trapezoid_taspat_v2"`
  - `accel_mps2 = 0.5` m/s² (0 → 108 km/h in 60 s, aligning with ADR 004's
    `accel_time_s = 60`)
  - `decel_mps2 = 0.6` m/s² (firmer service braking: 108 km/h → 0 in 50 s;
    verified 0/19,862 kinematic failures across all Gapeka 2026 legs)
- **Exact continuous velocity envelope**:
  - Merge oriented segment `speed_profile` intervals across every segment of a
    timed leg `i -> j`, pairing each segment with its departing waypoint's
    printed Gapeka `max_speed_kmh` (`None` when NULL / `"-"` / `"0"`).
  - Raw effective cap per span: `min(v_gapeka, v_osm)` where present (`None`
    when neither is present).
  - Forward/backward acceleration-limited boundary pass computes exact maximum
    feasible speeds at every zone boundary (`v = 0` at ends ONLY when that
    waypoint is a `stop`; continuous non-zero speed at `pass` / `Ls` rows),
    emitting exact piecewise constant-acceleration pieces (`O(log P)` query via
    `bisect`, cached once per trip/policy).
- **Feasible legs (`T_min <= D`)**:
  - Deterministic binary search for cruise ceiling `v_cruise` so total leg
    traversal time equals `D = T_j - T_i` within `1e-6 s`.
  - `taspat_conflict = False`. Speed strictly obeys `v(s) <= v_cap(s)` with
    smooth braking before slower zones and re-acceleration after exiting.
- **Conflict guard (`T_min > D`)**:
  - Flags `taspat_conflict = True`.
  - **Floor relaxation**: deterministic binary search raising a speed floor
    `v_floor` so each OSM-tagged span uses `min(v_gapeka, max(v_osm, v_floor))`
    until `T(v_floor) == D` within `1e-6 s`.
  - **Extreme V13 fallback**: if even `v_gapeka` alone (with OSM limits fully
    removed) cannot meet `D`, falls back deterministically to `trapezoid_v1`
    while keeping `taspat_conflict = True`.
- **Observability on `TrainPosition`**:
  - `track_speed_limit_kmh: float | None` — raw effective cap `min(v_gapeka, v_osm)`
    at current `s_m` when `running` under `trapezoid_taspat_v2` (never a
    solver-relaxed value; `None` when absent, during station dwell, or under
    `trapezoid_v1`).
  - `taspat_conflict: bool` — `True` when the active running leg triggered floor
    relaxation or `trapezoid_v1` fallback.
  - `estimated = True` and `motion_model` always present.
- **Parity fixture split (frozen `web/` compatibility)**:
  - `python -m pipeline.parity_frames` emits **both**:
    - `engine/parity_frames.json` (`trapezoid_v1`) — consumed by frozen
      `web/tests/parity.test.ts` (and `frontend/` until Session 3).
    - `engine/parity_frames_v2.json` (`trapezoid_taspat_v2`, including
      `motion_model`, `track_speed_limit_kmh`, `taspat_conflict`) — parity gate
      for Session 3's `frontend/` TypeScript port.

## Consequences

- `java_rail_graph.json` remains small and two-pass streaming stays memory-lean.
- Unparseable or conditional OSM speed tags are never silently dropped or
  guessed: they stay `null` in the graph and are audited in
  `data/review/taspat_unparsed_tags.json`.
- Every routed segment in SQLite carries an exact, compressed, deterministic
  speed profile aligned with its canonical polyline, plus `source_way_ids`.
- Double-track routing choices (such as `CKP -> CBR` choosing a 30 km/h track
  versus a parallel 100 km/h track) become directly visible and auditable before
  any motion-model change is enabled.

## Alternatives considered

- **Store a separate segment row for `A -> B` and `B -> A`.** Rejected: doubles
  segment storage and violates the unique-undirected-segment contract (F1) when
  the vast majority of OSM rail ways carry symmetric `maxspeed`.
- **Fill untagged OSM edges from adjacent ways or a default speed (e.g. 80 km/h).**
  Rejected: violates Hard Rule 1 (never guess missing data).
- **Normalize `speed_profile` into a separate child table `segment_speed_spans`.**
  Rejected for MVP: `segments` already stores `geometry` as JSON text and is
  loaded whole per segment; a compact JSON column `speed_profile_json` keeps
  build determinism, content hashing, and static export trivial while preserving
  strict schema validation in tests.

## Amendment 2026-12-26 — Versioned human overrides (`data/config/taspat_overrides.yaml`)

When an upstream OSM `maxspeed` tag is a verified tagging defect (confirmed via
OSM way history and `GAPEKA_2026.pdf`), the raw Geofabrik PBF and
`data/external/java_rail_graph.json` are **never** modified manually (Hard Rule 2).
Instead, human-approved speed-limit overrides are recorded in tracked
`data/config/taspat_overrides.yaml` (hashed by `pipeline/config_tracking.py`, P2)
with `way_id`, `maxspeed_kmh`, `osm_raw_maxspeed`, `reason`, `evidence`,
`decided_by`, and `date`.

`pipeline/taspat_overrides.py` applies these overrides deterministically to
`RailGraph` in `pipeline/build_geometry.py` **before** station snapping (so split
synthetic edges inherit the overridden limit), records both `applied` and
`missing` way IDs in `data/parsed/segments.json`, and never writes the YAML file.
First recorded entry: `way 350355790` (`CKP -> CBR` right-hand west track,
overriding OSM v33 `#192060284` unsplit `30` back to v32 `#191125169` / Gapeka
p.291 `100 km/h`).
