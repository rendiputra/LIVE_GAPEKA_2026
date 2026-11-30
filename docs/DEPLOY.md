# Deploy — static hosting

The web app is a static bundle. There is no server, no database, and no runtime
API.

## Build

`frontend/` is the deployed app:

```bash
make export-frontend  # frontend/public/data/ (gitignored, generated)
make frontend-build   # frontend/dist/        (gitignored, generated)
```

`frontend/dist/` is the only artefact to publish. It is uploaded as Workers
Static Assets (the hostname is a `*.workers.dev` Worker, not a Pages project)
and served with `frontend/public/_headers`.

`web/` is the frozen Phase 6 baseline:

```bash
make export-web      # web/public/data/  (gitignored, generated)
make web-build       # web/dist/         (gitignored, generated)
```

## Cache headers

`frontend/public/_headers` ships inside `dist/`:

| Path | Cache-Control |
|---|---|
| `/assets/*` | `public, max-age=31536000, immutable` |
| `/data/*` (content-hashed) | `public, max-age=31536000, immutable` |
| `/data/manifest.json` | `no-cache` |
| `/`, `/index.html` | `no-cache` |

Without the manifest rule a deploy stays invisible until the browser decides to
revalidate; without the immutable rules every visit revalidates ~1 MB of JS.
The same file adds `nosniff`, `Referrer-Policy` and `X-Frame-Options`.

## Hosting

Production is a Cloudflare Worker with static assets at
`live-ka.rendiputra-dev.workers.dev`. `frontend/wrangler.jsonc` declares the
worker (`live-ka`) and the asset directory (`./dist`).

```bash
cd frontend
npx wrangler login          # once
npx wrangler deploy         # uploads dist/ (including _headers)
```

`npx wrangler deploy --dry-run` validates the config without uploading. The
dashboard path is equivalent: Workers & Pages → `live-ka` → create a deployment
→ upload the contents of `frontend/dist`.

Requirements for any other host:

1. Serve `index.html` for `/`.
2. Serve `data/*.json` as `application/json`; content-hashed files immutable,
   `manifest.json` `no-cache`.
3. HTTPS: the Web Worker and the data fetch need a secure context in practice.

## Basemap — production uses OpenFreeMap (ADR 013)

`frontend/` loads OpenFreeMap vector tiles: `positron` by default, `liberty`
selectable. There is no API key and no self-hosted tile archive. The rail
overlays (Infrastruktur, Max Speed) come from OpenRailwayMap and are off by
default.

Terms relied on: free, no usage limit, commercial use is allowed, attribution is
required, there is **no SLA**, and the service is donation-funded. MapLibre
renders the attribution; the full text and the data hash are in the "Tentang"
modal.

The basemap is one setting, `basemapStyleUrl` in `frontend/src/map/sources.ts`.

### Fallback if OpenFreeMap is down or blocked

1. A failed style request, or no style after 8 s, switches MapLibre to a plain
   background style. Rails, stations and trains are our own sources, so the app
   keeps working; positions are unaffected.
2. The status pill shows a quiet notice after a grace period ("Peta dasar tidak
   termuat"), never the fatal card.
3. A later basemap switch retries and clears the notice when it succeeds.
4. For a long outage, point `basemapStyleUrl` at another vector style, or at a
   self-hosted PMTiles archive as described below, rebuild and redeploy. This is
   a one-setting change, not a code change.

OpenRailwayMap overlay failures never affect the base map or the trains.

## `web/` baseline — self-hosted PMTiles (ADR 009, frozen)

`web/` is not the production site. Its tile plan is kept for the archive:

```bash
make basemap     # web/public/tiles/java.pmtiles + self-hosted glyphs/sprites
make web-build
```

`make basemap` pulls a Java extract from the Protomaps daily planet build using
`pmtiles extract` and records the build date in `web/public/tiles/manifest.json`.

| `VITE_TILE_MODE` | Source | Allowed |
|---|---|---|
| `pmtiles` (default) | self-hosted `tiles/java.pmtiles` | production |
| `osm` | public `tile.openstreetmap.org` raster | **development only** |

A production `vite build` fails if `VITE_TILE_MODE=osm`; the OSM Foundation's
tile usage policy forbids that traffic.

### R2 deploy scripts (dry-run by default)

```bash
python -m pipeline.deploy_r2 plan            # sizes + the full plan
python -m pipeline.deploy_r2 upload --dry-run
python -m pipeline.deploy_r2 cors --dry-run
python -m pipeline.deploy_r2 rollback --dry-run
```

`--apply` performs the upload and refuses unless `R2_SITE_BUCKET` and
`R2_TILE_BUCKET` are set.

`java.pmtiles` is ~260 MB and needs Range support, so it lives on object storage,
not on the site origin. Upload the archive and `tiles/assets/**`, enable Range
(`curl -r 0-99 -o /dev/null -w "%{http_code}" <url>` must print `206`), set CORS,
cache with a dated filename, then point `PMTILES_URL` at the bucket and rebuild.

### Rollback (Cloudflare Worker)

1. Dashboard: Workers & Pages → `live-ka` → Deployments → pick the previous
   deployment → **Rollback**.
2. CLI: `npx wrangler deployments list`, then
   `npx wrangler rollback <deployment-id>`.
3. Data files are content-hashed and immutable; the previous build embeds its
   own hashed URLs, so a code rollback also serves the data that build shipped.
4. Verify: `curl -sI <url>/data/manifest.json | grep -i cache-control` and open
   Tentang to read the data hash and build id.

## Legal items

Before public release, work through `docs/LEGAL_CHECKLIST.md`. Nothing there is
resolved by this repository.
