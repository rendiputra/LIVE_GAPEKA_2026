// Follow controller: idle -> acquiring -> tracking -> paused.
// - Acquiring: one animation (easeTo 700ms, predicted position) to the train.
// - Tracking: per-frame smoothing toward the interpolated position (setCenter
//   only, no zoom/bearing/pitch per frame, no easeTo/map.stop per frame).
// - User gestures win: dragstart/rotatestart release, never blocked.
import { expect, test, type Page } from "@playwright/test";

const READY = 40_000;

async function openKA249(page: Page) {
  await page.goto("/");
  await expect(page.locator("[data-boot-state]")).toHaveAttribute("data-boot-state", "ready", { timeout: READY });
  const search = page.getByPlaceholder(/Cari KA/i).first();
  await search.fill("249");
  const dialog = page.getByRole("dialog", { name: /Hasil pencarian/i });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator("button", { hasText: "249" }).first().click();
}

test("Ikuti KA is idle before click", async ({ page }) => {
  await openKA249(page);
  const inspector = page.getByRole("region", { name: /Inspektori KA 249/ });
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole("button", { name: /Ikuti KA/i })).toBeVisible();
  await expect(inspector.getByRole("button", { name: /Ikuti KA/i })).not.toHaveAttribute("aria-pressed", "true");
});

test("transition lasts 400-1200ms, then tracks", async ({ page }) => {
  await openKA249(page);
  const inspector = page.getByRole("region", { name: /Inspektori KA 249/ });
  const start = Date.now();
  await inspector.getByRole("button", { name: /Ikuti KA/i }).click();
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toBeVisible({ timeout: 2_000 });
  const elapsed = Date.now() - start;
  expect(elapsed).toBeGreaterThan(400);
  expect(elapsed).toBeLessThan(1_200);
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toHaveAttribute("aria-pressed", "true");
});
