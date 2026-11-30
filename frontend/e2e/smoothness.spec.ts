// Marker smoothness: the worker publishes at 1 Hz (Live) / 4 Hz (simulation).
// Without interpolation a moving marker jumps once per sample; with the tween
// loop its screen position must move continuously. The app publishes the
// selected train's projected pixel position each painted frame.
import { expect, test, type Page } from "@playwright/test";

const MINIMAL_STYLE = {
  version: 8,
  name: "test-style",
  sources: {},
  layers: [{ id: "bg", type: "background", paint: { "background-color": "#eef1f4" } }],
};

// At zoom 15 (~4.8 m/px) a 1 Hz jump of a 90 km/h train is ~5 px. A tween at
// ~30 fps stays well under 1 px. 3 px catches a regression without flaking.
const MAX_PIXEL_JUMP = 3;

async function openMovingTrain(page: Page): Promise<void> {
  await page.route("https://tiles.openfreemap.org/styles/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(MINIMAL_STYLE),
    }),
  );
  await page.goto("/");
  await expect(page.locator("[data-boot-state]")).toHaveAttribute("data-boot-state", "ready", {
    timeout: 40_000,
  });
  await page.getByRole("slider", { name: /Geser waktu/i }).fill("540");
  await expect(page.getByText(/Simulasi \(Estimasi\)/).filter({ visible: true }).first()).toBeVisible();

  await expect
    .poll(async () => Number(await page.locator("[data-boot-state]").getAttribute("data-snapshot-trips")))
    .toBeGreaterThan(0);
  await page.locator("#search").fill("249");
  const results = page.getByRole("dialog", { name: "Hasil pencarian" });
  await expect(results).toBeVisible();
  await results.getByRole("region", { name: "Kereta Api" }).getByRole("button").first().click();
  await expect(page.getByRole("region", { name: /Inspektori KA 249/i })).toBeVisible();
  await expect
    .poll(async () => page.locator('[data-testid="live-map"]').getAttribute("data-train-sample"), {
      timeout: 15_000,
    })
    .not.toBeNull();
}

async function samplePixels(page: Page, ms: number) {
  return page.evaluate(async (duration) => {
    const map = document.querySelector('[data-testid="live-map"]');
    const out: Array<{ t: number; v: string }> = [];
    const start = performance.now();
    while (performance.now() - start < duration) {
      const value = map?.getAttribute("data-train-sample") ?? "";
      if (value) out.push({ t: performance.now() - start, v: value });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    return out;
  }, ms);
}

function maxJump(samples: Array<{ t: number; v: string }>): number {
  let worst = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const [aId, a] = samples[index - 1]!.v.split(":");
    const [bId, b] = samples[index]!.v.split(":");
    if (aId !== bId || !a || !b) continue;
    const [ax = 0, ay = 0] = a.split(",").map(Number);
    const [bx = 0, by = 0] = b.split(",").map(Number);
    if ([ax, ay, bx, by].some((value) => !Number.isFinite(value))) continue;
    worst = Math.max(worst, Math.hypot(bx - ax, by - ay));
  }
  return worst;
}

test("markers move continuously at zoom 12 and 15", async ({ page }) => {
  test.slow();
  await openMovingTrain(page);
  const zoomIn = page.locator(".maplibregl-ctrl-zoom-in");

  for (const [label, clicks, hold] of [
    ["z12", 5, 700],
    ["z15", 3, 700],
  ] as const) {
    for (let index = 0; index < clicks; index += 1) {
      await zoomIn.click();
      await page.waitForTimeout(400);
    }
    await page.waitForTimeout(hold);
    const samples = await samplePixels(page, 2_200);
    expect(samples.length, `${label} samples`).toBeGreaterThan(30);
    expect(maxJump(samples), `${label} max pixel jump`).toBeLessThanOrEqual(MAX_PIXEL_JUMP);
  }
});
