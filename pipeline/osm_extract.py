"""Extract the Java rail graph and stations from the Geofabrik PBF.

**Memory-lean by design.** An earlier version called ``apply_file(locations=True)``
which makes pyosmium build a coordinate index for *every* node in Java; that needs
tens of GB and thrashed the machine. Here the work is split into two streaming
passes with no location index at all:

1. **ways pass** — keep only routable ``railway=rail`` ways and collect the IDs of
   the nodes they reference (8.9k ways, ~52k node IDs, ~190 MB peak).
2. **nodes pass** — read every node and keep coordinates only for those IDs, in
   compact ``array`` storage, plus every ``railway=station|halt`` node.

Both passes use ``locations=False``: node coordinates come from the node callback,
which is all we need.

Source choice: the **Geofabrik Java extract**, not an Overpass query, because
Overpass returned 502/504 repeatedly during this run and the extract is a stable
snapshot we can hash. Licence: ODbL 1.0, © OpenStreetMap contributors.

Usage:
    python -m pipeline.osm_extract
"""

from __future__ import annotations

import hashlib
import json
import pickle
import time
from array import array
from datetime import date
from pathlib import Path

import osmium

from pipeline.taspat import extract_way_speeds

PBF_PINNED = Path("data/external/java-261119.osm.pbf")
PBF = PBF_PINNED if PBF_PINNED.exists() else Path("data/external/java-latest.osm.pbf")
OUT = Path("data/external/java_rail_graph.json")
MANIFEST = Path("data/external/manifest.json")
UNPARSED_OUT = Path("data/review/taspat_unparsed_tags.json")
PASS1_SCHEMA_VERSION = 3

EXCLUDED_RAILWAY = {
    "abandoned",
    "disused",
    "construction",
    "proposed",
    "razed",
    "preserved",
    "light_rail",
    "subway",
    "tram",
    "narrow_gauge",
    "monorail",
    "funicular",
}
# Only ``yard`` is excluded. Sidings, spurs and crossovers MUST stay in: on a
# double-track line they are the only ways joining the two parallel tracks, and
# dropping them broke the network at every station (88 of 394 segments became
# 15-180x detours until this was fixed).
EXCLUDED_SERVICE = {"yard", "parking_aisle"}


class WaysPass(osmium.SimpleHandler):
    """Pass 1: routable ways and the node IDs they use."""

    def __init__(self) -> None:
        super().__init__()
        self.ways: list[dict] = []
        self.node_ids: set[int] = set()
        self.unparsed_speed_tags: list[dict] = []

    def way(self, w) -> None:
        # ALLOWLIST, not a blocklist: only real track may enter the routing graph.
        # A blocklist let railway=platform (1,074 ways) in, which fragmented the
        # network into ~1,150 components and made most routes unreachable.
        # Check railway tag before allocating a Python tag dict (~20M non-rail ways).
        railway = w.tags.get("railway")
        if railway != "rail":
            return
        service = w.tags.get("service")
        if service in EXCLUDED_SERVICE:
            return
        nodes = [node.ref for node in w.nodes]
        if len(nodes) < 2:
            return
        tags = {tag.k: tag.v for tag in w.tags}
        raw_speed_tags, fwd_kmh, bwd_kmh, unparsed = extract_way_speeds(tags)
        name = tags.get("name")
        for item in unparsed:
            self.unparsed_speed_tags.append(
                {
                    "way_id": w.id,
                    "name": name,
                    "service": service,
                    **item,
                }
            )
        self.ways.append(
            {
                "id": w.id,
                "nodes": nodes,
                "railway": railway,
                "service": service,
                "name": name,
                "maxspeed": tags.get("maxspeed"),
                "maxspeed_tags": raw_speed_tags,
                "maxspeed_forward_kmh": fwd_kmh,
                "maxspeed_backward_kmh": bwd_kmh,
                "preferred_direction": tags.get("railway:preferred_direction"),
                "oneway": tags.get("oneway"),
            }
        )
        self.node_ids.update(nodes)


class NodesPass(osmium.SimpleHandler):
    """Pass 2: coordinates for the needed node IDs, plus station nodes."""

    def __init__(self, needed: set[int]) -> None:
        super().__init__()
        self.needed = needed
        self.ids = array("q")
        self.lat = array("f")
        self.lon = array("f")
        self.stations: list[dict] = []

    def node(self, n) -> None:
        # HOT PATH: this callback runs once per node in Java (~142 million).
        # Membership is checked before any tag work, and a tag dict is only built
        # for nodes we actually keep. Building a dict unconditionally made this
        # pass take over 10 minutes instead of ~2.
        nid = n.id
        wanted = nid in self.needed
        if not wanted and not n.tags:
            return
        tags = None
        if not wanted:
            for tag in n.tags:
                if tag.k == "railway" and tag.v in ("station", "halt"):
                    tags = {t.k: t.v for t in n.tags}
                    break
            if tags is None:
                return
        else:
            tags = {tag.k: tag.v for tag in n.tags}

        if tags.get("railway") in ("station", "halt"):
            self.stations.append(
                {
                    "id": n.id,
                    "lat": float(n.location.lat),
                    "lon": float(n.location.lon),
                    "name": tags.get("name"),
                    "ref": tags.get("ref"),
                    "railway": tags["railway"],
                }
            )
        if n.id in self.needed:
            self.ids.append(n.id)
            self.lat.append(n.location.lat)
            self.lon.append(n.location.lon)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def record_manifest(entry: dict) -> None:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8")) if MANIFEST.exists() else []
    manifest = [item for item in manifest if item["path"] != entry["path"]]
    manifest.append(entry)
    MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def write_unparsed_report(
    unparsed: list[dict],
    pbf_sha256: str,
    total_ways: int,
    out_path: Path = UNPARSED_OUT,
) -> dict:
    """Write ``data/review/taspat_unparsed_tags.json`` deterministically."""
    ordered = sorted(unparsed, key=lambda item: (item["way_id"], item["tag"], item["raw"]))
    by_reason: dict[str, int] = {}
    by_tag: dict[str, int] = {}
    for item in ordered:
        by_reason[item["reason"]] = by_reason.get(item["reason"], 0) + 1
        by_tag[item["tag"]] = by_tag.get(item["tag"], 0) + 1
    report = {
        "pbf_sha256": pbf_sha256,
        "total_routable_ways": total_ways,
        "unparsed_count": len(ordered),
        "by_reason": dict(sorted(by_reason.items())),
        "by_tag": dict(sorted(by_tag.items())),
        "items": ordered,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return report


def main(cache_dir: Path = Path("/tmp")) -> int:
    if not PBF.exists():
        print(f"error: {PBF} missing; see docs/DATA_SOURCES.md")
        return 2

    started = time.time()

    pass1_cache = cache_dir / f"gapeka_osm_ways_v{PASS1_SCHEMA_VERSION}.pkl"
    if pass1_cache.exists():
        print("pass 1: reusing cached ways")
        with pass1_cache.open("rb") as handle:
            pass1 = pickle.load(handle)
        ways = pass1["ways"]
        node_ids = pass1["node_ids"]
        unparsed_speed_tags = pass1.get("unparsed_speed_tags", [])
    else:
        print("pass 1: ways ...")
        ways_pass = WaysPass()
        ways_pass.apply_file(str(PBF), locations=False)
        ways = ways_pass.ways
        node_ids = ways_pass.node_ids
        unparsed_speed_tags = ways_pass.unparsed_speed_tags
        with pass1_cache.open("wb") as handle:
            pickle.dump(
                {
                    "schema_version": PASS1_SCHEMA_VERSION,
                    "ways": ways,
                    "node_ids": node_ids,
                    "unparsed_speed_tags": unparsed_speed_tags,
                },
                handle,
            )
        print(
            f"pass 1: {len(ways):,} ways, {len(node_ids):,} node ids, "
            f"{len(unparsed_speed_tags):,} unparsed speed tags ({time.time() - started:.0f}s)"
        )

    print("pass 2: nodes ...")
    nodes_pass = NodesPass(node_ids)
    nodes_pass.apply_file(str(PBF), locations=False)
    print(
        f"pass 2: {len(nodes_pass.ids):,} coords, "
        f"{len(nodes_pass.stations):,} stations ({time.time() - started:.0f}s)"
    )

    coords = [
        {"id": int(node_id), "lat": float(lat), "lon": float(lon)}
        for node_id, lat, lon in zip(nodes_pass.ids, nodes_pass.lat, nodes_pass.lon, strict=True)
    ]
    coord_index = {item["id"] for item in coords}
    usable = [w for w in ways if all(n in coord_index for n in w["nodes"])]
    usable_ids = {w["id"] for w in usable}
    usable_unparsed = [u for u in unparsed_speed_tags if u["way_id"] in usable_ids]

    pbf_sha = sha256_of(PBF)
    write_unparsed_report(usable_unparsed, pbf_sha, len(usable))

    payload = {
        "source": "Geofabrik Java extract",
        "retrieved": date.today().isoformat(),
        "pbf_sha256": pbf_sha,
        "license": "ODbL 1.0, © OpenStreetMap contributors",
        "ways": usable,
        "stations": nodes_pass.stations,
        "node_coords": coords,
    }
    OUT.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
    record_manifest(
        {
            "path": str(OUT),
            "source": "geofabrik_java",
            "url": "https://download.geofabrik.de/asia/indonesia/java/",
            "pbf_sha256": payload["pbf_sha256"],
            "license": "ODbL 1.0, © OpenStreetMap contributors",
            "retrieved": payload["retrieved"],
            "ways": len(usable),
            "stations": len(nodes_pass.stations),
            "nodes": len(coords),
        }
    )

    print(f"ways usable: {len(usable):,}")
    print(f"unparsed speed tags: {len(usable_unparsed):,} -> {UNPARSED_OUT}")
    print(f"output: {OUT} ({OUT.stat().st_size / 1e6:.1f} MB)")
    print(f"runtime: {time.time() - started:.0f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
