# Right-Hand Running (RHT / Jalur Kanan) Audit

- **Date:** 2026-12-26
- **Scope:** Session A read-only audit and design input for [ADR 016](decisions/016-directed-rht-segments.md)
- **Machine-readable artefact:** `data/review/rht_audit.json`
- **OSM extract:** `data/external/java-latest.osm.pbf` (pinned Java Geofabrik extract, SHA-256 `79b8f0630867b7ef7f61eddd11b06cffb1ecbce8f32b4d9454490dafb0963f95`; `11,509` total `railway=rail` ways, `10,136` routable ways in `data/external/java_rail_graph.json`)

---

## 1. Executive Summary

Indonesian railways operate **Right-Hand Running (RHT / Jalur Kanan)** on double-track lines. Under the current pipeline (`ADR 015`), `segments` stores a single undirected canonical geometry per station pair (`from_station < to_station`, with `reversed=1` for opposing trips), placing opposing trains on the exact same track and OSM `maxspeed` profile:

- On `CKP <-> CBR`, `KA 137 Parahyangan` (`CBR -> CKP`, heading NW) sits on its correct right-hand track (east/green `way 1180153164`, `100 km/h`).
- `KA 318 Serayu`, `KA 138 Parahyangan`, and `KA 376 Commuter Line Walahar` (`CKP -> CBR`, heading SE) are currently placed on the **oncoming** east track (`way 1180153164`) instead of their right-hand west track (`way 350355790`, `30 km/h`).

Key audit findings from `data/review/rht_audit.json`:

1. **OSM already carries high explicit directional coverage in Java:** `6,752 / 10,136` routable ways (**66.61%**) carry `railway:preferred_direction` (`5,047` `forward`, `1,705` `both`), and `67` (**0.66%**) carry `oneway` (`55` `yes`, `12` `alternating`).
2. **Geometric RHT detection is fast and 99.93%–100.00% accurate against OSM tags:** In `0.43 s`, a pure spatial-grid lateral detector classifies all `92,738` directed mainline edges (`4,892.83 km` undirected mainline) with **99.93%** length agreement against `railway:preferred_direction=forward` (`3,218.37 km` right vs `2.14 km` left across `5,037` mainline ways) and **100.00%** agreement against `oneway=yes` (`55 / 55` ways, `19.33 km`).
3. **Every SE-bound train on `CKP -> CBR` (`19 / 19`, including KA 138, KA 318, and KA 376) triggers `taspat_conflict = true` on its real right-hand track** because OSM tags the entire `4,617.4 m` mainline `way 350355790` as `maxspeed=30`, yielding `T_min = 683.42–720.60 s` against scheduled durations `D = 480–540 s`. The `trapezoid_taspat_v2` floor-relaxation guard handles all 19 deterministically (`45.04–50.51 km/h` relaxed floor), while all `19 / 19` NW-bound `CBR -> CKP` trains remain feasible (`T_min = 324.52 s` for KA 137).
4. **Java-wide directed RHT routing achieves 83.51%–88.23% double-track right-hand adherence with zero geometry regressions (`782 / 782` routed, `0` new `osm_suspect`):**
   - At `cost_left = 1.15`, `switchback_penalty_m = 0` (plain node-Dijkstra): `88.23%` double-track right-hand share, `562` deduplicated exported segments (`220` single-track + `2 × 171` double-track), `513 / 19,862` conflict legs (`2.58%`, up `+69` from ADR 015's `444` / `2.24%`).
   - At `cost_left = 1.15`, `switchback_penalty_m = 300 m` (edge-state turn-penalized Dijkstra): `83.51%` double-track right-hand share, `539` deduplicated exported segments (`243` single-track + `2 × 148` double-track), `506 / 19,862` conflict legs (`2.55%`), reducing `fallback_trapezoid_v1` conflicts from `236` down to `183` (only `+15` above ADR 015's `168`).
5. **Frozen `web/` is 100% schema-compatible** with single-track-deduplicated directed export; `frontend/` needs targeted updates in `layers.ts` (`uniqueRailSegments`), `sources.ts` (zoom-aware rail widths for ~5 m parallel double tracks), `OverlayLegend.tsx` (currently hardcoded `(391 segmen)`), `host.ts` / `App.tsx` (segment count alignment), and 6 E2E/unit test assertions currently hardcoding `391`.

---

## 2. OSM Directional Metadata Audit (`java-latest.osm.pbf`)

Pass-1 streaming scan completed in `28.8 s`, matching all `10,136 / 10,136` routable `railway=rail` ways from `data/external/java_rail_graph.json` (out of `11,509` total `railway=rail` ways in the PBF, which also include excluded `service=yard`/`parking_aisle`).

| OSM Tag | Routable Ways Tagged | % of 10,136 | Distinct Values | Value Distribution |
|---|---:|---:|---:|---|
| `usage` | 7,964 | 78.57% | 6 | `main`: 7,472; `branch`: 322; `industrial`: 107; `tourism`: 61; `freight`: 1; `test`: 1 |
| `railway:preferred_direction` | 6,752 | 66.61% | 2 | `forward`: 5,047; `both`: 1,705 (`backward`: 0) |
| `railway:bidirectional` | 6,089 | 60.07% | 2 | `signals`: 4,718; `regular`: 1,371 |
| `railway:track_ref` | 2,207 | 21.77% | 21 | `2`: 630; `1`: 616; `3`: 410; `4`: 287; `5`: 103; `6`: 61; `7`: 36; `8`: 27; `9`: 8; `10`: 7; `11`: 7; `12`: 4; `Y1`: 2; `Y2`: 2; `17`: 1 |
| `oneway` | 67 | 0.66% | 2 | `yes`: 55; `alternating`: 12 (`-1`: 0) |
| `tracks` | 20 | 0.20% | 1 | `1`: 20 |
| `ref` | 4 | 0.04% | 1 | `9001`: 4 |

**Key takeaway:** Two-thirds of Java's routable rail ways already have explicit `railway:preferred_direction` tags (exclusively `forward` or `both`), providing a strong primary signal alongside geometric RHT detection for the remaining untagged double-track ways.

---

## 3. Pure Geometric RHT Side-Detector & Cross-Check Accuracy

### 3.1 Algorithm & Parameters

For every directed mainline edge `(u -> v)` (`service == "mainline"`), the prototype indexes all undirected mainline edges into a `~55 m` (`0.0005°`) spatial grid padded by `~27 m`, then projects the midpoint `M` of `(u -> v)` onto every nearby mainline edge `e2` belonging to a different way (`way_id(e2) != way_id(e)`) and sharing no endpoints with `(u, v)`:

- Bearing alignment (parallel modulo 180°): `<= 20.0°`
- Perpendicular lateral separation: `2.5 m <= d <= 20.0 m`
- Signed offset along the left-normal `N_left` of `(u -> v)`:
  - Parallel mainline on LEFT only (`has_left and not has_right`) -> `right` (preferred for Indonesian RHT)
  - Parallel mainline on RIGHT only (`has_right and not has_left`) -> `left` (oncoming track)
  - Parallel mainlines on BOTH sides (`has_left and has_right`) -> `middle` (triple/quad-track center)
  - No parallel mainline (`not has_left and not has_right`) -> `single` (single-track corridor)

### 3.2 Distribution Across Java Mainline Network

Runtime: `0.43 s` across `46,369` undirected mainline edges (`92,738` directed edges; `4,892.83 km` undirected mainline length).

| Directed Edge Class | Directed Edges | % of Directed Edges | Directed Length (km) | Physical Undirected Track (km) |
|---|---:|---:|---:|---:|
| `right` (RHT outer track) | 30,629 | 33.03% | 3,561.56 | 3,561.56 (double-track outer rails) |
| `left` (oncoming outer track) | 30,629 | 33.03% | 3,561.56 | *(reverse of `right`)* |
| `middle` (3+ track center) | 3,072 | 3.31% | 171.37 | 85.69 |
| `single` (single track) | 28,408 | 30.63% | 2,491.16 | 1,245.58 |
| **Total** | **92,738** | **100.00%** | **9,785.65** | **4,892.83** |

Observed lateral track separation across `32,165` double/multi-track edge samples:
- **p10:** `3.83 m` · **p50 (median):** `4.99 m` · **p90:** `7.92 m` · **p95:** `9.46 m`

### 3.3 Cross-Check Against Explicit OSM Directional Tags

| Explicit OSM Tag (mainline ways) | Ways Checked | Preferred Dir Classified `right` | Preferred Dir Classified `left` | Classified `middle` | Classified `single` | Double-Track Edge Agreement | Double-Track Length Agreement |
|---|---:|---:|---:|---:|---:|---:|---:|
| `railway:preferred_direction=forward` | 5,037 | 25,993 edges (`3,218.37 km`) | 32 edges (`2.14 km`) | 995 edges (`65.12 km`) | 205 edges (`11.03 km`) | **99.88%** | **99.93%** |
| `oneway=yes` | 55 | 274 edges (`19.33 km`) | 0 edges (`0.00 km`) | 0 edges (`0.00 km`) | 0 edges (`0.00 km`) | **100.00%** | **100.00%** |

Only `8` of `5,037` `railway:preferred_direction=forward` ways have majority class `left` (`2.14 km` total; 6 of the 8 are short `< 80 m` junction/station-throat fragments, largest is `way 1104968880` at `825.0 m`). Giving explicit OSM directional tags precedence over geometric RHT preserves those intentional exceptions automatically while geometric RHT fills the remaining `~33%` of untagged ways with `99.93%` fidelity.

---

## 4. Codebase Impact Audit (Undirected -> Directed Segments)

### 4.1 Pipeline, Schema, Config & Engine Modules

| Layer / File | Current Undirected Assumption | Impact & Required Session B Change |
|---|---|---|
| `db/schema.sql` (`segments`) | `PRIMARY KEY (from_station, to_station)` already allows both `(A, B)` and `(B, A)` rows. Carries `speed_profile_json` and `speed_profile_rev_json`. | **Zero DDL breaking change required.** When directed rows are stored for both `A->B` and `B->A`, each row stores its own forward `speed_profile_json`; `speed_profile_rev_json` remains nullable (`NULL` for directed rows, backward-compatible). |
| `pipeline/osm_extract.py` | Extracts `maxspeed*` tags only; does not persist `railway:preferred_direction` or `oneway` into `java_rail_graph.json`. | Retain raw `preferred_direction` and `oneway` per way in `java_rail_graph.json` (same Pass-1 streaming scan, zero extra memory). |
| `pipeline/rail_graph.py` | Undirected edges only; `orient_geometry` reverses when `segment["from_code"] != from_code`; `_split_edge` propagates `service` and `maxspeed`. | Add directional preference & geometric RHT side classification before station snapping; propagate both across `_split_edge`. |
| `pipeline/build_geometry.py` | Collects undirected `pairs.add((a, b) if a < b else (b, a))`, caches `route_cache[(na, nb)]` sorted, looks up `segments.get((a, b) if a < b else (b, a))`. | Collect directed pairs `(a, b)` (782 vs 391); route each directed pair `(na -> nb)` with RHT structural costs; remove sorted `route_cache` collapse. Keep `--baseline` unweighted/undirected for historical comparisons. |
| `pipeline/segment_reviews.py` & `data/config/segment_reviews.yaml` | `Review.key` sorts `(from_code, to_code)` undirected. Currently 8 `accept_route` entries (`CA-PWK`, `CAA-CPD`, `CD-CG`, `CLE-SKT`, `JNG-POK`, `KLT-KTK`, `LBJ-LL`, `SB-SBI`). | Support optional `direction: both | exact` (default `both` for backward compatibility with the 8 existing loop entries — all 8 are symmetric line-geometry loops, applying cleanly to both `A->B` and `B->A` = `16` reviewed directed segments). See ADR 016 §4. |
| `data/config/geometry_bridges.yaml` | 1 manual bridge (`KH-MA` digitizing seam `3.1 m`, bidirectional node link). | **Unchanged** — bidirectional seam edge works identically for directed routing. |
| `data/config/snap_pins.yaml` | 2 station pins (`TLM`, `BTT`), station-level `way_id`. | **Unchanged** — both stations route cleanly with zero new suspects. |
| `pipeline/build_db.py` | Inserts `segments` rows directly from `data/parsed/segments.json` (`INSERT OR REPLACE INTO segments ...`). | **Compatible as-is** (will insert 782 directed rows instead of 391). Verify `trip_geometry_status` / `trip_lengths` lookups use directed `(a, b)` first with undirected fallback. |
| `pipeline/validators_phase4.py` | `_lookup(segments, a, b)` checks `(a, b)` then `(b, a)`. `validate_v14b` checks `(c)` reversal symmetry on every segment. | `_lookup` prefers exact directed `(a, b)` first (already does!). `validate_v14b` check `(c)` still holds for `orient_geometry` on any single segment; hop continuity `(b)` and trip drift `(e)` automatically validate directed hops. |
| `pipeline/export_web.py` | Keyed by `tuple(sorted((from, to)))`, exporting 1 canonical record per pair and setting `reversed = 0|1`. | **Single-track deduplication:** for each undirected pair `{A, B}`, if `A->B` and `B->A` have identical reversed node paths AND symmetric edge speeds, emit **1** record (setting `reversed=1` on opposing trips); if geometries or speed profiles differ (double-track RHT), emit **2** directed records (`reversed=0` on both). Output schema (`segments.json`, `trips.json`) is **100% unchanged**. |
| `engine/snapshot.py` | Loads `segments` dict keyed `(from_code, to_code)`; looks up `segments.get(key) or segments.get((code, prev[1]))`; `db_speed_profiles` overwrites both `(from_s, to_s)` and `(to_s, from_s)`! | **Critical bug to fix in Session B:** lines 150–151 of `engine/snapshot.py` write `db_speed_profiles[(to_s, from_s)] = meta`, which would clobber `(B, A)`'s own row when both `(A, B)` and `(B, A)` exist! Must store exact `(from_s, to_s)` key first and only fall back to `(to_s, from_s)` when `(from_s, to_s)` is absent. |
| `pipeline/taspat_audit.py` | Queries `segments WHERE (from='CBR' AND to='CKP') OR (from='CKP' AND to='CBR')` expecting 1 row; conflict audit keys segments undirected. | Update `_diagnose_ckp_cbr` and `build_conflict_audit` to handle both directed rows `CKP->CBR` and `CBR->CKP` cleanly. |
| `pipeline/suspect_review.py`, `pipeline/geometry_review.py`, `pipeline/coverage_blockers.py` | Key segments by `(from_code, to_code)` or sorted pair. | Update pair lookups to prefer directed `(a, b)` with undirected fallback. |
| `tests/unit/test_export_web.py` | `test_segments_are_unique_not_one_per_direction` asserts `len(sorted_pairs) == len(set(sorted_pairs))`; `test_exported_segment_count_matches_the_database` asserts `summary["segments"] == db_count`. | Update those 2 tests for ADR 016's deduplicated export contract: (a) `no duplicate polylines` (already tested and still holds!), (b) `summary["segments"] <= db_count`, (c) single-track pairs still set `reversed=1`, and (d) distinct double-track pairs export both directed geometries. |

### 4.2 Frozen `web/` Compatibility Verification

Verified across `web/src/engine/position.ts`, `web/src/engine/polyline.ts`, `web/src/main.ts`, and `web/tests/`:

- `web/src/engine/position.ts:125` indexes `segments[id]` purely by integer index from `trip.segment_ids` and applies `trip.reversed[i] === 1`.
- `web/src/main.ts:318` builds `railGeoJson()` by iterating `for (const segment of dataset.segments)` — no hardcoded `391`, no `(from, to)` sorting.
- `web/tests/parity.test.ts` and `web/tests/stations.test.ts` contain **zero** references to `391` or undirected pair uniqueness.
- **Verdict:** With single-track deduplication in `pipeline/export_web.py`, **frozen `web/` requires ZERO code changes** and stays 100% schema- and test-compatible.

### 4.3 `frontend/` MapLibre Rail Layer, Zoom Rendering & Segment Count Audit

| File | Current Behaviour | Finding & Required Session B/C Update |
|---|---|---|
| `frontend/src/map/layers.ts:95-109` (`uniqueRailSegments`) | Deduplicates by **undirected** key `fromCode < toCode ? from\|to : to\|from`. | **Bug under RHT:** would drop one of the two parallel tracks on every double-track corridor, still drawing only a single line in `Default` overlay mode! Must instead deduplicate by **physical polyline identity** (or draw directly from `raw.segments`, which `export_web.py` already deduplicates: 1 LineString on single-track corridors, 2 parallel LineStrings on double-track corridors). |
| `frontend/src/map/sources.ts:116-129` (`gapeka-rail-casing` & `gapeka-rail`) | Fixed pixel widths across all zoom levels: `gapeka-rail-casing` (`line-width: 4.5`, `opacity: 0.9`), `gapeka-rail` (`line-width: 2.2`, `opacity: 0.85`). | Measured Java double-track lateral separation is median **`4.99 m`** (p10 `3.83 m`, p90 `7.92 m`). At Java latitudes (`~-7°`): at **z7–z14** (`1,214–9.5 m/px`), `5 m` is `< 0.5 px`, so two `0.85`-opacity lines overlap into `0.978` effective opacity (slightly darker double-track corridors than single-track). At **z16** (`2.37 m/px`, `5 m ≈ 2.1 px`) and **z17** (`1.19 m/px`, `5 m ≈ 4.2 px`), fixed `4.5 px` casing + `2.2 px` stroke visually merge the two parallel tracks until z18 (`0.59 m/px`). Using zoom-interpolated widths (e.g., `gapeka-rail-casing`: `z7: 3.6 -> z14: 3.4 -> z17: 2.4`; `gapeka-rail`: `z7: 1.8 -> z14: 1.7 -> z17: 1.2`; `line-opacity: 0.9`) prevents heavy alpha stacking at low zoom while cleanly separating both parallel tracks from **z16+** in `Default` mode. |
| `frontend/src/components/OverlayLegend.tsx:122` | **Hardcoded string:** `Rel Gapeka sendiri digambar sebagai garis abu-abu tipis (391 segmen).` | **Not dynamic!** Must accept `railCount` (or `segments`) prop from `App.tsx` (sourced from `manifest.counts.segments` / `railCount`) so it displays the actual deduplicated rail segment count dynamically. |
| `frontend/src/worker/host.ts:132-138` vs `frontend/src/App.tsx:1007-1013` | `host.ts` computes `ready.segments` by sorting `[a, b].sort()` (`391`), while `App.tsx` passes `new Set(trips.flatMap(... => `${from}\|${to}`)).size` (`782`) to `AboutModal`, ignoring `manifest.counts.segments`! | Unify both to use `manifest.counts.segments` (the actual deduplicated exported rail geometries, e.g. `539` or `562`) and pass `railCount` into `OverlayLegend` and `AboutModal`. |
| `frontend/src/map/railNetwork.test.ts` + 6 files in `frontend/e2e/` (`fix3-rails.spec.ts`, `fix6-mobile-bottom.spec.ts`, `boot.spec.ts`, `acceptance.spec.ts`, `boot-trace.mjs`, `screenshots.mjs`) | Hardcode `391` (`expect(unique).toHaveLength(391)`, `RAIL_SEGMENTS = 391`, `.toBe("391")`). | Read expected count dynamically from `manifest.counts.segments` (`public/data/manifest.json`) instead of hardcoding `391`. |

---

## 5. Targeted Diagnostic: `CKP <-> CBR` Corridor & 4 Reference Trains

### 5.1 Corridor Way Classification (Explicit OSM Tags vs Geometric RHT)

All four mainline ways on `CKP <-> CBR` carry explicit `railway:preferred_direction=forward` and `railway:bidirectional=signals`, and **100%** of their non-middle edges agree with the geometric RHT detector:

| OSM Way ID | Length (m) | Service | OSM `maxspeed` | OSM Node Order Heading | Explicit OSM Tag | Heading SE (`CKP -> CBR`) | Heading NW (`CBR -> CKP`) |
|---:|---:|---|---:|---|---|---|---|
| `350355790` | 4,617.4 | mainline | **30 km/h** | SE (`CKP -> CBR`) | `preferred_direction=forward` | **preferred / `right` (71/71)** | against / `left` (71/71) |
| `1180153163` | 1,796.9 | mainline | **80 km/h** | SE (`CKP -> CBR`) | `preferred_direction=forward` | **preferred / `right` (33/33)** | against / `left` (33/33) |
| `1180153164` | 4,965.4 | mainline | **100 km/h** | NW (`CBR -> CKP`) | `preferred_direction=forward` | against / `left` (83/86, 3 middle) | **preferred / `right` (83/86, 3 middle)** |
| `1180153165` | 1,888.7 | mainline | **80 km/h** | NW (`CBR -> CKP`) | `preferred_direction=forward` | against / `left` (36/36) | **preferred / `right` (36/36)** |
| `1272828855` | 78.1 | crossover | `null` | NW (`CBR -> CKP`) | none | non-mainline | non-mainline |

### 5.2 Directed RHT Segments (`cost_left = 1.15`, identical for `sb = 0` and `sb = 300 m`)

- **`CBR -> CKP` (NW):** `7,677.8 m` (`straight_m = 7,228.2 m`, `detour_ratio = 1.062`), mainline sides `right = 6,786.1 m`, `middle = 78.4 m`, `left = 0.0 m`.
  - Ways: `[1232644944, 1180153165, 1180153164, 1302694503, 1302793484, 1272828858, 1302914116, 1302914115, 1560292493, 1087424938]`
  - Speed profile: `[[468.9, null], [2357.6, 80], [7323.1, 100], [7333.4, 50], [7423.6, 30], [7677.8, null]]`
- **`CKP -> CBR` (SE):** `7,677.1 m` (`straight_m = 7,228.2 m`, `detour_ratio = 1.062`), mainline sides `right = 5,838.1 m`, `middle = 78.4 m`, `left = 814.3 m` (exits CKP east siding onto `1180153164`, then takes forward facing crossover `1272828855` onto `350355790` + `1180153163`).
  - Ways: `[1087424938, 1560292493, 1302914115, 1302914116, 1272828858, 1302793484, 1302694503, 1180153164, 1272828855, 350355790, 1180153163, 1232644946, 1180153165, 1232644944]`
  - Speed profile: `[[254.2, null], [344.5, 30], [354.8, 50], [1203.5, 100], [1281.6, null], [5322.9, 30], [7119.8, 80], [7174.5, null], [7208.2, 80], [7677.1, null]]`

### 5.3 Reference Train Kinematics on Right-Hand Track (`trapezoid_taspat_v2`)

| Train | Trip ID | Direction | CKP / CBR `stop_type` | Schedule (`depart -> arrive`) | Printed `Kecepatan Maks.` | Duration `D` (s) | Implied Avg (km/h) | RHT `T_min` (s) | Deficit `T_min - D` (s) | Resolution | `taspat_conflict` | Cruise / Relaxed Floor (km/h) | Midpoint Speed (km/h) |
|---|---|---|---|---|---:|---:|---:|---:|---:|---|---|---:|---:|
| **KA 137 Parahyangan** | `b1-137-v1-01` | `CBR -> CKP` | `pass` -> `pass` | `13:55 -> 14:03` | `100` | 480 | 57.58 | **324.52** | -155.48 | `feasible` | `false` | 59.14 *(cruise)* | 59.14 |
| **KA 138 Parahyangan** | `b1-138-v1-01` | `CKP -> CBR` | `pass` -> `pass` | `08:44 -> 08:52` | `100` | 480 | 57.58 | **683.42** | +203.42 | `floor_relaxation` | **`true`** | **47.73** *(floor)* | 47.73 |
| **KA 318 Serayu** | `b1-318-v1-01` | `CKP -> CBR` | `stop` -> `pass` | `11:24 -> 11:32` | `90` | 480 | 57.58 | **700.08** | +220.08 | `floor_relaxation` | **`true`** | **50.51** *(floor)* | 50.51 |
| **KA 376 Walahar** | `b2-376-v1-01` | `CKP -> CBR` | `stop` -> `stop` | `12:31 -> 12:40` | `90` | 540 | 51.18 | **720.60** | +180.60 | `floor_relaxation` | **`true`** | **45.04** *(floor)* | 45.04 |

**All Gapeka 2026 trains on `CKP <-> CBR`:**
- `CBR -> CKP`: **19 / 19** feasible (`0` conflicts).
- `CKP -> CBR`: **19 / 19** `floor_relaxation` conflicts (`taspat_conflict = true`).

**Root cause:** The `4,041.3 m` traversed span of OSM `way 350355790` carries `maxspeed=30`, which alone requires `485.0 s` at `30 km/h` — exceeding the entire `480 s` scheduled leg duration of KA 138 and KA 318 before even accounting for the remaining `3,635.8 m` (`80–100 km/h` zones) or station acceleration/braking. Under Hard Rule 1 ("never guess schedule or speed data"), the engine MUST NOT invent a replacement `maxspeed` for `way 350355790`; `trapezoid_taspat_v2`'s floor relaxation transparently raises the floor to `45.04–50.51 km/h`, satisfies Gapeka departure/arrival times exactly, and surfaces `taspat_conflict = true` ("Jadwal lebih ketat dari batas trek OSM").

---

## 6. Java-Wide Directed RHT Simulation & Cost Sensitivity

Total Gapeka 2026 directed station pairs: **782** (`391` undirected pairs × 2 directions; `0` one-way-only pairs).
Current ADR 015 undirected baseline (`data/review/taspat_conflicts.json`): **`444 / 19,862`** conflict legs (**2.24%**): `276` `floor_relaxation`, `168` `fallback_trapezoid_v1`, `158` with crossover, `426` with siding, `13` mainline-only.

All rows below keep ADR 015 service costs (`mainline_right/single = 1.0`, `middle = 1.05`, `siding = crossover = spur = 1.15`, `yard = 4.0`) and vary `cost_left` (wrong-side oncoming mainline) and optional `switchback_penalty_m` (penalty for intermediate turn angle `>= 120°`):

| `cost_left` | `switchback_penalty_m` | Routed Quality (`782` total) | New Unreviewed `osm_suspect` | Double-Track Right-Hand Share | Directed Segs Changed vs ADR 015 | Timed Legs Changed (of 19,862) | Segs `>1%` Longer (all switchbacks) | Deduplicated Export (`id` + `2×dbl`) | Total Conflicts (`%`) | `floor_relaxation` | `fallback_v1` | Mainline-Only Conflicts |
|---:|---:|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|
| *(ADR 015)* | — | 383 + 8 rev (undir) | 0 | ~50% | 0 | 0 (0.00%) | 0 | 391 | **444** (2.24%) | 276 | 168 | 13 |
| **`1.15`** | **`0`** | **766 + 16 rev** | **0** | **88.23%** | **174** | **7,210** (36.30%) | 68 (68) | **562** (`220 + 2×171`) | **513** (2.58%) | **277** | **236** | **9** |
| `1.25` | `0` | 765 + 16 rev + 1 susp | 1 (`CKI->GDD`) | 88.80% | 185 | 7,480 (37.66%) | 75 (75) | 569 (`213 + 2×178`) | 513 (2.58%) | 276 | 237 | 9 |
| `1.50` | `0` | 765 + 16 rev + 1 susp | 1 (`CKI->GDD`) | 90.00% | 197 | 7,939 (39.97%) | 90 (90) | 578 (`204 + 2×187`) | 627 (3.16%) | 294 | 333 | 9 |
| `2.00` | `0` | 763 + 16 rev + 3 susp | 3 | 91.49% | 212 | 8,391 (42.25%) | 118 (118) | 586 (`196 + 2×195`) | 824 (4.15%) | 291 | 533 | 9 |
| **`1.15`** | **`300`** | **766 + 16 rev** | **0** | **83.51%** | **162** | **6,390** (32.17%) | **48 (48)** | **539** (`243 + 2×148`) | **506** (2.55%) | **323** | **183** | **9** |
| `1.15` | `500` | 766 + 16 rev | 0 | 78.03% | 144 | 5,351 (26.94%) | 31 (31) | 516 (`266 + 2×125`) | 524 (2.64%) | 329 | 195 | 12 |
| `1.25` | `500` | 765 + 16 rev + 1 susp | 1 (`CKI->GDD`) | 86.05% | 182 | 6,942 (34.95%) | 65 (65) | 555 (`227 + 2×164`) | 561 (2.82%) | 331 | 230 | 9 |
| `1.15` | `5000` | 766 + 16 rev | 0 | 70.46% | 136 | 5,218 (26.27%) | 26 (26) | 497 (`285 + 2×106`) | 643 (3.24%) | 334 | 309 | 13 |
| `2.00` | `5000` | 765 + 16 rev + 1 susp | 1 (`CKI->GDD`) | 84.47% | 183 | 6,898 (34.73%) | 73 (73) | 549 (`233 + 2×158`) | 1,011 (5.09%) | 445 | 566 | 9 |

### Key Trade-Offs Observed

1. **`cost_left >= 1.25` introduces an unreviewed `osm_suspect` regression (`CKI -> GDD`, `detour_ratio = 1.871`)** and rapidly escalates `fallback_trapezoid_v1` conflicts (`237 -> 533`) due to longer station-throat loops. **`cost_left = 1.15`** is the clean ceiling with **zero** new suspects (`766 osm_routed + 16 osm_routed_reviewed = 782 / 782`).
2. **Station-throat switchback trade-off (`sb = 0` vs `sb = 300 m`):**
   - Because each station has a single point coordinate snapping to one track (often a siding or one side of a double track), when the nearest crossover onto the right-hand track is behind the station or trailing, plain node-Dijkstra (`sb = 0`) executes a `~150–300 m` station-throat switchback on `68` segments (`gt1pct = 68`, all `68` with turn angle `>= 140°`), yielding **`88.23%`** right-hand adherence and `513` conflicts (`277` floor-relaxed, `236` fallback).
   - Adding a moderate turn penalty (`sb = 300 m` for intermediate turn angles `>= 120°`) trims those switchbacks (`68 -> 48`), lowers total conflicts to **`506`** (`2.55%`), and brings `fallback_trapezoid_v1` down to **`183`** (only `+15` above ADR 015's `168`), at the cost of `4.72` percentage points of double-track RHT coverage (`83.51%` vs `88.23%`) and `+50` `floor_relaxation` legs on `BD -> AND`.
   - Heavy switchback penalties (`sb = 5,000 m`) are harmful: they force `+1.0–1.5 km` detours out of single-ended station sidings (`BGR->WLG +1,554.4 m`, `KDB->WK +1,351.0 m`), increasing conflicts to `643–1,011`.
3. **Top conflicting directed segments at `cost_left = 1.15, sb = 0`:** `CMD->AND` (50), `AND->CMD` (38), `CNK->BDW` (22), `CKP->CBR` (19), `BGR->WLG` (17), `WLG->SRD` (17), `SRD->WLG` (16), `WLG->BGR` (16), `KLN->MKG` (15), `PAS->CKM` (15). Note that `CKP->CBR` (`19` legs) accounts for `27.5%` of the entire `+69` net conflict delta vs ADR 015.
