"""OSM rail speed-limit (*taspat*) tag parsing and segment speed-profile helpers.

Pure functions — no I/O, no network, no clock.

Hard Rule 1 applies strictly: absent, non-numeric, non-metric, or conditional
OSM tags are NEVER guessed. They parse to ``None`` and are returned in the
unparsed log so the pipeline can write ``data/review/taspat_unparsed_tags.json``.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping

# Explicit OSM speed tags documented in ADR 014.
SPEED_TAG_KEYS = (
    "maxspeed",
    "maxspeed:forward",
    "maxspeed:backward",
    "railway:maxspeed",
)

FORWARD_PRECEDENCE = ("maxspeed:forward", "railway:maxspeed", "maxspeed")
BACKWARD_PRECEDENCE = ("maxspeed:backward", "railway:maxspeed", "maxspeed")

# Numeric value with optional metric km/h suffix (e.g. "30", "30 km/h", "75.5kph").
_KMH_RE = re.compile(
    r"^\s*([+-]?\d+(?:\.\d+)?)\s*(?:km\s*/\s*h|kmh|kph)?\s*$",
    re.IGNORECASE,
)
_OTHER_UNIT_RE = re.compile(r"^\s*[+-]?\d+(?:\.\d+)?\s*([a-zA-Z/]+)\s*$")


def _normalize_number(value: float) -> int | float:
    """Store whole numbers as int for compact, clean JSON; keep decimals as float."""
    if value.is_integer():
        return int(value)
    return round(value, 3)


def parse_maxspeed_kmh(raw: str | int | float | None) -> tuple[int | float | None, str | None]:
    """Parse one OSM speed tag value into km/h.

    Returns ``(speed_kmh, reject_reason)``:
    - absent / empty -> ``(None, None)``
    - valid positive km/h -> ``(number, None)``
    - invalid / conditional / unsupported unit -> ``(None, reason)``
    """
    if raw is None:
        return None, None
    if isinstance(raw, bool):
        return None, "non_numeric"
    if isinstance(raw, (int, float)):
        fval = float(raw)
        if not math.isfinite(fval) or fval <= 0:
            return None, "non_positive"
        return _normalize_number(fval), None

    text = str(raw).strip()
    if not text:
        return None, None

    if "@" in text:
        return None, "conditional"
    if ";" in text or "|" in text:
        return None, "multi_value"

    match = _KMH_RE.match(text)
    if match:
        fval = float(match.group(1))
        if not math.isfinite(fval) or fval <= 0:
            return None, "non_positive"
        return _normalize_number(fval), None

    if _OTHER_UNIT_RE.match(text):
        return None, "unsupported_unit"

    return None, "non_numeric"


def extract_way_speeds(
    tags: Mapping[str, str],
) -> tuple[dict[str, str], int | float | None, int | float | None, list[dict]]:
    """Extract raw speed tags and directional numeric limits (km/h) from OSM way tags.

    Returns ``(raw_tags, forward_kmh, backward_kmh, unparsed_records)``:
    - ``raw_tags``: dict of present non-empty speed-related tags on the way.
    - ``forward_kmh``: resolved limit along way node order, or ``None``.
    - ``backward_kmh``: resolved limit against way node order, or ``None``.
    - ``unparsed_records``: list of ``{"tag", "raw", "reason"}`` for any tag
      that could not be cleanly parsed (including conditional tags).

    Precedence:
    - forward:  ``maxspeed:forward`` > ``railway:maxspeed`` > ``maxspeed``
    - backward: ``maxspeed:backward`` > ``railway:maxspeed`` > ``maxspeed``

    If a higher-precedence tag is present on the way but unparseable, that
    direction resolves to ``None`` rather than guessing from a lower tag.
    """
    raw_tags: dict[str, str] = {}
    parsed: dict[str, int | float | None] = {}
    unparsed: list[dict] = []

    for key in sorted(tags):
        val = tags[key]
        if val is None or not str(val).strip():
            continue
        lower = key.lower()
        if key in SPEED_TAG_KEYS:
            raw_str = str(val).strip()
            raw_tags[key] = raw_str
            num, reason = parse_maxspeed_kmh(raw_str)
            parsed[key] = num
            if reason is not None:
                unparsed.append({"tag": key, "raw": raw_str, "reason": reason})
        elif "maxspeed" in lower:
            raw_str = str(val).strip()
            raw_tags[key] = raw_str
            reason = "conditional_tag" if "conditional" in lower else "unsupported_speed_tag"
            unparsed.append({"tag": key, "raw": raw_str, "reason": reason})

    def _resolve(keys: tuple[str, ...]) -> int | float | None:
        for key in keys:
            if key in raw_tags:
                return parsed.get(key)
        return None

    return raw_tags, _resolve(FORWARD_PRECEDENCE), _resolve(BACKWARD_PRECEDENCE), unparsed


def compress_speed_profile(
    spans: Iterable[tuple[float, int | float | None]],
    total_length_m: float | None = None,
) -> list[list[float | int | None]]:
    """Compress ``(length_m, maxspeed_kmh_or_null)`` hops into ``[[end_s_m, limit], ...]``.

    - Adjacent spans with identical limits (including adjacent ``None``) are merged.
    - Distances are cumulative in metres, rounded to 0.1 m.
    - If ``total_length_m`` is provided, the final entry's ``end_s_m`` is pinned to
      ``round(total_length_m, 1)`` so the profile matches the segment's ``length_m``.
    - Returns ``[]`` if no positive-length spans exist.
    """
    merged: list[list[float | int | None]] = []
    cum = 0.0
    for length_m, limit in spans:
        if length_m <= 0:
            continue
        cum += float(length_m)
        if merged and merged[-1][1] == limit:
            merged[-1][0] = cum
        else:
            merged.append([cum, limit])

    if not merged:
        return []

    final_end = round(float(total_length_m), 1) if total_length_m is not None else round(cum, 1)

    # Round cumulative distances and eliminate zero-width intervals caused by
    # sub-0.05 m split stubs, then re-merge if removal makes two equal limits adjacent.
    rounded: list[list[float | int | None]] = []
    prev_end = 0.0
    last_idx = len(merged) - 1
    for idx, (raw_end, limit) in enumerate(merged):
        end_s = final_end if idx == last_idx else round(float(raw_end), 1)
        if end_s <= prev_end and idx < last_idx:
            continue
        if end_s < prev_end:
            end_s = prev_end
        if rounded and rounded[-1][1] == limit:
            rounded[-1][0] = end_s
        else:
            rounded.append([end_s, limit])
        prev_end = end_s

    if rounded:
        rounded[-1][0] = final_end
    return rounded


def reverse_speed_profile(
    profile: list[list[float | int | None]],
    total_length_m: float,
) -> list[list[float | int | None]]:
    """Mirror a canonical ``A -> B`` speed profile to ``B -> A`` across ``total_length_m``.

    For symmetric ways (``maxspeed:forward == maxspeed:backward``), reversing the
    intervals in distance produces the exact profile traversed when ``reversed = 1``.
    """
    if not profile:
        return []
    length = round(float(total_length_m), 1)
    intervals: list[tuple[float, int | float | None]] = []
    prev_end = 0.0
    last_idx = len(profile) - 1
    for idx, entry in enumerate(profile):
        end_s = length if idx == last_idx else float(entry[0])
        span_len = max(0.0, end_s - prev_end)
        intervals.append((span_len, entry[1]))
        prev_end = end_s

    intervals.reverse()
    return compress_speed_profile(intervals, total_length_m=length)
