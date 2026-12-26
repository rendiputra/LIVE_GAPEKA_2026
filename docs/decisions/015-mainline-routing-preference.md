# ADR 015 — Structural mainline routing preference (`service` cost multiplier)

- Status: accepted (Session 2b — narrow exception to Phase 4 unweighted Dijkstra)
- Date: 2026-12-26
- Context: Session 2 *taspat* conflict audit (`464/477` conflicts traversing `crossover`/`siding`)

## Context

Phase 4 (`AGENTS.md`) originally ran unweighted Dijkstra (`cost = 1.0` for all
routable `railway=rail` edges) so routing stayed free of ad-hoc tuning while
retaining `service=siding`, `service=crossover`, and `service=spur` in the graph
for double-track connectivity.

Session 1 and Session 2 exposed a concrete failure mode of strictly unweighted
routing on double-track corridors:

- On `CKP -> CBR` (KA 376 Commuter Line Walahar), Dijkstra entered the 100 km/h
  mainline (`way 1180153164`) for 848.6 m, then crossed over via
  `way 1272828855` (`service=crossover`, 78.2 m) onto the parallel 30 km/h track
  (`way 350355790`, 4,041.1 m) purely because that alignment was **0.7 m shorter**
  geometrically (`7,677.1 m` vs `7,677.8 m`).
- Across the full Gapeka 2026 schedule (19,862 timed legs), the Session 2
  conflict audit (`data/review/taspat_conflicts.json`) recorded **477** legs
  where `T_min > D`, of which **464** (**97.3%**) traversed `service=crossover`
  (227 legs) or `service=siding` (459 legs), and only **13** were mainline-only.

## Empirical evaluation of structural multipliers

Before choosing a weight, uniform multipliers on `siding`, `crossover`, and
`spur` (`mainline = 1.0`, `gap_bridge = 1.0`, `human_bridge = 1.0`) were
measured across all 391 segments and 19,862 legs (pure path choice only;
reported `length_m` always stays exact physical geometry):

| Uniform multiplier (`siding` = `crossover` = `spur`) | Routed segments | Unreviewed `osm_suspect` | Segments changing length > 1% | Segments using `crossover` | Total conflict legs (`T_min > D`) | Crossover conflict legs | `CBR <-> CKP` uses 30 km/h way? |
|---:|---|---:|---:|---:|---:|---:|---|
| `1.00` (baseline) | 391 / 391 | 0 | 0 | 130 | 477 | 227 | yes (`7,677.1 m`) |
| `1.15` | 391 / 391 | 0 | **0** | **109** | **444** | **158** | **no (`7,677.8 m`)** |
| `1.25` | 391 / 391 | 0 | 1 | 109 | 444 | 158 | no (`7,677.8 m`) |
| `1.50` | 391 / 391 | 0 | 9 | 110 | 467 | 158 | no (`7,677.8 m`) |
| `2.00` | 391 / 391 | 0 | 25 | 109 | 498 | — | no (`7,931.4 m`, +254 m loop) |
| `2.50` | 391 / 391 | 0 | 39 | 109 | 563 | — | no (`7,931.4 m`, +254 m loop) |

**Key finding on heavy penalties (`>= 1.50`):** 296 of 391 segments snap at least
one station coordinate onto a station platform track tagged `service=siding`.
Penalising `siding` by `>= 1.5x` causes Dijkstra to exit the siding in the
*wrong* direction to a nearer rear switch and loop back onto the mainline
(+200–400 m artificial detour), which *increases* total conflicts (467 → 563).
A small, uniform **`1.15` multiplier** completely eliminates gratuitous
mid-corridor crossover hops (cutting crossover-using segments from 130 → 109 and
crossover conflict legs from 227 → 158, eliminating all 38 `CBR <-> CKP`
conflicts) with **zero** segments changing length by > 1% and **zero**
station-throat loop artefacts.

## Decision

1. **Keep `siding`, `crossover`, and `spur` in the routing graph** (never remove
   them; double-track connectivity and station snaps depend on them).
2. **Apply a small, uniform structural cost multiplier (`1.15`)** in
   `data/config/geometry.yaml` (`cost_mainline: 1.0`, `cost_siding: 1.15`,
   `cost_crossover: 1.15`, `cost_spur: 1.15`, `cost_yard: 4.0`; synthetic
   `gap_bridge` and `human_bridge` remain `1.0`).
3. **Path choice only — physical length untouched:** `shortest_path()` in
   `pipeline/build_geometry.py` uses `costs` strictly to weight edge relaxation;
   returned `length_m` is always the exact sum of true haversine edge lengths.
4. **No `maxspeed` or per-segment heuristics:** weights depend solely on OSM's
   structural `service` tag and live in tracked `data/config/geometry.yaml`
   (hashed by `pipeline/config_tracking.py`).
5. `build_geometry --baseline` stays unweighted (`costs=None`) so pre-Q1/Q4
   comparisons remain reproducible.

## Consequences

- Routed coverage remains `391 / 391` (`383 osm_routed`, `8 osm_routed_reviewed`,
  `0 osm_suspect`, `0 straight_line`, `0 unmeasured`), and trip geometry status
  remains `594 complete`, `31 complete_estimated`, `0 has_fallback`, `0 has_unmeasured`.
- `CBR <-> CKP` stays on parallel mainline `way 1180153164` (`100 km/h`,
  `7,677.8 m`), eliminating all 38 `CBR <-> CKP` *taspat* conflicts without
  needing a bespoke `snap_pins.yaml` override.
- Remaining conflicts (`444 / 19,862` legs = `2.24%`: `276` floor-relaxed tight
  station approaches/curves and `168` extreme V13 legs) remain handled cleanly
  and transparently by the `trapezoid_taspat_v2` conflict guard (ADR 014).

## Alternatives considered

- **Penalise edges by `1 / maxspeed` (fastest-path routing).** Rejected: mixes
  community speed tags into rail geometry selection, violating the separation
  between physical rail routing (Phase 4) and motion estimation (Phase 5), and
  creates circular dependence when auditing OSM speed tags.
- **Heavy siding/crossover penalty (`2.0–2.5`).** Rejected by measurement:
  induces reverse station-throat detours (+200–400 m) at siding-snapped stations
  and increases total conflicts from 477 to 498–563.
- **Add per-station `snap_pins.yaml` entries for `CKP` and `CBR` only.**
  Rejected: `CKP` and `CBR` both sit on sidings anyway, and the spurious hop
  occurred mid-corridor at crossover `way 1272828855`, which a station snap pin
  cannot prevent.
