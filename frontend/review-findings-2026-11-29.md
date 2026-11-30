# Temuan code review — PR #1 (feat/frontend-revamp) — 2026-11-29 (direvisi)

Reviewer awal: general subagent, base `937138a`, head `ddda028`.
Kalibrasi ulang oleh sesi utama terhadap `AGENTS.md` (Hard Rules §2 + amendment
2026-11-23, Phase 6, Phase 7, §8) dan eksekusi nyata. Tidak ada perubahan kode.

Aturan severitas yang dipakai sekarang: sumbu terpisah `merge-blocker` /
`launch-blocker` / bukan-blocker. PR ini draft dan eksplisit "Not for merge
until launch checklist closed", jadi gate legal adalah launch-blocker.

**Ringkasan**: tidak ada satu pun merge-blocker. 2 launch-blocker (legal;
menit pertama boot tidak punya kartu `failed` bila worker mati).
`enforce_effective_from` diklasifikasikan sebagai keputusan manusia.
Angka yang dikutip diambil dari artefak `data/review/*` atau output sesi ini.

---

## 1. Keputusan manusia (bukan temuan kode)

| ID | Item | Konsekuensi tiap opsi | Status |
|---|---|---|---|
| H1 | Legal: `docs/LEGAL_CHECKLIST.md:8` (Gapeka rights) dan `:14` (trademark) OPEN; `:9` DRAFTED | Tanpa keputusan tertulis, publikasi berisiko takedown/notice. Perlu keputusan manusia, bukan kode. | **Launch-blocker** |
| H2 | `enforce_effective_from` | AGENTS.md §5/Agarren: default `false` saat development; saat rilis produksi harus sadar diset `true` atau `false` dan dicatat di ADR. `frontend/src/App.tsx:134` hard-code `false` dan `frontend/src/engine/schedule.ts:25,48` hanya dipakai test. Jadi ini **keputusan yang belum dicatat**, bukan bug wiring. | **Launch-blocker** (keputusan) |
| H3 | Sourcemap produksi (`frontend/vite.config.ts:35` `sourcemap: true`) | Tradeoff debugging vs ukuran/paparan kode. Rekomendasi: matikan untuk produksi; jangan putuskan sepihak. | Bukan-blocker |
| H4 | Kebijakan CSP final (`frontend/public/_headers`) | Perlu dirancang agar worker (`worker-src`), tile OpenFreeMap, style MapLibre tetap jalan; verifikasi via `make smoke-prod`. | Bukan-blocker |
| H5 | Setup CI | Siapkan draf workflow; runner/secrets perlu persetujuan. | Bukan-blocker |

Tentang banner: penghapusan `PreviewBanner` sudah benar menurut Hard Rule 6
(amendment 2026-11-23, `frontend/` pakai pill + modal Tentang). **Tidak ada
usulan untuk mengembalikannya.** Yang tersisa adalah memastikan pill
`Live (Estimasi) · HH:MM WIB` tetap menyatakan status estimasi di semua
kondisi (sebelum/sesudah 2026-12-01), yang sudah terverifikasi di §4.

---

## 2. Temuan

| ID | Severity | Axis | Confidence | file:line | Reproduksi | Dampak ke user |
|---|---|---|---|---|---|---|
| F1 | Important | **launch-blocker** | Verified | `frontend/src/worker/client.ts:98`, `frontend/src/App.tsx:207-313` | Jalankan e2e reproduksi "worker returns garbage JS MIME" (route intercept `positions.worker-*.js` → 200 `application/javascript`, body `{}`). Output di §4. | Worker mati → UI stuck di `Memuat…` selamanya, tanpa kartu failed dan tanpa tombol reload. Ini jalur utama menit pertama → gagal total, diam-diam. |
| F2 | Minor | bukan-blocker | Verified | `frontend/src/App.tsx:230-238` (`JSON.parse(response.snapshotMetaJson)` / `stationsJson`) | Jalankan e2e reproduksi "stations.json is corrupt JSON" (route intercept `/data/stations.json` → body `not json`). Output di §4. | Data korup **tidak** keluar dari state machine: boot tetap mencapai `ready` dan peta render (105 KA). Lapisan main-thread menelan kegagalan data — ini **sudah ditangani**; laporan awal "uncaught dan keluar dari state machine" tidak akurat. |
| F3 | Minor | bukan-blocker | Verified | `frontend/src/worker/coalesce.ts:37` (`catch {}`) | Buka file; tidak ada throw → `catch` tidak pernah terpancing. Lihat analisis di §5. | Kegagalan `positionsAt` di worker menelan satu frame dan surface-nya diam (konsol kosong). Tidak mengunci loop: submission berikutnya tetap diproses. Perilaku benar untuk jalur utama; yang kurang hanya observabilitas. |
| F4 | Minor | bukan-blocker | Verified | `frontend/src/components/AboutModal.tsx:27,185` + `frontend/src/components/controls.tsx:126-230` | Buka file. | `VITE_CONTACT_URL` dirender ke `href` tanpa validasi skema; link eksternal pakai `rel="noreferrer"` tanpa `noopener`. Sisa risiko kecil karena build-time saja. |
| F5 | Minor | bukan-blocker | Verified | `frontend/src/components/AboutModal.tsx:32-47`, `frontend/src/components/controls.tsx:126-143` | Buka file; uji keyboard manual. | Tidak ada focus trap: Tab bisa keluar dari belakang modal/popover. Fokus dikembalikan ke pemicu (sudah ada: `opener?.focus()` / `triggerRef`), Escape sudah ada, `FilterPopover` punya outside-click (`controls.tsx:279-294`), `LayersPopover` tidak. |
| F6 | Minor | bukan-blocker | Verified | `frontend/src/map/LiveMap.tsx:366-380` + `:609-617` | Buka file; axe 0 violations (`data/review/frontend_axe.json`). | Seleksi kereta/stasiun pointer-only di peta; search adalah satu-satunya jalur keyboard. WCAG 2.1.1 bermasalah untuk "pilih kereta / buka board / ubah waktu lewat keyboard penuh" — tapi axe lolos dan search+keyboard tersedia. |
| F7 | Minor | bukan-blocker | Verified | `frontend/src/App.tsx:329-363` | `data/review/frontend_perf.json`, `data/review/frontend_lighthouse.json` (§4). | 1 Hz live / 4 Hz sim sudah dipakai (bukan 60 fps — komentar di `App.tsx:349-351` menjelaskan ini disengaja untuk menghindari ~9 s blocking). TBT masih tinggi di throttling mobile, tapi ini soal jank, bukan fungsional. |
| F8 | Minor | bukan-blocker | Verified | shininess — deadcode | Grep di sesi ini (§4). | Surface mati / menyesatkan pembaca; tidak berdampak ke user. |
| F9 | Minor | bukan-blocker | Inferred | `frontend/src/map/tween.ts:19-50` | Buka file (analisis statis, belum ada eksekusi). | Tween linear antar sampel fitur; bila satu sampel hilang/rusak, `previous.get(...)` → `undefined` → fitur dikembalikan apa adanya (tidak patah). Risiko sebenarnya: sampel yang jauh (teleport/wrap `day_offset`) akan di-tween seolah-olah bergerak, tanpa guard jarak. Belum dibuktikan meledak; label "Inferred". |
| F10 | Minor | bukan-blocker | Verified | `frontend/src/map/LiveMap.tsx` (tidak ada `webglcontextlost`) | Grep sesi ini (§4). | Context WebGL hilang → peta hitam diam-diam, tanpa pemulihan di UI. |

---

## 3. Angka yang dikutip (dari artefak, bukan hitungan manual)

`data/review/frontend_lighthouse.json` (mobile 390x844, tile diblokir — deskripsi
shell + payload jadwal):
- `total_blocking_time_ms`: 4992.999999999999
- `largest_contentful_paint_ms`: 905.5150000000001
- `performance` score: 70

`data/review/frontend_perf.json` (kondisi: Lighthouse 13.x mobile, throttling
4x CPU / 1.6 Mbps / 150 ms RTT; server sama; tiles real OpenFreeMap;
`before` = dist di `25f81f3`, `after` = bundle yang fixed):
- before `median.tbt_ms`: 132932
- after `median.tbt_ms`: 27286
- after `median.lcp_ms`: 904
- `conditions.server` mencatat data content hash `2f8588adc0168c0e`

`data/review/frontend_axe.json`: 6 state, `total_violations` 0,
`total_serious_or_critical` 0.

Output sesi ini:
- `pnpm exec vitest run`: **25 files, 292 tests passed** (Duration 4.57s)
- `pnpm exec tsc --noEmit`: exit 0
- Bundle di `frontend/dist/assets/`: `index-CJZTe8cM.js` 297916 byte,
  `maplibre-Bz0pvwo7.js` 1054235 byte, `positions.worker-EcMn10aF.js` 14216 byte.
  (Sebelumnya di PR description: index 89.90 kB gzip, maplibre 285.04 kB gzip.)

---

## 4. Verifikasi ulang tiga temuan Important (eksekusi nyata)

### F1 — worker mati (Verified)
Reproduksi: Playwright `page.route(/positions\.worker-.*\.js$/)` → 200
`application/json` body `{}`; `page.goto("/")`; tunggu 10 s.

```
WORKER-GARBAGE STATE: {"boot": "loading", "pill": true, "errorCard": false,
  "empty": false,
  "snippet": "OpenFreeMap © OpenMapTiles Data from OpenStreetMap\nCari KA, nama
  kereta atau stasiun\nLive (Estimasi) · 22:09 WIB\n29 Nov 2026\nMemuat…\n−15m…"}
```

Console: hanya warning WebGL `GL_CLOSE_PATH_NV` (SwiftShader) + preload
manifest. Tidak ada error worker yang diteruskan ke UI. **Konfirmasi: boot
tetap `loading`, tidak ada kartu `failed`, tidak ada tombol reload.**

### F2 — JSON.parse korup (Verified, laporan awal dikoreksi)
Reproduksi: `page.route(/\/data\/stations\.json$/)` → body `not json`;
tunggu 10 s.

```
STATIONS-CORRUPT STATE: {"boot": "ready", "pill": true, "errorCard": false,
  "snippet": "…\nLive (Estimasi) · 22:09 WIB\n29 Nov 2026\n105 KA\n−15m…"}
```

Boot tetap `ready`; peta render 105 KA. Jadi `JSON.parse` yang "korup" **tidak**
mengeluarkan app dari state machine — asumsi laporan awal salah.

### F3 — `catch {}` di coalesce (Verified via L1)
Reproduksi yang dicoba: `page.route` → worker mengembalikan posisi (valid)
tetapi payload workaitu kosong. Hasil: boot `ready`, console bersih,
tidak ada kolom `onerror` maupun `onmessageerror` di client
(`client.ts` hanya `addEventListener("message")`).

L1 (logika): `coalesce.ts:37` menangkap throw dari `process(next.value)` **di
sini, di dalam worker**. Loop tidak pernah terkunci: `while (pending !== null)`
lanjut ke submission berikutnya. Jadi "map freeze di frame terakhir" tidak
terjadi untuk kegagalan posisi. Yang benar-benar kurang: **kegagalan worker
pada level script (404/MIME/CSP-block) tidak pernah diteruskan** — itu F1.

---

## 5. Checklist audit tambahan (§2 sesi ini)

### Boot & lifecycle (React 19)
- State machine `booting → loading → ready | failed` (`App.tsx:55`). Semua jalur
  gagal **yang lewat worker channel** (`onError` `fatal`) sampai ke `failed`
  (kartu error `role="alert"` + tombol "Muat ulang" → `window.location.reload()`,
  `App.tsx:842-864`). Jalur yang **tidak** sampai: kegagalan script worker
  (F1) dan `webglcontextlost` (F10). Tidak ada watchdog/timeout di mana pun.
- Cleanup: `worker.terminate()` di unmount (`App.tsx:311`, `client.ts:152`),
  `map.remove()` (`LiveMap.tsx:406`), `cancelAnimationFrame` (`App.tsx:369`).
  `StrictMode` aktif (`main.tsx:14`); tidak ditemukan worker/map ganda — effect
  guard `cancelled` + terminate berjalan. **Checked-clean.**
- Race/stale: guard request id per stream (`client.ts:58-92`, `latestPositions` /
  `latestBoard`, `tokenrequestid` drop di dispatch). Dijaga oleh test
  `client.test.ts:61` "keeps a board answer alive…". **Checked-clean.**

### Worker & geometri
- `transfer`/transferable: **tidak ditemukan** di `frontend/src` (grep kosong).
  Stream JSON lewat `postMessage` (`snapshotMetaJson`, `stationsJson`,
  `railJson`). Tidak ada detached buffer issue karena memang tidak ada transfer.
- Error dari worker (`onerror`/`onmessageerror`): **tidak ada listener** —
  itu F1. **Finding.**

### Marker tweening & mesin posisi
- `tween.ts` murni tampilan (interpolasi `lat/lon` + bearing di main thread,
  tanpa sentuh React state). Jalur estimasi (`engine/position.ts`, `App.tsx`
  loop) tidak memanggil `Date.now()` di dalam fungsi estimasi — `Date.now()`
  dipakai untuk menggerakkan clock dan interval request, bukan di `positionsAt`.
  Hard Rule 3 terjaga. **Checked-clean.**
- Tween tidak menembus lompatan besar? **Finding (F9)** — tidak ada guard jarak;
  fitur yang hilang di sampel dikembalikan mentah (aman), tapi fitur yang
  "berpindah jauh" (wrap `day_offset`, scrub) akan di-tween seolah bergerak.
- `has_untimed_markers` label "coarser estimate" (**Verified**):
  - `TrainInspector.tsx:196-200` badge "Estimasi kasar" saat
    `trip.hasUntimedMarkers`.
  - `StationBoard.tsx:118-122` badge "Estimasi kasar" saat `entry.coarse`.
  - Flag diteruskan `engine/position.ts:156` → `worker/geojson.ts:78` →
    `App.tsx:162` dengan test `worker.test.ts:169`.
  - **Marker layer (peta): tidak ada label** — hanya inspector & board.
    Sesuai AGENTS.md §6 ("di semua tempat posisinya tampil"), ini gap kecil.
- Zona waktu: backend UTC, display WIB (`statusPillLabel` `schedule.ts:64-69`,
  `wibFromEpochMs`). **Checked-clean.**

### Disclosure (Hard Rule 6 amendment)
- Pill `Live (Estimasi) · HH:MM WIB` selalu ada: render di semua state
  (booting/loading/ready — dari reproduksi F1 di atas, pill tampil bahkan saat
  `boot: "loading"`, dan test `live-map.spec.ts:22-25`).
- Modal Tentang memuat: disclaimer lengkap ID (`AboutModal.tsx`), effective
  date, data hash, atribusi OSM/ODbL + OpenFreeMap + OpenRailwayMap, notice
  non-afiliasi (`AboutModal.tsx:195-201`). Test `live-map.spec.ts:36-48`
  mengunci semua string ini. **Checked-clean.**
- `preview_banner` di bundle `frontend/`: **0 hasil** di
  `frontend/dist/assets/*.js` (grep sesi ini). **Checked-clean.**

### Aksesibilitas
- Modal/popover: Escape ada di semua; outside-click ada di `FilterPopover`
  (`controls.tsx:279-294`) tapi tidak di `LayersPopover` (**F5**); fokus
  dikembalikan ke pemicu di semua (sudah ada); tidak ada focus trap (**F5**);
  tidak ada scroll lock; `aria-modal`/label lewat `role="dialog"` +
  `aria-label` di AboutModal + popovers.
- Keyboard untuk peta (2.1.1): pointer-only selection di peta (**F6**) — jalur
  setara lewat search. **Finding.**
- `aria-live`: `TimeTravelDock.tsx:191` ("status" live polite), loading overlay
  `App.tsx:824-829` `role="status"`, error card `App.tsx:845` `role="alert"`.
  **Checked-clean.**
- `prefers-reduced-motion`: **tidak ditemukan** di `frontend/src` (grep kosong).
  Tween jalan terus walau user memilih reduce motion. **Finding (F11)**.
- Kontras/target sentuh: axe 0 violations; tombol pakai `min-h-10`/`min-h-11`
  (`controls.tsx:170,310`) = 40/44px. **Checked-clean.**

### Mobile & layout
- Bottom-sheet inspector/board vs dock: `bottom-[78px]` + `max-h-[calc(100dvh-212px)]`
  (`TrainInspector`, `StationBoard`); replika Playwright mobile 390x844 khusus
  Fix 6 mengunci hubungan ini (compact lower-half, expanded tetap di bawah
  Row 2). **Checked-clean** — per bukti test, bukan visual ulang sesi ini.
- Desktop layout tidak berubah (`top-[76px] left-4`, `w-[380px]`) — dicek via
  e2e suite (33 tests sebelum ini) dan jumlahnya sekarang 76. **Checked-clean.**

### Performa
- Re-render: rAF loop di `App.tsx:329-363` adalah 1 Hz live / 4 Hz sim
  (bukan 60 fps); `onPositions` memanggil `set({trains})` tiap respons
  (`App.tsx:272`). TBT 27286 ms (after, throttling) — ini jank, bukan
  fungsional.indah ke `setData` imperatif = refactor besar, tidak diusulkan
  untuk 2 hari tersisa. **Checked-clean (diterima sebagai jank terdokumentasi).**
- Biaya `setData` per frame, jumlah layer/listener: **Not checked** — tidak ada
  profil di sesi ini; butuh React Profiler / longtask instrumentation.

### Keamanan & hardening
- `VITE_CONTACT_URL` tanpa validasi skema (**F4**), `rel="noreferrer"` tanpa
  `noopener` di link yang sama. Nilai kosong default (`frontend/.env.example`
  kosong) → section tidak render sampai human memberi URL.
- CSP: `frontend/public/_headers` tidak mengekspos CSP sama sekali. Hanya
  `nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`. Merancang kebijakan
  yang tidak membunuh worker (`worker-src`), tile OpenFreeMap, dan style
  MapLibre adalah pekerjaan tersendiri; tidak diusulkan tanpa `smoke-prod`.
- Sourcemap (`vite.config.ts:35`): keputusan H3.

### Test
- **Parity**: 6000/6000 (sesi ini: vitest 292 passed, termasuk
  `parity: 6000/6000 frames matched, 0 failure(s)`). Test
  `parity.test.ts:152-164` mengunci midnight tails, untimed markers, bypassed
  waypoints, dan kedua status — tetapi **tidak** fakultatif / straight-line
  fallback secara eksplisit (hanya "implicitly" lewat kebijakan fixture).
  Dampak: parity membuktikan port == Python, **bukan** jadwal == PDF
  (verifikasi manusia ≥20 kereta tetap gate terpisah).
- Untuk tiap bug terkonfirmasi: test yang gagal dulu diusulkan di F1 dan F2
  (sudah ada bahan reproduksi di §4).

---

## 6. Tidak diperiksa

| Area | Alasan |
|---|---|
| Biaya `setData` per frame & jumlah listener MapLibre | Perlu instrumentation longtask/React Profiler; tidak dilakukan di sesi ini. |
| Performa di device menengah nyata (500+ kereta) | Hanya artefak Lighthouse dengan tile diblokir; bukan device nyata. |
| Visual mobile ≤360px / landscape / keyboard virtual | Tidak ada screenshot sesi ini; hanya mengandalkan suite Fix 6 yang sudah ada. |
| Server-level headers di produksi (`_headers` di Cloudflare Workers) | `make smoke-prod` belum dijalankan di sesi ini (butuh URL produksi). |
| Jalur `useWorker` / `requestBoard` end-to-end di UI | Board dihitung di main thread (`App.tsx:466`); jalur worker board hanya ada di test. Dihapus atau dipertahankan = keputusan kecil, tidak diusulkan sekarang. |
| `web/` (legacy) | Sengaja tidak disentuh; hanya diverifikasi `git diff master...HEAD -- web/` kosong. |

---

## 7. Bukti "diperiksa dan bersih"

- `git diff master...HEAD -- web/` kosong.
- `pnpm exec tsc --noEmit` (sesi ini): exit 0.
- `pnpm exec vitest run` (sesi ini): **25 test files, 292 tests passed**,
  termasuk parity **6000/6000, 0 failure**.
- `grep -rn "dangerouslySetInnerHTML\|innerHTML\|TODO\|FIXME\|ts-ignore\|__EFFECTIVE_FROM__\|preview_banner\|Preview Gapeka" frontend/dist/assets/*.js frontend/src`:
  tidak ada hasil relevan. Satu-satunya "Today" di dist adalah React internals.
- Pill `Live (Estimasi)` tampil di semua state boot (reproduksi F1).
- Peta render dari data korup (reproduksi F2).
- Label "Estimasi kasar" (untimed markers) di inspector + board (file:line di §5).
- `preview_banner` = 0 di seluruh `dist/assets/*.js`.
- `data/review/frontend_axe.json`: 6 state, 0 violations, 0 serious/critical.
- `data/review/frontend_lighthouse.json` / `frontend_perf.json`: angka dikutip di §3.

---

## 8. Status Launch Gate (AGENTS.md Phase 7)

| # | Gate | Status | Bukti / alasan |
|---|---|---|---|
| 1 | ≥20 trains human-verified, zero uncorrected errors | **Open** | `pipeline/verification_sheet.py` sudah ada; `data/review/verifications.json` perlu diisi manusia. |
| 2 | Temuan verifikasi closed | **Open** | `data/review/verification_findings.json` belum lengkap. |
| 3 | Tile provider live, bukan public OSM server | **Open** | OpenFreeMap dipakai; usage terms belum dicatat di `docs/LEGAL_CHECKLIST.md`. |
| 4 | Tiles hosted separately + 206 (web/ only) | **N/A** | `web/` legacy; `frontend/` pakai OpenFreeMap, bukan self-hosted. |
| 5 | Legal closed | **Open** | `docs/LEGAL_CHECKLIST.md:8,:14` OPEN (H1). |
| 6 | Disclaimer reachable + estimate status visible | **Closed** | Pill `Live (Estimasi)` di semua state (F1); modal Tentang memuat semua string yang dikunci `live-map.spec.ts:36-48`; `preview_banner` = 0 di dist. |
| 7 | Parity exact | **Closed** | `make frontend-test`: 6000/6000, 0 failure (vitest run sesi ini). |
| 8 | Lighthouse + axe recorded | **Closed** | `data/review/frontend_lighthouse.json`, `frontend_axe.json` ada. |
| 9 | Reproducible build | **Open** | `data/review/frontend_reproduce.txt` ada; belum dijalankan ulang di sesi ini. |
| 10 | Deploy dry-run + rollback | **Open** | `docs/DEPLOY.md` ada; `make smoke-prod` butuh URL produksi. |

Tidak ada gate yang dinyatakan tertutup tanpa bukti.
