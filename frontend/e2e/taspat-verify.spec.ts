/**
 * Session 4 E2E verification — taspat speed profiles, visual evidence & Hard Rule 6.
 *
 * Verifies two replay scenarios against Python CLI (`engine.cli at`) ground truth:
 *   a. KA 376 (Commuter Line Walahar, CKP -> CBR) at 2026-12-26 12:35:00 WIB:
 *      55 km/jam (Python 55.1 km/h), Batas 90 km/j, NO taspat_conflict indicator.
 *   b. KA 105 (Lodaya, KH -> LBG) at 2026-12-26 10:17:30 WIB:
 *      30 km/jam (Python 30.0 km/h), Batas 30 km/j inside active mainline restriction.
 * Plus Hard Rule 6 / ADR 002 amendment compliance (status pill, no preview banner,
 * Tentang modal with full disclaimer, trapezoid_taspat_v2 note, hash & attribution).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const READY_TIMEOUT = 40_000;
const REVIEW_DIR = resolve(process.cwd(), "..", "data", "review");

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

async function enterPausedReplay(page: Page): Promise<void> {
  // Nudging −15m then +15m switches the dock into paused Simulasi mode at the
  // exact fixed clock timestamp (12:35:00 / 10:17:30 WIB).
  await page.locator('button[title="−15 menit"]').click();
  await page.locator('button[title="+15 menit"]').click();
  await expect(
    page.getByText(/Simulasi \(Estimasi\)/).filter({ visible: true }).first(),
  ).toBeVisible({ timeout: 15_000 });
}

test("Session 4a: KA 376 (CKP -> CBR) at 2026-12-26 12:35 WIB matches Python CLI without taspat conflict", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-26T12:35:00+07:00"));
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplay(page);

  // Hard Rule 6 / ADR 002 amendment: status pill visible, no preview banner.
  await expect(page.getByTestId("preview-banner")).toHaveCount(0);

  await openSearchResult(page, "376", "Commuter Line Walahar");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 376/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Cikampek");
  await expect(inspector).toContainText("Cibungur");
  // Python CLI ground truth at 12:35:00 WIB: 55.1 km/h -> "55 km/jam", cap 90.0 -> "Batas 90 km/j".
  await expect(inspector).toContainText(/5[456] km\/jam/);
  await expect(inspector).toContainText("Batas 90 km/j");
  // Confirm zero taspat_conflict indicator (stays on 100 km/h mainline way 1180153164).
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_ka376_taspat.png") });
});

test("Session 4b: KA 105 (KH -> LBG) at 2026-12-26 10:17:30 WIB brakes to 30 km/jam in mainline restriction", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-26T10:17:30+07:00"));
  await page.goto("/");
  await bootReady(page);
  await enterPausedReplay(page);

  await openSearchResult(page, "105", "Lodaya");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 105/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Running");
  await expect(inspector).toContainText("Kasugihan");
  await expect(inspector).toContainText("Lebeng");
  // Python CLI ground truth at 10:17:30 WIB: 30.0 km/h -> "30 km/jam", cap 30.0 -> "Batas 30 km/j".
  await expect(inspector).toContainText(/(?:29|30|31) km\/jam/);
  await expect(inspector).toContainText("Batas 30 km/j");
  await expect(
    inspector.locator('[aria-label="Jadwal lebih ketat dari batas trek OSM"]'),
  ).toHaveCount(0);

  await page.screenshot({ path: resolve(REVIEW_DIR, "verify_ka105_taspat.png") });
});

test("Session 4c: Hard Rule 6 & ADR 002 amendment — status pill + Tentang modal with trapezoid_taspat_v2", async ({
  page,
}) => {
  const manifest = JSON.parse(
    readFileSync(resolve(process.cwd(), "public", "data", "manifest.json"), "utf8"),
  ) as { content_hash: string };

  await page.goto("/");
  await bootReady(page);

  // Persistent estimate pill on load; no preview banner, no footer disclaimer bar.
  await expect(
    page.getByText(/Live \(Estimasi\)/).filter({ visible: true }).first(),
  ).toBeVisible();
  await expect(page.getByTestId("preview-banner")).toHaveCount(0);
  await expect(page.getByRole("contentinfo")).toHaveCount(0);

  await page.getByRole("button", { name: "Tentang aplikasi ini" }).click();
  const dialog = page.getByRole("dialog", { name: /Tentang/i });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Posisi estimasi berdasarkan jadwal Gapeka 2026, bukan posisi aktual");
  await expect(dialog).toContainText("trapezoid_taspat_v2");
  await expect(dialog).toContainText(manifest.content_hash);
  await expect(dialog).toContainText("OpenStreetMap");
  await expect(dialog).toContainText("OpenFreeMap");
  await expect(dialog).toContainText("OpenRailwayMap");
});
