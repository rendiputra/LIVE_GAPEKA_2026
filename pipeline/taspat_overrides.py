"""Human-approved OSM way speed-limit (*taspat*) overrides (ADR 014, P2).

Never edit ``data/external/java-latest.osm.pbf`` or
``data/external/java_rail_graph.json`` manually. Verified upstream OSM tagging
defects are recorded in tracked ``data/config/taspat_overrides.yaml`` with full
provenance and applied deterministically when constructing the rail graph and
segment speed profiles.

The pipeline never writes this file.

Usage:
    python -m pipeline.taspat_overrides
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pipeline.rail_graph import RailGraph

DEFAULT_PATH = Path("data/config/taspat_overrides.yaml")


@dataclass(frozen=True)
class TaspatOverride:
    way_id: int
    maxspeed_kmh: int | float
    osm_raw_maxspeed: str
    reason: str
    evidence: str
    decided_by: str
    date: str


def _unquote(value: str) -> str:
    text = value.strip()
    if len(text) >= 2 and (
        (text[0] == '"' and text[-1] == '"') or (text[0] == "'" and text[-1] == "'")
    ):
        return text[1:-1]
    return text


def _parse_positive_speed(raw: str, way_id: int) -> int | float:
    try:
        value = float(raw)
    except ValueError as error:
        raise ValueError(
            f"taspat override for way {way_id} has non-numeric maxspeed_kmh: {raw!r}"
        ) from error
    if value <= 0:
        raise ValueError(
            f"taspat override for way {way_id} must have positive maxspeed_kmh: {raw!r}"
        )
    return int(value) if value.is_integer() else value


def load(path: Path = DEFAULT_PATH) -> list[TaspatOverride]:
    """Parse ``taspat_overrides.yaml``. Malformed entries raise loudly (never guess)."""
    if not path.exists():
        return []
    text = path.read_text(encoding="utf-8")
    if "overrides:" not in text:
        return []
    block = text.split("overrides:", 1)[1]

    raw_entries: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for line in block.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- way_id:"):
            current = {"way_id": _unquote(stripped.split(":", 1)[1])}
            raw_entries.append(current)
            continue
        if current is None or ":" not in stripped:
            continue
        key, _, value = stripped.partition(":")
        current[key.strip()] = _unquote(value)

    out: list[TaspatOverride] = []
    for entry in raw_entries:
        if "way_id" not in entry:
            continue
        try:
            way_id = int(entry["way_id"])
        except ValueError as error:
            raise ValueError(
                f"taspat override has non-numeric way_id: {entry.get('way_id')!r}"
            ) from error
        if "maxspeed_kmh" not in entry or not entry["maxspeed_kmh"]:
            raise ValueError(f"taspat override for way {way_id} is missing maxspeed_kmh")
        maxspeed = _parse_positive_speed(entry["maxspeed_kmh"], way_id)
        out.append(
            TaspatOverride(
                way_id=way_id,
                maxspeed_kmh=maxspeed,
                osm_raw_maxspeed=entry.get("osm_raw_maxspeed", ""),
                reason=entry.get("reason", ""),
                evidence=entry.get("evidence", ""),
                decided_by=entry.get("decided_by", ""),
                date=entry.get("date", ""),
            )
        )

    way_ids = [item.way_id for item in out]
    duplicates = {wid for wid in way_ids if way_ids.count(wid) > 1}
    if duplicates:
        raise ValueError(f"duplicate taspat overrides for way_id(s): {sorted(duplicates)}")
    return out


def index(overrides: list[TaspatOverride]) -> dict[int, TaspatOverride]:
    return {item.way_id: item for item in overrides}


def apply_to_graph(
    graph: RailGraph,
    overrides: list[TaspatOverride],
) -> tuple[list[dict], list[dict]]:
    """Apply overrides to all directed edges of matching ways in ``graph``.

    Must be called BEFORE ``graph.snap(...)`` so split synthetic edges inherit
    the overridden ``maxspeed_kmh`` cleanly.

    Returns ``(applied, missing)`` lists suitable for deterministic JSON reports.
    """
    if not overrides:
        return [], []

    by_way = index(overrides)
    updated_edges: dict[int, int] = {wid: 0 for wid in by_way}

    for node, edges in graph.adjacency.items():
        for edge in edges:
            override = by_way.get(edge.way_id)
            if override is None:
                continue
            edge.maxspeed_kmh = override.maxspeed_kmh
            graph.maxspeed_of_edge[(node, edge.b)] = override.maxspeed_kmh
            updated_edges[edge.way_id] += 1

    applied: list[dict] = []
    missing: list[dict] = []
    for wid in sorted(by_way):
        override = by_way[wid]
        count = updated_edges[wid]
        if count > 0:
            applied.append(
                {
                    "way_id": override.way_id,
                    "maxspeed_kmh": override.maxspeed_kmh,
                    "osm_raw_maxspeed": override.osm_raw_maxspeed,
                    "directed_edges_updated": count,
                    "decided_by": override.decided_by,
                    "date": override.date,
                    "reason": override.reason,
                }
            )
        else:
            missing.append(
                {
                    "way_id": override.way_id,
                    "maxspeed_kmh": override.maxspeed_kmh,
                    "decided_by": override.decided_by,
                    "date": override.date,
                    "reason": "way_id not found in rail graph",
                }
            )
    return applied, missing


def main() -> int:
    items = load()
    print(f"{len(items)} taspat override(s) in {DEFAULT_PATH}")
    for item in items:
        print(
            f"  way {item.way_id}: {item.osm_raw_maxspeed or '?'} -> "
            f"{item.maxspeed_kmh} km/h ({item.decided_by}, {item.date})"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
