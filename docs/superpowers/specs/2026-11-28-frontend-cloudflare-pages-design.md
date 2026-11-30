# Design — Dokumentasi frontend + deploy Cloudflare Pages

Tanggal: 2026-11-28
Status: menunggu persetujuan

## Tujuan

1. `frontend/README.md` menjadi dokumentasi frontend yang benar-benar dipakai:
   arsitektur, alur data, perintah, testing, perilaku, batasan.
2. `docs/DEPLOY_CLOUDFLARE_PAGES.md` menjelaskan dua jalur deploy yang dipilih:
   **A. direct upload** dan **B. Git integration + data dari GitHub**.

Non-goals: tidak membuat project Cloudflare, tidak mengubah akun, tidak
menyentuh `web/`, tidak mengubah data pipeline, bukan keputusan go-live publik
(item legal masih OPEN).

## Kendala yang membentuk desain

1. `frontend/public/data/` dan `data/gapeka.db` gitignored. Build Cloudflare
   dari repo tidak bisa menghasilkan data sendiri.
2. Cloudflare: project **Direct Upload tidak bisa diubah menjadi Git
   integration**. Jadi A dan B butuh dua project terpisah.
3. Repo publik (`rendiputra/LIVE_GAPEKA_2026`), jadi release asset bisa diunduh
   build Cloudflare tanpa token.
4. Build image v3: Node 22.23.4, pnpm 10.11.1. `packageManager` di
   `package.json` adalah pnpm 10.8.1, jadi versi di-pin lewat env
   `PNPM_VERSION`.
5. `_headers` hanya dibaca Cloudflare dari direktori output; file ini harus
   ikut ter-build (taruh di `frontend/public/`).

## Keputusan

### Dua project

| Project | Sumber | URL |
|---|---|---|
| `live-gapeka-dev` | Direct Upload (A) | `live-gapeka-dev.pages.dev` |
| `live-gapeka` | Git integration (B) | `live-gapeka.pages.dev` + preview per branch |

Nama bisa diganti sebelum dibuat.

### A — direct upload

Build di mesin yang punya `data/gapeka.db`, lalu unggah `frontend/dist`.
Cocok untuk dev cepat; setiap deploy memakai data yang sedang ada di mesin.
`wrangler pages dev frontend/dist` untuk preview lokal yang meniru Pages.

### B — Git integration + data dari GitHub Releases

Data dipublikasikan sebagai satu arsip release, dan repo menyimpan **pointer**
ke arsip itu (bukan datanya):

- `frontend/data-release.json` (tracked): `content_hash` + `url` aset release.
- `make frontend-data-pack` membuat `frontend/public/data-<hash>.tar.gz`
  (gitignored) dan memperbarui pointer.
- `frontend/scripts/fetch-data.mjs` mengunduh arsip, mengekstrak ke
  `public/data`, dan **memverifikasi** `manifest.content_hash` sama dengan
  pointer; gagal keras kalau beda.
- Build command Cloudflare: `pnpm fetch-data && pnpm build`, root `frontend`,
  output `dist`. Env: `NODE_VERSION`, `PNPM_VERSION`,
  `SKIP_DEPENDENCY_INSTALL=1`.

Keuntungan: commit ↔ hash data tercatat; push memicu build; tidak perlu
mengubah env tiap kali data berubah. Konsekuensi: publish release adalah
langkah manual dari mesin yang punya DB.

### Header cache

`frontend/public/_headers`:

- `/assets/*` dan `/data/*` immutable (nama ber-hash);
- `/data/manifest.json` dan `/` no-cache;
- header keamanan dasar (`nosniff`, `Referrer-Policy`, `X-Frame-Options`).

CSP tidak ditambahkan: MapLibre memakai worker/blob dan tile lintas origin;
CSP harus diuji tersendiri, bukan bagian dari tugas dokumentasi ini.

### Dokumentasi

- `frontend/README.md` ditulis ulang (Indonesia, istilah teknis Inggris):
  status, arsitektur, data contract, perintah, testing, perilaku, a11y,
  troubleshooting.
- `docs/DEPLOY_CLOUDFLARE_PAGES.md` (Indonesia): prasyarat, dua jalur,
  langkah verifikasi, rollback, troubleshooting, batas paket gratis.
- `docs/decisions/012-cloudflare-pages-deploy.md` (Inggris, mengikuti ADR
  lain): keputusan dua project + pointer data + header.
- `docs/DEPLOY.md` diberi tautan ke dokumen baru (tidak diubah isinya).

Angka yang dikutip diambil dari `data/review/frontend_verification.json`.

## Pertanyaan terbuka

1. **Publish release sekarang?** Saya bisa membuat
   `gh release create data-<hash>` (repo publik, aset ~1 MB) supaya jalur B
   langsung bisa dipakai dan pointer yang di-commit menunjuk ke aset nyata.
   Alternatif: saya hanya menyiapkan `data-release.example.json` + perintahnya,
   dan Anda yang mem-publish.
2. Nama project `live-gapeka-dev` / `live-gapeka` — atau mau nama lain?

## Verifikasi

- `pnpm build` (termasuk `tsc`) dan isi `dist/_headers`.
- `node scripts/fetch-data.mjs` diuji dengan URL `file://` ke arsip lokal
  (ekstraksi + verifikasi hash), tanpa jaringan.
- `make frontend-test` tetap hijau.
- Tidak ada deploy ke Cloudflare dalam tugas ini.
