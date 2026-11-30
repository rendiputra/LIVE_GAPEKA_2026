# 013 — OpenFreeMap is the production basemap

Date: 2026-11-29
Status: accepted

## Context

The deployed site (`frontend/`, Workers Static Assets at
`live-ka.rendiputra-dev.workers.dev`) shipped OpenFreeMap vector tiles while
`docs/DEPLOY.md` still described the self-hosted Protomaps PMTiles plan from
ADR 009. That plan was written for the `web/` baseline, not for this tree, and
it left the production deployment undocumented.

## Decision

- `frontend/` uses OpenFreeMap vector tiles: `positron` by default, `liberty`
  selectable. No API key and no self-hosted tile archive.
- Terms relied on: free, no usage limit, commercial use allowed, attribution
  required, no SLA, donation-funded.
- Attribution is rendered by MapLibre and repeated in full in the "Tentang"
  modal. OpenRailwayMap overlays keep their OSM/ODbL attribution.
- `web/` keeps ADR 009 (self-hosted PMTiles) unchanged. It is the frozen Phase 6
  baseline, not the production site.

## Fallback

The basemap is one setting (`basemapStyleUrl` in `frontend/src/map/sources.ts`).
If OpenFreeMap is down or blocked:

1. MapLibre receives a plain background style after an 8 s style timeout or a
   failed style request.
2. Rails, stations and trains are our own sources and keep rendering on that
   background; the position engine is unaffected.
3. A quiet notice appears after a grace period, and disappears if a later
   basemap switch succeeds.
4. A prolonged outage can be handled by pointing the single setting at another
   vector style, or at a self-hosted PMTiles archive as in ADR 009.

## Consequences

- No tile hosting cost or range-request requirement for production.
- No SLA: the fallback is part of the product, not an afterthought.
- `docs/LEGAL_CHECKLIST.md` item 3 records the provider and its terms.
