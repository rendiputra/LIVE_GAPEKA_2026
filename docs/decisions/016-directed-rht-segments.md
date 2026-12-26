# ADR 016 — Directed Right-Hand Running (RHT / Jalur Kanan) Rail Segments

- **Status:** Accepted (Session B — Option B approved by human on 2026-12-26)
- **Date:** 2026-12-26
- **Supersedes / Extends:** [ADR 005](005-segment-reviews.md), [ADR 014](014-taspat-speed-profile.md), [ADR 015](015-mainline-routing-preference.md)
- **Evidence:** `docs/rht_audit.md`, `data/review/rht_audit.json`

---

## Context

Indonesian railways operate **Right-Hand Running (RHT / Jalur Kanan)** on double-track lines (opposite of Indonesian road traffic).

Through ADR 015, `pipeline/build_geometry.py` routed each station pair `{A, B}` **once** (undirected, keyed `from_code < to_code`) and reused the reversed polyline for opposing trips (`reversed = 1`). Visually verified on the live map (`CKP <-> CBR`), this forces opposing double-track trains onto the same physical track and the same OSM `maxspeed` profile:

- `KA 137 Parahyangan` (`CBR -> CKP`, NW) correctly rides its right-hand track (east `way 1180153164`, `100 km/h`).
- `KA 318 Serayu`, `KA 138 Parahyangan`, and `KA 376 Commuter Line Walahar` (`CKP -> CBR`, SE) are placed on the oncoming east track (`way 1180153164`) instead of their right-hand west track (`way 350355790`, `30 km/h`).

The Session A audit (`docs/rht_audit.md`) measured directional metadata across all `10,136` routable Java rail ways in `data/external/java-latest.osm.pbf`:
- `6,752` ways (**66.61%**) already carry explicit `railway:preferred_direction` (`5,047` `forward`, `1,705` `both`), and `67` (**0.66%**) carry `oneway` (`55` `yes`, `12` `alternating`).
- A pure geometric RHT side-detector (`2.5–20.0 m` lateral spacing, `<= 20°` bearing delta) runs in `0.43 s` across `92,738` directed mainline edges and agrees with `railway:preferred_direction=forward` on **99.93%** of double-track length (`3,218.37 km` vs `2.14 km`) and **100.00%** of `oneway=yes` ways (`55 / 55`).

---

## Decision (Accepted — Option B)

### 1. Directed `(from_station, to_station)` Segments in SQLite & `data/parsed/segments.json`

- `pipeline/build_geometry.py` collects and routes every **directed** station pair `(A, B)` traversed by Gapeka trips (`782` directed pairs across `391` undirected pairs; `--baseline` remains undirected/unweighted for historical Q1/Q4 comparisons).
- `db/schema.sql` requires **no DDL change**: `segments` already has `PRIMARY KEY (from_station, to_station)`. Both `(A, B)` and `(B, A)` are stored as distinct rows, each carrying its own oriented `geometry`, `length_m`, `source_way_ids`, and forward `speed_profile_json` (`speed_profile_rev_json` stays `NULL` for directed rows).
- `engine/snapshot.py` looks up exact directed `(from_code, to_code)` first in both `segments` and `db_speed_profiles`, falling back to `(to_code, from_code)` only when the directed key is absent (eliminating the overwrite where `(B, A)` previously clobbered `(A, B)` in `db_speed_profiles`).

### 2. Single-Track Deduplicated Static Export (`pipeline/export_web.py`)

To keep static bundle size compact, avoid double-drawing single-track rail lines, and keep frozen `web/` **100% schema- and runtime-compatible** without touching any file in `web/`:

- For every undirected station pair `{A, B}` present in both directions:
  - **Single-track identical pair** (`path_nodes(A->B) == reversed(path_nodes(B->A))` AND no traversed edge has `maxspeed_forward != maxspeed_backward`): export **1** canonical segment record (`from = A, to = B`) and set `reversed = 1` on `B -> A` trips.
  - **Double-track distinct pair** (different geometries or different directed speed profiles): export **2** directed segment records (`A -> B` and `B -> A`) and set `reversed = 0` on both directions.
- `segments.json` and `trips.json` schemas remain **unchanged** (`web/` reads `segments[id]` + `reversed[i] === 1` without modification).
- Measured export size: **`562` records** (`220` single-track + `2 × 171` double-track) at `sb = 0`, or **`539` records** (`243` single-track + `2 × 148` double-track) at `sb = 300 m` (vs `391` undirected today, and `782` without deduplication).

### 3. Precedence: Explicit OSM Directional Tags vs Geometric RHT Detection

Each directed mainline edge `(u -> v)` is classified deterministically during graph construction (before station snapping, and inherited by synthetic edges during `_split_edge`):

1. **Explicit OSM directional tags (highest precedence):**
   - `oneway = yes|1|true` -> `(u -> v)` is `preferred`, `(v -> u)` is `against`; `oneway = -1` -> `(u -> v)` is `against`, `(v -> u)` is `preferred`.
   - Otherwise, `railway:preferred_direction = forward` -> `(u -> v)` is `preferred`, `(v -> u)` is `against`; `railway:preferred_direction = backward` -> `(u -> v)` is `against`, `(v -> u)` is `preferred`.
   - `railway:preferred_direction = both` or `oneway = no` (or absent): falls through to step 2 so bidirectional-signalled double-track lines still prefer the right-hand track.
2. **Geometric RHT detector (fallback for untagged or `both` mainline edges):**
   - Parallel mainline way (`way_id` different, disjoint endpoints, bearing delta `<= 20°`, perpendicular offset `2.5–20.0 m`) on the **LEFT** only -> `right` (`preferred`).
   - Parallel mainline on the **RIGHT** only -> `left` (`against`).
   - Parallel mainlines on **BOTH** sides -> `middle`.
   - No parallel mainline -> `single`.
3. **Never invent speed tags or override OSM `maxspeed`:** If the right-hand track carries a tighter OSM `maxspeed` than the Gapeka timetable (e.g., `CKP -> CBR` `way 350355790` at `30 km/h`), the route stays honestly on the right-hand track and `trapezoid_taspat_v2`'s deterministic conflict guard (`floor_relaxation` + `taspat_conflict = true`) resolves it transparently.

### 4. Calibrated Structural Cost Hierarchy (`data/config/geometry.yaml`)

Building on ADR 015's structural weights (which affect **path choice only**; reported `length_m` always remains true physical haversine geometry, and `maxspeed` is never used in routing costs):

```yaml
cost_mainline: 1.0          # right-hand outer track, single track, or explicit preferred
cost_mainline_middle: 1.05  # 3+ track center mainline
cost_siding: 1.15           # station platform tracks / sidings (ADR 015)
cost_crossover: 1.15        # turnouts / crossovers (ADR 015)
cost_spur: 1.15             # spurs (ADR 015)
cost_mainline_left: 1.15    # oncoming double-track mainline / explicit against
cost_yard: 4.0              # excluded unless forced
switchback_penalty_m: 300   # turn-penalized edge-state Dijkstra (angle >= 120 deg)
switchback_angle_deg: 120
rht_min_lateral_m: 2.5
rht_max_lateral_m: 20.0
rht_max_bearing_deg: 20.0
```

**Why Option B (`cost_mainline_left = 1.15`, `switchback_penalty_m = 300 m`) was approved:**
- At `1.15`, **zero** new `osm_suspect` segments appear (`766 osm_routed + 16 osm_routed_reviewed = 782 / 782`), `CKP -> CBR` cleanly takes forward crossover `way 1272828855` (`7,677.1 m`, `way 350355790`), and double-track right-hand share reaches **`83.51%`**.
- Compared with Option A (`switchback_penalty_m = 0`, plain node-Dijkstra), Option B's moderate `300 m` turn penalty on intermediate deflections `>= 120°` cuts station-throat hairpin switchbacks (`68 -> 48`), lowers total conflicts (`513 -> 506`, `2.55%`), and keeps `fallback_trapezoid_v1` conflicts low (`183`, only `+15` above ADR 015's `168` vs `236` under Option A) with `539` deduplicated exported segments (`243` single-track + `2 × 148` double-track).
- At `cost_mainline_left >= 1.25`, `CKI -> GDD` immediately exceeds `detour_suspect_ratio = 1.6` (`detour_ratio = 1.871`) and station-throat switchback loops drive `fallback_trapezoid_v1` conflicts up sharply (`237 -> 533`).

### 5. `segment_reviews.yaml` for Directed Pairs

All 8 existing entries in `data/config/segment_reviews.yaml` (`CA-PWK`, `CAA-CPD`, `CD-CG`, `CLE-SKT`, `JNG-POK`, `KLT-KTK`, `LBJ-LL`, `SB-SBI`) document physical line loops shared by both directions.

- Add an optional `direction` field (`both` | `exact`, defaulting to `both`).
- Existing entries omit `direction` -> apply to both `(from, to)` and `(to, from)` (preserving all 8 human decisions as `16` reviewed directed segments with zero churn).
- Future reviews that apply to only one direction (e.g., a one-sided crossover detour) set `direction: exact`, matching `(from, to)` strictly.

### 6. Frontend Map Rendering & Dynamic Segment Counts (`frontend/` Only)

- **`frontend/src/map/layers.ts` (`uniqueRailSegments`):** Deduplicate by physical geometry (or build directly from the deduplicated `raw.segments`) instead of undirected `from < to`, so `Default` overlay mode renders single lines on single-track corridors and **both parallel tracks** on double-track corridors.
- **`frontend/src/map/sources.ts` (`gapeka-rail-casing` / `gapeka-rail`):** Replace fixed `4.5 / 2.2 px` widths with zoom-interpolated widths (thinner at `z16+` where `~5 m` parallel track spacing exceeds `2 px`) so both double-track lines visually separate cleanly at high zoom without darkening low-zoom strokes.
- **Dynamic segment count:** Replace hardcoded `(391 segmen)` in `frontend/src/components/OverlayLegend.tsx`, unify `host.ts` / `App.tsx` to report `manifest.counts.segments`, and update `railNetwork.test.ts` + 6 E2E specs to read the dynamic count from `manifest.json`.

---

## Consequences

- Opposing trains on double-track lines (`KA 137` vs `KA 138` / `KA 318` / `KA 376`, and `6,390–7,210` timed legs across Java) move onto their physically correct right-hand track with direction-accurate OSM `maxspeed` profiles.
- On `CKP -> CBR`, all `19 / 19` SE-bound trains honestly follow `way 350355790` (`30 km/h`) and display `taspat_conflict = true` (relaxed floor `45.04–50.51 km/h`, exact Gapeka arrival times preserved), exposing the OSM `maxspeed=30` discrepancy transparently rather than hiding it by routing onto the oncoming `100 km/h` track.
- Frozen `web/` requires zero changes and passes its existing test suite unchanged.
- `engine/parity_frames.json` (v1, `web/`) and `engine/parity_frames_v2.json` (v2, `frontend/`) will be regenerated in Session B/C against the new directed RHT geometry.

---

## Alternatives Considered

1. **Per-corridor `snap_pins.yaml` or manual track overrides:** Rejected — does not scale to `148–171` distinct double-track station pairs across Java and violates structural reproducibility.
2. **Override OSM `maxspeed=30` on `way 350355790` locally:** Rejected (unless explicitly approved as a separate human-authored tracked override ADR) — violates Hard Rule 1 without authoritative KAI *taspat* documentation; keeping `taspat_conflict = true` is honest and auditable.
3. **Always export all 782 directed segments without single-track deduplication:** Rejected — bloats `segments.json` by ~40% with identical reversed single-track polylines and causes MapLibre to double-draw every single-track line.
4. **Hard ban on switchbacks (`switchback_penalty_m = 5,000 m`):** Rejected by measurement — breaks stations snapped to single-ended sidings, causing `+1.0–1.5 km` artificial detours (`BGR->WLG +1,554.4 m`, `KDB->WK +1,351.0 m`) and increasing conflicts from `444` to `643–1,011`.
