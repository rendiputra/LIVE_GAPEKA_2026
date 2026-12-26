"""Phase 4: build a routed rail graph from the OSM extract and snap stations.

Deterministic. No geometry is ever invented: a route is either found on real OSM
rail, or the segment is marked with a quality tier that says what happened.

Graph model
-----------
- nodes are OSM node IDs, edges are consecutive node pairs inside a way;
- an edge carries its length in metres (haversine on the two node coordinates);
- directed edge metadata carries explicit OSM directional preference
  (``oneway`` / ``railway:preferred_direction``) and pure geometric Right-Hand
  Running (RHT) track-side classification (``right`` / ``left`` / ``middle`` /
  ``single``) per ADR 016.

Snapping
--------
A station is projected onto the nearest **edge** (not node), and the edge is split
at the projection so routed lengths stay accurate. Bands come from
``data/config/geometry.yaml``.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass, field

from pipeline.taspat import SPEED_TAG_KEYS, extract_way_speeds

EARTH_RADIUS_M = 6371008.8


def extract_way_direction(way: dict) -> tuple[str | None, str | None]:
    """Return explicit ``(fwd, bwd)`` direction preference from OSM tags.

    Precedence (ADR 016):
    1. ``oneway`` = ``yes|1|true`` -> ``('preferred', 'against')``;
       ``-1`` -> ``('against', 'preferred')``.
    2. ``railway:preferred_direction`` = ``forward`` -> ``('preferred', 'against')``;
       ``backward`` -> ``('against', 'preferred')``; ``both`` -> ``('both', 'both')``.
    3. ``oneway = no`` -> ``('both', 'both')``.
    4. Absent or unrecognised -> ``(None, None)`` (falls back to geometric RHT).
    """
    ow = (way.get("oneway") or "").strip().lower()
    if ow in ("yes", "1", "true"):
        return "preferred", "against"
    if ow == "-1":
        return "against", "preferred"

    raw_pref = way.get("preferred_direction") or way.get("railway:preferred_direction") or ""
    pref = raw_pref.strip().lower()
    if pref == "forward":
        return "preferred", "against"
    if pref == "backward":
        return "against", "preferred"
    if pref == "both" or ow == "no":
        return "both", "both"
    return None, None


def haversine_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lon1 = a
    lat2, lon2 = b
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    h = (
        math.sin(dlat / 2) ** 2
        + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2) ** 2
    )
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(h))


def project_point_to_segment(
    point: tuple[float, float],
    start: tuple[float, float],
    end: tuple[float, float],
) -> tuple[tuple[float, float], float, float]:
    """Project a point onto a segment in a local metric plane.

    Returns ``(projected_point, distance_m, t)`` where ``t`` in [0,1] is the
    fraction along the segment. The plane is a small equirectangular approximation
    around the point, which is accurate enough at the kilometre scale and keeps the
    maths dependency-free.
    """
    lat0 = math.radians(point[0])
    cos_lat = math.cos(lat0)

    def to_xy(coord: tuple[float, float]) -> tuple[float, float]:
        return (
            math.radians(coord[1] - point[1]) * cos_lat * EARTH_RADIUS_M,
            math.radians(coord[0] - point[0]) * EARTH_RADIUS_M,
        )

    px, py = to_xy(point)
    ax, ay = to_xy(start)
    bx, by = to_xy(end)

    abx, aby = bx - ax, by - ay
    length_sq = abx * abx + aby * aby
    if length_sq == 0:
        t = 0.0
    else:
        t = ((px - ax) * abx + (py - ay) * aby) / length_sq
        t = max(0.0, min(1.0, t))

    proj_x = ax + t * abx
    proj_y = ay + t * aby
    distance = math.hypot(px - proj_x, py - proj_y)

    # Convert the projected point back to lat/lon.
    lon = point[1] + math.degrees(proj_x / (cos_lat * EARTH_RADIUS_M))
    lat = point[0] + math.degrees(proj_y / EARTH_RADIUS_M)
    return (lat, lon), distance, t


@dataclass
class Edge:
    """One graph edge: two OSM nodes and the length between them."""

    a: int
    b: int
    length_m: float
    way_id: int
    maxspeed_kmh: int | float | None = None


def orient_geometry(segment: dict, from_code: str, to_code: str) -> list[list[float]]:
    """Return a segment's coordinates oriented from ``from_code`` to ``to_code``.

    Segments are stored once per undirected pair, keyed with ``from_code < to_code``.
    A hop travelling the other way MUST have its coordinates reversed, otherwise the
    concatenated trip polyline jumps back and forth between the two ends (observed:
    a 116.8 km trip drawn as 256.2 km).

    Ground truth is the segment's own ``from_code``: if it differs from the hop's
    origin, reverse.
    """
    coordinates = (segment.get("geometry") or {}).get("coordinates") or []
    if not coordinates:
        return []
    if segment["from_code"] == from_code:
        return coordinates
    return list(reversed(coordinates))


@dataclass
class SnapResult:
    """Where a station landed on the network."""

    code: str
    node_id: int | None
    lat: float | None
    lon: float | None
    snap_distance_m: float | None
    edge: tuple[int, int] | None
    band: str  # ok | review | rejected

    def as_dict(self) -> dict:
        return {
            "code": self.code,
            "node_id": self.node_id,
            "lat": self.lat,
            "lon": self.lon,
            "snap_distance_m": None
            if self.snap_distance_m is None
            else round(self.snap_distance_m, 1),
            "edge": None if self.edge is None else list(self.edge),
            "band": self.band,
        }


@dataclass
class RailGraph:
    """Adjacency structure over OSM rail nodes."""

    coords: dict[int, tuple[float, float]]
    adjacency: dict[int, list[Edge]] = field(default_factory=dict)
    way_of_edge: dict[tuple[int, int], int] = field(default_factory=dict)
    service_of_edge: dict[tuple[int, int], str] = field(default_factory=dict)
    maxspeed_of_edge: dict[tuple[int, int], int | float | None] = field(default_factory=dict)
    preferred_dir_of_edge: dict[tuple[int, int], str] = field(default_factory=dict)
    rht_side_of_edge: dict[tuple[int, int], str] = field(default_factory=dict)

    @classmethod
    def from_ways(cls, ways: list[dict], coords: dict[int, tuple[float, float]]) -> RailGraph:
        graph = cls(coords=coords)
        for way in ways:
            nodes = way["nodes"]
            if "maxspeed_forward_kmh" in way or "maxspeed_backward_kmh" in way:
                fwd_speed = way.get("maxspeed_forward_kmh")
                bwd_speed = way.get("maxspeed_backward_kmh")
            else:
                raw_tags = {k: str(way[k]) for k in SPEED_TAG_KEYS if way.get(k) is not None}
                _, fwd_speed, bwd_speed, _ = extract_way_speeds(raw_tags)

            fwd_dir, bwd_dir = extract_way_direction(way)

            for a, b in zip(nodes, nodes[1:], strict=False):
                if a not in coords or b not in coords:
                    continue
                length = haversine_m(coords[a], coords[b])
                if length <= 0:
                    continue
                graph.adjacency.setdefault(a, []).append(Edge(a, b, length, way["id"], fwd_speed))
                graph.adjacency.setdefault(b, []).append(Edge(b, a, length, way["id"], bwd_speed))
                graph.way_of_edge[(a, b)] = way["id"]
                graph.way_of_edge[(b, a)] = way["id"]
                service = way.get("service") or "mainline"
                graph.service_of_edge[(a, b)] = service
                graph.service_of_edge[(b, a)] = service
                graph.maxspeed_of_edge[(a, b)] = fwd_speed
                graph.maxspeed_of_edge[(b, a)] = bwd_speed
                if fwd_dir is not None:
                    graph.preferred_dir_of_edge[(a, b)] = fwd_dir
                if bwd_dir is not None:
                    graph.preferred_dir_of_edge[(b, a)] = bwd_dir
        return graph

    def classify_rht_sides(
        self,
        min_lat_m: float = 2.5,
        max_lat_m: float = 20.0,
        max_bearing_deg: float = 20.0,
    ) -> dict[tuple[int, int], str]:
        """Pure geometric Right-Hand Running (RHT) side classifier for mainline edges (ADR 016).

        For every directed mainline edge ``(u -> v)``, searches nearby parallel
        mainline edges from other ways (disjoint endpoints, bearing delta <=
        ``max_bearing_deg``, perpendicular lateral separation in
        ``[min_lat_m, max_lat_m]``):

        - parallel mainline on LEFT only  -> ``"right"``  (preferred for Indonesian RHT)
        - parallel mainline on RIGHT only -> ``"left"``   (oncoming track)
        - parallel mainlines on BOTH sides -> ``"middle"``
        - no parallel mainline            -> ``"single"``

        Deterministic, zero I/O. Stores and returns ``self.rht_side_of_edge``.
        """
        cos_thresh = math.cos(math.radians(max_bearing_deg))
        deg_lat_m = EARTH_RADIUS_M * math.pi / 180.0

        undirected: list[tuple[int, int, int]] = []
        seen_undir: set[tuple[int, int]] = set()
        for u in sorted(self.adjacency):
            for edge in self.adjacency[u]:
                key = (u, edge.b) if u < edge.b else (edge.b, u)
                if key in seen_undir:
                    continue
                if self.service_of_edge.get((u, edge.b)) != "mainline":
                    continue
                seen_undir.add(key)
                undirected.append((key[0], key[1], edge.way_id))

        cell = 0.0005  # ~55 m
        pad_deg = max(0.00025, (max_lat_m + 5.0) / deg_lat_m)
        grid: dict[tuple[int, int], list[int]] = defaultdict(list)

        edge_geom: list[tuple[float, float, float, float, int, int, int]] = []
        for idx, (u, v, wid) in enumerate(undirected):
            lat1, lon1 = self.coords[u]
            lat2, lon2 = self.coords[v]
            edge_geom.append((lat1, lon1, lat2, lon2, u, v, wid))
            min_i = int(math.floor((min(lat1, lat2) - pad_deg) / cell))
            max_i = int(math.floor((max(lat1, lat2) + pad_deg) / cell))
            min_j = int(math.floor((min(lon1, lon2) - pad_deg) / cell))
            max_j = int(math.floor((max(lon1, lon2) + pad_deg) / cell))
            for gi in range(min_i, max_i + 1):
                for gj in range(min_j, max_j + 1):
                    grid[(gi, gj)].append(idx)

        side_of_edge: dict[tuple[int, int], str] = {}
        for idx, (lat1, lon1, lat2, lon2, u, v, wid) in enumerate(edge_geom):
            mlat = 0.5 * (lat1 + lat2)
            mlon = 0.5 * (lon1 + lon2)
            deg_lon_m = deg_lat_m * math.cos(math.radians(mlat))

            dx = (lon2 - lon1) * deg_lon_m
            dy = (lat2 - lat1) * deg_lat_m
            seg_len = math.hypot(dx, dy)
            if seg_len < 1e-6:
                side_of_edge[(u, v)] = "single"
                side_of_edge[(v, u)] = "single"
                continue

            tx, ty = dx / seg_len, dy / seg_len
            nlx, nly = -ty, tx  # 90 deg CCW from tangent (left normal)

            gi = int(math.floor(mlat / cell))
            gj = int(math.floor(mlon / cell))
            candidates = grid.get((gi, gj), ())

            has_left = False
            has_right = False
            for cidx in candidates:
                if cidx == idx:
                    continue
                clat1, clon1, clat2, clon2, cu, cv, cwid = edge_geom[cidx]
                if cwid == wid:
                    continue
                if cu in (u, v) or cv in (u, v):
                    continue

                cdx = (clon2 - clon1) * deg_lon_m
                cdy = (clat2 - clat1) * deg_lat_m
                clen = math.hypot(cdx, cdy)
                if clen < 1e-6:
                    continue
                ctx, cty = cdx / clen, cdy / clen

                if abs(tx * ctx + ty * cty) < cos_thresh:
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

                lat_off = px * nlx + py * nly
                if lat_off > 0:
                    has_left = True
                elif lat_off < 0:
                    has_right = True

            if has_left and not has_right:
                cls_uv, cls_vu = "right", "left"
            elif has_right and not has_left:
                cls_uv, cls_vu = "left", "right"
            elif has_left and has_right:
                cls_uv, cls_vu = "middle", "middle"
            else:
                cls_uv, cls_vu = "single", "single"

            side_of_edge[(u, v)] = cls_uv
            side_of_edge[(v, u)] = cls_vu

        self.rht_side_of_edge = side_of_edge
        return side_of_edge

    @property
    def node_count(self) -> int:
        return len(self.adjacency)

    @property
    def edge_count(self) -> int:
        return sum(len(v) for v in self.adjacency.values()) // 2

    def edge_length(self, a: int, b: int) -> float:
        """Geometric length of the edge a->b (0 if absent)."""
        for edge in self.adjacency.get(a, []):
            if edge.b == b:
                return edge.length_m
        return 0.0

    def snap(
        self,
        code: str,
        point: tuple[float, float],
        accept_m: float,
        review_m: float,
        max_edges: int | None = None,
        pin_way: int | None = None,
    ) -> SnapResult:
        """Snap a station to the nearest edge, splitting it at the projection.

        A split inserts a synthetic node so a later route from this station
        measures the true remaining length instead of overshooting.

        ``pin_way`` (Q1a) forces the station onto that OSM way. On a double-track
        line the geometrically nearest edge can be a stub, and a pin is how a
        human says which track the station is really on. A pin farther than
        ``accept_m`` is NOT honoured: the normal nearest-edge snap is used, so a
        stale pin can never silently move a station.
        """
        if pin_way is not None:
            pinned: tuple[float, int, int, tuple[float, float]] | None = None
            for edges in self.adjacency.values():
                for edge in edges:
                    if edge.a > edge.b or edge.way_id != pin_way:
                        continue
                    projected, distance, _t = project_point_to_segment(
                        point, self.coords[edge.a], self.coords[edge.b]
                    )
                    if pinned is None or distance < pinned[0]:
                        pinned = (distance, edge.a, edge.b, projected)
            if pinned is not None and pinned[0] <= accept_m:
                distance, a, b, projected = pinned
                new_id = self._split_edge(a, b, projected)
                return SnapResult(
                    code, new_id, projected[0], projected[1], distance, (a, b), "ok_pinned"
                )

        best: tuple[float, int, int, tuple[float, float]] | None = None
        for edges in self.adjacency.values():
            for edge in edges:
                if edge.a > edge.b:
                    continue  # each undirected edge once
                projected, distance, _t = project_point_to_segment(
                    point, self.coords[edge.a], self.coords[edge.b]
                )
                if best is None or distance < best[0]:
                    best = (distance, edge.a, edge.b, projected)

        if best is None:
            return SnapResult(code, None, None, None, None, None, "rejected")

        distance, a, b, projected = best
        band = "ok" if distance <= accept_m else ("review" if distance <= review_m else "rejected")
        if band == "rejected":
            return SnapResult(code, None, None, None, distance, (a, b), band)

        # Split the edge at the projection: a -> new -> b.
        new_id = self._split_edge(a, b, projected)
        return SnapResult(code, new_id, projected[0], projected[1], distance, (a, b), band)

    def _split_edge(self, a: int, b: int, projected: tuple[float, float]) -> int:
        """Insert a synthetic node between a and b, returning its id.

        The original a-b edge is REPLACED by a-new and new-b, and the synthetic
        node is wired in both directions. Getting this wrong isolates the station
        from the network, which is exactly what an earlier version did.
        """
        new_id = self._next_synthetic()
        self.coords[new_id] = projected
        length_a = haversine_m(self.coords[a], projected)
        length_b = haversine_m(projected, self.coords[b])
        way = self.way_of_edge.get((a, b), 0)
        # Synthetic split edges inherit the original edge's service class and
        # directed maxspeed, so a station's own stub is not counted as unknown.
        service = self.service_of_edge.get((a, b), "mainline")
        speed_ab = self.maxspeed_of_edge.get((a, b))
        speed_ba = self.maxspeed_of_edge.get((b, a))
        pref_ab = self.preferred_dir_of_edge.get((a, b))
        pref_ba = self.preferred_dir_of_edge.get((b, a))
        side_ab = self.rht_side_of_edge.get((a, b))
        side_ba = self.rht_side_of_edge.get((b, a))

        # Remove the original edge in both directions.
        self.adjacency[a] = [e for e in self.adjacency.get(a, []) if not (e.a == a and e.b == b)]
        self.adjacency[b] = [e for e in self.adjacency.get(b, []) if not (e.a == b and e.b == a)]

        # Wire a -> new -> b and the reverse.
        self.adjacency[a].append(Edge(a, new_id, length_a, way, speed_ab))
        self.adjacency[b].append(Edge(b, new_id, length_b, way, speed_ba))
        self.adjacency[new_id] = [
            Edge(new_id, a, length_a, way, speed_ba),
            Edge(new_id, b, length_b, way, speed_ab),
        ]

        for key in ((a, new_id), (new_id, a), (b, new_id), (new_id, b)):
            self.way_of_edge[key] = way
            self.service_of_edge[key] = service
        self.maxspeed_of_edge[(a, new_id)] = speed_ab
        self.maxspeed_of_edge[(new_id, b)] = speed_ab
        self.maxspeed_of_edge[(b, new_id)] = speed_ba
        self.maxspeed_of_edge[(new_id, a)] = speed_ba
        if pref_ab is not None:
            self.preferred_dir_of_edge[(a, new_id)] = pref_ab
            self.preferred_dir_of_edge[(new_id, b)] = pref_ab
        if pref_ba is not None:
            self.preferred_dir_of_edge[(b, new_id)] = pref_ba
            self.preferred_dir_of_edge[(new_id, a)] = pref_ba
        if side_ab is not None:
            self.rht_side_of_edge[(a, new_id)] = side_ab
            self.rht_side_of_edge[(new_id, b)] = side_ab
        if side_ba is not None:
            self.rht_side_of_edge[(b, new_id)] = side_ba
            self.rht_side_of_edge[(new_id, a)] = side_ba
        self.way_of_edge.pop((a, b), None)
        self.way_of_edge.pop((b, a), None)
        self.maxspeed_of_edge.pop((a, b), None)
        self.maxspeed_of_edge.pop((b, a), None)
        self.preferred_dir_of_edge.pop((a, b), None)
        self.preferred_dir_of_edge.pop((b, a), None)
        self.rht_side_of_edge.pop((a, b), None)
        self.rht_side_of_edge.pop((b, a), None)
        return new_id

    _synthetic = 0

    def _next_synthetic(self) -> int:
        RailGraph._synthetic -= 1
        return RailGraph._synthetic

    def bridge_gaps(self, max_gap_m: float) -> int:
        """Join dangling endpoints that are closer than ``max_gap_m``.

        OSM frequently digitises two ways that meet at a few metres without
        sharing a node; the network then looks disconnected even though the track
        is continuous. Bridging only (a) endpoints of degree 1 and (b) gaps under
        the configured limit keeps this honest: a real missing line is far larger.

        Returns the number of bridges added. Every bridge is a synthetic edge and
        is reported, so it is never invisible.
        """
        if max_gap_m <= 0:
            return 0

        dangling = [node for node, edges in self.adjacency.items() if len(edges) == 1]
        bridged = 0
        used: set[int] = set()

        # Grid index so this stays O(n) rather than O(n^2) for ~300 endpoints.
        cell = 0.0005  # ~55 m in lat, ~50 m in lon at Java latitudes
        grid: dict[tuple[int, int], list[int]] = {}
        for node in dangling:
            lat, lon = self.coords[node]
            grid.setdefault((int(lat / cell), int(lon / cell)), []).append(node)

        for node in dangling:
            if node in used:
                continue
            lat, lon = self.coords[node]
            gi, gj = int(lat / cell), int(lon / cell)
            best: tuple[float, int] | None = None
            for di in (-1, 0, 1):
                for dj in (-1, 0, 1):
                    for other in grid.get((gi + di, gj + dj), []):
                        if other == node or other in used:
                            continue
                        gap = haversine_m(self.coords[node], self.coords[other])
                        if gap <= max_gap_m and (best is None or gap < best[0]):
                            best = (gap, other)
            if best is None:
                continue
            gap, other = best
            self.adjacency[node].append(Edge(node, other, gap, 0, None))
            self.adjacency[other].append(Edge(other, node, gap, 0, None))
            self.way_of_edge[(node, other)] = 0
            self.way_of_edge[(other, node)] = 0
            # A synthetic topology repair is mainline-equivalent for reporting.
            self.service_of_edge[(node, other)] = "gap_bridge"
            self.service_of_edge[(other, node)] = "gap_bridge"
            self.maxspeed_of_edge[(node, other)] = None
            self.maxspeed_of_edge[(other, node)] = None
            used.add(node)
            used.add(other)
            bridged += 1
        return bridged
