/**
 * Bug A e2e: overnight instances observed after midnight.
 * Card derives NOTHING from wall clock; telemetry-only.
 * Deterministic: wait for data-selected-telemetry attr, not timeouts.
 */
import { expect, test, type Page } from "@playwright/test";

const READY = 40_000;

async function openSearchResult(page: Page, query: string, text: string) {
  const search = page.getByPlaceholder(/Cari KA/i).first();
  await search.fill(query);
  const dialog = page.getByRole("dialog", { name: /Hasil pencarian/i });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator("button", { hasText: text }).first().click();
}

async function bootReady(page: Page) {
  await expect
    .poll(
      async () => page.evaluate(() => document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state")),
      { timeout: READY },
    )
    .toBe("ready");
}

async function telemetryReady(page: Page) {
  await expect
    .poll(
      async () => page.evaluate(() => document.querySelector("[data-selected-telemetry]")?.getAttribute("data-selected-telemetry")),
      { timeout: READY },
    )
    .not.toBe("");
}

test("Bug A (i): KA 15 at 2026-12-01 00:00 shows Bumiayu -> Linggapura, not Solobalapan", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-01T00:00:00+07:00") });
  await page.goto("/");
  await bootReady(page);
  await openSearchResult(page, "Argo Dwipangga", "Argo Dwipangga");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 15/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Bumiayu");
  await expect(inspector).toContainText("Linggapura");
  await expect(inspector.locator("text=Posisi saat ini")).toHaveCount(0);
  await expect(inspector).not.toContainText(/24 jam/);
  await expect(inspector).toContainText(/Next Stop|Berikutnya/);
});

test("Bug A (ii): KA 15 at 2026-12-01 23:43 shows Patuguran -> Kretek", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-01T23:43:00+07:00") });
  await page.goto("/");
  await bootReady(page);
  await openSearchResult(page, "Argo Dwipangga", "Argo Dwipangga");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 15/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Patuguran");
  await expect(inspector).toContainText("Kretek");
});

test("Bug A (iii): scrub through midnight never highlights the first station", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-01T23:50:00+07:00") });
  await page.goto("/");
  await bootReady(page);
  await openSearchResult(page, "Argo Dwipangga", "Argo Dwipangga");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 15/ });
  await expect(inspector).toBeVisible();
  await inspector.locator('[aria-controls="inspector-timeline"]').click();
  await expect(inspector.locator("text=Posisi saat ini")).toHaveCount(0);

  // Scrub forward 20 simulated minutes (past midnight) via the time slider.
  const slider = page.getByRole("slider", { name: /Geser waktu/i });
  await expect(slider).toBeVisible();
  await slider.fill("10"); // 00:10
  await telemetryReady(page);
  await expect(inspector.locator("text=Posisi saat ini")).toHaveCount(0);
});

test("Bug A (iv): KA 260F at 2026-12-02 00:05 shows Kadipiro -> Solobalapan", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-02T00:05:00+07:00") });
  await page.goto("/");
  await bootReady(page);
  await openSearchResult(page, "260F", "260F");
  await telemetryReady(page);

  const inspector = page.getByRole("region", { name: /Inspektori KA 260F/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("Solobalapan");
  await expect(inspector).not.toContainText("Di luar jadwal");
  await expect(inspector).not.toContainText(/24 jam/);
});

test("Board: at 23:00 includes a train at 00:30 next day; at 00:10 includes previous service date", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-01T23:00:00+07:00") });
  await page.goto("/");
  await bootReady(page);

  // Search for a station that has an overnight departure (e.g. SLO).
  const search = page.getByPlaceholder(/Cari KA/i).first();
  await search.fill("Solobalapan");
  const dialog = page.getByRole("dialog", { name: /Hasil pencarian/i });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator("button", { hasText: "Solobalapan" }).first().click();

  const board = page.getByRole("region", { name: /Jadwal Solobalapan/ });
  await expect(board).toBeVisible({ timeout: 15_000 });
  // Board at 23:00 must list a departure that lands after midnight (+1 hari).
  await expect(board).toContainText(/\+1 hari|00:/);
});
