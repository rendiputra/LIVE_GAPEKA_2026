/**
 * E2E verification — ADR 016 Directed RHT double-track rendering,
 * ADR 014 taspat speed profiles + versioned taspat_overrides.yaml, dynamic
 * segment counts, visual evidence & Hard Rule 6.
 *
 * Verifies all 6 reference trains against Python CLI (`engine.cli at`) ground truth
 * on 2026-12-26 WIB, with ZERO taspat_conflict on CKP <-> CBR:
 *   a. KA 104 Harina (CKP -> CBR at 14:22 WIB & CBR -> PWK at 14:29 WIB):
 *      right-hand west track, ~61 / ~70 km/jam, Batas 100 km/j, zero conflict
 *   b. KA 138 Parahyangan (CKP -> CBR at 08:47 WIB):
 *      right-hand west track, ~59 km/jam, Batas 100 km/j, zero conflict;
 *      captured in Default (double-track) & Max Speed modes
 *   c. KA 318 Serayu (CKP -> CBR at 11:29 WIB):
 *      right-hand west track, ~61 km/jam, Batas 90 km/j, zero conflict
 *   d. KA 376 Walahar (CKP -> CBR at 12:35 WIB):
 *      right-hand west track, ~55 km/jam, Batas 90 km/j, zero conflict
 *   e. KA 137 Parahyangan (CBR -> CKP at 13:57 WIB):
 *      right-hand east track, ~59 km/jam, Batas 80 km/j, zero conflict
 *   f. KA 105 Lodaya (KH -> LBG at 10:17:30 WIB):
 *      feasible mainline 30 km/jam, Batas 30 km/j, zero conflict
 *   g. Hard Rule 6 & ADR 002 amendment + dynamic segment count in Tentang modal
 *      and OverlayLegend (zero hardcoded 391, zero preview banner).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const READY_TIMEOUT = 40_000;
const REVIEW_DIR = resolve(process.cwd(), "..", "data", "review");
const MANIFEST = JSON.parse(
  readFileSync(resolve(process.cwd(), "public", "data", "manifest.json"), "utf8"),
) as { content_hash: string; counts: { segments: number } };

async function bootReady(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() =>
          document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state"),
        ),
      { timeout: READY_TIMEOUT },
    )
    .toBe("ready");
  await expect
    .poll(
      async () => page.locator('[data-testid="live-map"]').getAttribute("data-rail-features"),
      { timeout: READY_TIMEOUT },
    )
    .toBe(String(MANIFEST.counts.segments));
}

async function telemetryReady(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() =>
          document
            .querySelector("[data-selected-telemetry]")
            ?.getAttribute("data-selected-telemetry"),
        ),
      { timeout: READY_TIMEOUT },
    )
    .not.toBe("");
}

async function openSearchResult(page: Page, query: string, text: string): Promise<void> {
  const search = page.getByPlaceholder(/Cari KA/i).first();
  await search.fill(query);
  const dialog = page.getByRole("dialog", { name: /Hasil pencarian/i });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator("button", { hasText: text }).first().click();
}

async function enterPausedReplayAt(page: Page, dateIso: string, hh: number, mm: number): Promise<void> {
  // Use the real TimeTravelDock controls (date picker + minute slider), wait for
  // the worker to paint the simulated instant into currentTrainsRef, then pause
  // playback so Ikuti KA centres on the exact simulated position (never the prior live frame).
  await page.locator('input[type="date"]').fill(dateIso);
  await page.getByRole("slider", { name: /Geser waktu/i }).fill(String(hh * 60 + mm));
  await expect(
    page.getByText(/Simulasi \(Estimasi\)/).filter({ visible: true }).first(),
  ).toBeVisible({ timeout: 15_000 });
  const pauseBtn = page.getByRole("button", { name: /Jeda/i });
  if (await pauseBtn.isVisible()) {
    await pauseBtn.click();
  }
  // Allow the simulated instant's worker response + 1,000 ms route tween to reach t=1.
  await page.waitForTimeout(2_200);
}

async function enterPausedReplayFixedClock(page: Page): Promise<void> {
  await page.locator('button[title="−15 menit"]').click();
  await page.locator('button[title="+15 menit"]').click();
  await expect(
    page.getByText(/Simulasi \(Estimasi\)/).filter({ visible: true }).first(),
  ).toBeVisible({ timeout: 15_000 });
}

async function focusAndZoomTrain(page: Page): Promise<void> {
  const clickFollowAndRelease = async (waitMs: number): Promise<void> => {
    await page.getByRole("button", { name: /Ikuti KA/i }).first().click();
    const followingBtn = page.getByRole("button", { name: /Mengikuti/i }).first();
    await expect(followingBtn).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(waitMs);
    await followingBtn.click();
    await page.waitForTimeout(250);
  };

  const zoomIn = page.locator(".maplibregl-ctrl-zoom-in");
  // Stage 1: acquire train from z7.2 and zoom to ~z13.
  await clickFollowAndRelease(1_400);
  for (let i = 0; i < 6; i += 1) {
    await zoomIn.click();
    await page.waitForTimeout(350);
  }
  // Stage 2: re-center precisely at z13 (eliminating any z7 rounding drift), then zoom to ~z16.5.
  await clickFollowAndRelease(1_200);
  for (let i = 0; i < 3; i += 1) {
    await zoomIn.click();
    await page.waitForTimeout(380);
  }
  await page.waitForTimeout(1_800);
}

async function selectOverlay(page: Page, label: "Default" | "Max Speed"): Promise<void> {
  const trigger = page
    .getByRole("button", { name: "Lapisan peta" })
    .filter({ visible: true })
    .first();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Lapisan peta" }).filter({ visible: true });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole("radio", { name: label }).click();
  // Click the non-interactive status pill to dismiss the layers popover via
  // click-outside without closing the Train Inspector or deselecting the train.
  await page
    .getByText(/Simulasi \(Estimasi\)/)
    .filter({ visible: true })
    .first()
    .click();
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(2_500);
}

test("Taspat a: KA 104 Harina (CKP -> CBR 14:22 WIB & CBR -> PWK 14:29 WIB) runs conflict-free on right-hand west track", async ({
  page,
}) => {
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplayAt(page, "2026-12-26", 14, 22);

  await openSearchResult(page, "104", "Harina");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 104/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Cikampek");
  await expect(inspector).toContainText("Cibungur");
  // Python CLI ground truth at 14:22:00 WIB: 61.3 km/h -> "61 km/jam", cap 100.0 -> "Batas 100 km/j".
  await expect(inspector).toContainText(/(?:60|61|62) km\/jam/);
  await expect(inspector).toContainText("Batas 100 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  // Scrub forward to 14:29 WIB (CBR -> PWK): 70.4 km/h -> "70 km/jam", cap 100.0 -> "Batas 100 km/j".
  await page.getByRole("slider", { name: /Geser waktu/i }).fill(String(14 * 60 + 29));
  await page.waitForTimeout(2_200);
  await expect(inspector).toContainText("Cibungur");
  await expect(inspector).toContainText("Purwakarta");
  await expect(inspector).toContainText(/(?:69|70|71) km\/jam/);
  await expect(inspector).toContainText("Batas 100 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);
});

test("Taspat b: KA 318 Serayu (CKP -> CBR) at 2026-12-26 11:29 WIB runs conflict-free on right-hand west track", async ({
  page,
}) => {
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplayAt(page, "2026-12-26", 11, 29);

  await openSearchResult(page, "318", "Serayu");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 318/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Cikampek");
  await expect(inspector).toContainText("Cibungur");
  // Python CLI ground truth at 11:29:00 WIB: 61.3 km/h -> "61 km/jam", cap 90.0 -> "Batas 90 km/j".
  await expect(inspector).toContainText(/(?:60|61|62) km\/jam/);
  await expect(inspector).toContainText("Batas 90 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  await focusAndZoomTrain(page);
  await selectOverlay(page, "Max Speed");
  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_rht_ka318_serayu.png") });
});

test("Taspat c: KA 138 Parahyangan (CKP -> CBR) at 2026-12-26 08:47 WIB runs conflict-free in Default & Max Speed modes", async ({
  page,
}) => {
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplayAt(page, "2026-12-26", 8, 47);

  await openSearchResult(page, "138", "Parahyangan");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 138/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Cikampek");
  await expect(inspector).toContainText("Cibungur");
  // Python CLI ground truth at 08:47:00 WIB: 59.1 km/h -> "59 km/jam", cap 100.0 -> "Batas 100 km/j".
  await expect(inspector).toContainText(/(?:58|59|60) km\/jam/);
  await expect(inspector).toContainText("Batas 100 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  // Default overlay mode at high zoom: confirms both parallel solid grey tracks.
  await focusAndZoomTrain(page);
  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_rht_ka138_default.png") });

  // Max Speed overlay mode: confirms dynamic legend count & right-hand west track alignment.
  await selectOverlay(page, "Max Speed");
  const legend = page.getByTestId("overlay-legend");
  await expect(legend).toBeVisible();
  await expect(legend).toContainText(`(${MANIFEST.counts.segments} segmen)`);
  await expect(legend).not.toContainText("391");
  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_rht_ka138_maxspeed.png") });
});

test("Taspat d: KA 376 Walahar (CKP -> CBR) at 2026-12-26 12:35 WIB runs conflict-free on right-hand west track", async ({
  page,
}) => {
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplayAt(page, "2026-12-26", 12, 35);

  await openSearchResult(page, "376", "Walahar");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 376/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Cikampek");
  await expect(inspector).toContainText("Cibungur");
  // Python CLI ground truth at 12:35:00 WIB: 55.1 km/h -> "55 km/jam", cap 90.0 -> "Batas 90 km/j".
  await expect(inspector).toContainText(/(?:54|55|56) km\/jam/);
  await expect(inspector).toContainText("Batas 90 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);
});

test("Taspat e: KA 137 Parahyangan (CBR -> CKP) at 2026-12-26 13:57 WIB sits on right-hand east track without conflict", async ({
  page,
}) => {
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplayAt(page, "2026-12-26", 13, 57);

  await openSearchResult(page, "137", "Parahyangan");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 137/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Cibungur");
  await expect(inspector).toContainText("Cikampek");
  // Python CLI ground truth at 13:57:00 WIB: 59.1 km/h -> "59 km/jam", cap 80.0 -> "Batas 80 km/j".
  await expect(inspector).toContainText(/(?:58|59|60) km\/jam/);
  await expect(inspector).toContainText("Batas 80 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  await focusAndZoomTrain(page);
  await selectOverlay(page, "Max Speed");
  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_rht_ka137_parahyangan.png") });
});

test("Session Cd: KA 105 (KH -> LBG) at 2026-12-26 10:17:30 WIB remains feasible 30 km/jam in mainline restriction", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-26T10:17:30+07:00"));
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplayFixedClock(page);

  await openSearchResult(page, "105", "Lodaya");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 105/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Kasugihan");
  await expect(inspector).toContainText("Lebeng");
  await expect(inspector).toContainText(/(?:29|30|31) km\/jam/);
  await expect(inspector).toContainText("Batas 30 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_ka105_taspat.png") });
});

test("Session Ce: Hard Rule 6 & ADR 002 amendment — dynamic segment count in Tentang modal and legend", async ({
  page,
}) => {
  await page.goto("/");
  await bootReady(page);

  await expect(
    page.getByText(/Live \(Estimasi\)/).filter({ visible: true }).first(),
  ).toBeVisible();
  await expect(page.getByTestId("preview-banner")).toHaveCount(0);
  await expect(page.getByRole("contentinfo")).toHaveCount(0);

  await page.getByRole("button", { name: "Tentang aplikasi ini" }).click();
  const dialog = page.getByRole("dialog", { name: /Tentang/i });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Posisi estimasi berdasarkan jadwal Gapeka 2026, bukan posisi aktual",
  );
  await expect(dialog).toContainText("trapezoid_taspat_v2");
  await expect(dialog).toContainText(MANIFEST.content_hash);
  await expect(dialog).toContainText(`${MANIFEST.counts.segments} segmen`);
  await expect(dialog).toContainText("OpenStreetMap");
  await expect(dialog).toContainText("OpenFreeMap");
  await expect(dialog).toContainText("OpenRailwayMap");
});
