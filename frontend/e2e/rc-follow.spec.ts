/**
 * Follow-camera (auto-return model, 2026-12-01 spec).
 *
 * - (a) walk-and-zoom: tap "Ikuti KA" → acquire easeTo (700ms, predicted
 *   position) → per-frame smoothing toward the interpolated position.
 *   Camera MUST actually move: data-train-sample ends ≤8px of padded
 *   centre, distinct ≥5, maxJump ≤25px, maxJump/total <0.6.
 * - (b) drag auto-return: while following, user drags the map; follow stays
 *   ON (button stays "Mengikuti"), marker is left off-centre, then camera
 *   eases back to the train within 3.5s (no button re-click needed).
 * - (c) zoom persists: wheel/pinch while following does not release follow;
 *   button still toggles afterwards.
 */
import { expect, test, type Page } from "@playwright/test";

const MINIMAL_STYLE = {
  version: 8,
  name: "test-style",
  sources: {},
  layers: [{ id: "bg", type: "background", paint: { "background-color": "#f2f2f2" } }],
};

const READY = 40_000;

async function bootReady(page: Page) {
  await expect
    .poll(
      async () =>
        await page.evaluate(() => document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state")),
      { timeout: READY },
    )
    .toBe("ready");
}

async function openKA249Sim(page: Page) {
  await page.route("https://tiles.openfreemap.org/styles/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MINIMAL_STYLE) }),
  );
  await page.clock.install({ time: new Date("2026-12-01T09:00:00+07:00") });
  await page.goto("/");
  await bootReady(page);
  const slider = page.getByRole("slider", { name: /Geser waktu/i });
  await expect(slider).toBeVisible({ timeout: 10_000 });
  await slider.fill("540");
  const vp0 = page.viewportSize()!;
  if (vp0.width >= 640) {
    await page.getByRole("button", { name: "60x" }).click();
  }
  const search = page.getByPlaceholder(/Cari KA/i).first();
  await search.fill("249");
  const dialog = page.getByRole("dialog", { name: /Hasil pencarian/i });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator("button", { hasText: "249" }).first().click();
  await expect(page.getByRole("region", { name: /Inspektori KA 249/ })).toBeVisible();
  await expect
    .poll(async () => page.locator('[data-testid="live-map"]').getAttribute("data-train-sample"), {
      timeout: 20_000,
    })
    .not.toBeNull();
}

async function readTrainSample(page: Page) {
  const v = (await page.locator('[data-testid="live-map"]').getAttribute("data-train-sample")) || "";
  const c = v.split(":")[1] || "";
  const [x, y] = c.split(",").map(Number);
  return { x: x ?? 0, y: y ?? 0, raw: v };
}

function paddedCentre(vp: { width: number; height: number }) {
  const isMobile = vp.width < 1024;
  const padTop = isMobile ? 120 : 0;
  const padBottom = isMobile ? 320 : 0;
  return { cx: vp.width / 2, cy: (vp.height + padTop - padBottom) / 2, isMobile };
}

test.describe.configure({ mode: "serial" });

test("follow (a) walk-and-zoom during transition", async ({ page }) => {
  test.setTimeout(90_000);
  await openKA249Sim(page);
  const inspector = page.getByRole("region", { name: /Inspektori KA 249/ });
  const followBtn = inspector.getByRole("button", { name: /Ikuti KA|Mengikuti/i });
  await expect(followBtn).toHaveAttribute("aria-pressed", "false");
  const t0 = Date.now();
  await followBtn.click();
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toBeVisible({ timeout: 5_000 });
  expect(Date.now() - t0).toBeLessThan(1_000);

  const samples = await page.evaluate(async () => {
    const out: Array<{ x: number; y: number }> = [];
    const start = performance.now();
    while (performance.now() - start < 3_500) {
      const v = document.querySelector('[data-testid="live-map"]')?.getAttribute("data-train-sample") || "";
      const coords = v.split(":")[1];
      if (coords) {
        const parts = coords.split(",").map(Number);
        const x = parts[0]!;
        const y = parts[1]!;
        if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y });
      }
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
    return out;
  });

  // The first ~700ms is the acquire easeTo (predicted position) — a single
  // big step that dominates maxJump/total when the marker starts far away.
  // Measure the *walk* (post-acquire smoothing) only: drop the first 15
  // frames (≈1s at 60fps, covering easeTo + settling) before the step stats.
  const walk = samples.length > 20 ? samples.slice(15) : samples;
  const distinct = new Set(walk.map((s) => `${s.x.toFixed(1)},${s.y.toFixed(1)}`)).size;
  console.log(`(a) samples=${samples.length} distinct=${distinct} updatesEveryFrame=${samples.length >= distinct * 1.2}`);
  expect(distinct, `frames ${samples.length}, distinct ${distinct} — need ≥5 distinct positions`).toBeGreaterThanOrEqual(5);
  expect(samples.length).toBeGreaterThanOrEqual(8);

  let total = 0;
  let maxJump = 0;
  for (let i = 1; i < walk.length; i += 1) {
    const d = Math.hypot(walk[i]!.x - walk[i - 1]!.x, walk[i]!.y - walk[i - 1]!.y);
    total += d;
    maxJump = Math.max(maxJump, d);
  }
  expect(total, "camera must move (total pixel travel > 0)").toBeGreaterThan(0);
  expect(maxJump / total, `maxJump ${maxJump.toFixed(1)}px / total ${total.toFixed(1)}px`).toBeLessThan(0.6);
  expect(maxJump, `maxJump ${maxJump.toFixed(1)}px > 25px — not walking`).toBeLessThanOrEqual(25);

  const last = samples[samples.length - 1]!;
  const vp = page.viewportSize()!;
  const { cx, cy } = paddedCentre(vp);
  expect(Math.hypot(last.x - cx, last.y - cy), `end dist ${Math.hypot(last.x - cx, last.y - cy).toFixed(1)}px > 8px`).toBeLessThanOrEqual(8);
});

test("follow (b) drag auto-returns to train", async ({ page }) => {
  test.setTimeout(90_000);
  await openKA249Sim(page);
  const inspector = page.getByRole("region", { name: /Inspektori KA 249/ });
  await inspector.getByRole("button", { name: /Ikuti KA/i }).click();
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toBeVisible({ timeout: 5_000 });
  // Let the acquire ease finish and tracking steady out.
  await page.waitForTimeout(1_200);

  const vp = page.viewportSize()!;
  const { cx, cy, isMobile } = paddedCentre(vp);
  const sx = Math.floor(vp.width / 2);
  const sy = Math.floor(vp.height / 2);
  const dragPx = 120;

  if (isMobile) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.synthesizeScrollGesture", {
      x: sx,
      y: sy,
      xDistance: -dragPx,
      yDistance: -dragPx,
      speed: 600,
      gestureSourceType: "touch",
    });
  } else {
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    for (let i = 1; i <= 10; i += 1) {
      await page.mouse.move(sx - (dragPx * i) / 10, sy - (dragPx * i) / 10, { steps: 1 });
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
  }

  // Auto-return model: follow STAYS on. Button must not flip back to "Ikuti KA".
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toBeVisible({ timeout: 3_000 });
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toHaveAttribute("aria-pressed", "true");

  // The drag left the marker off-centre (map moved with the finger). Sample
  // the maximum off-centre over a short window: the 400ms re-acquire delay
  // means a single instant sample can already be mid-glide, so the peak
  // off-centre within 800ms post-drag is the stable "drag moved the map"
  // signal (and ≥20px proves the finger actually panned, not just released).
  // NOTE: a coordinate drag can be a no-op on the first attempt when
  // Playwright's CDP client connects late or MapLibre's dragPan hasn't
  // bound yet — retry the physical gesture up to 3 times, taking the peak.
  let peakOff = 0;
  for (let attempt = 0; attempt < 3 && peakOff <= 20; attempt += 1) {
    if (attempt > 0) {
      await page.waitForTimeout(500);
      if (isMobile) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Input.synthesizeScrollGesture", {
          x: sx,
          y: sy,
          xDistance: -dragPx,
          yDistance: -dragPx,
          speed: 600,
          gestureSourceType: "touch",
        });
      } else {
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        for (let i = 1; i <= 10; i += 1) {
          await page.mouse.move(sx - (dragPx * i) / 10, sy - (dragPx * i) / 10, { steps: 1 });
          await page.waitForTimeout(16);
        }
        await page.mouse.up();
      }
    }
    for (let i = 0; i < 8; i += 1) {
      const s = await readTrainSample(page);
      peakOff = Math.max(peakOff, Math.hypot(s.x - cx, s.y - cy));
      await page.waitForTimeout(100);
    }
  }
  expect(peakOff, `marker peak off-centre ${peakOff.toFixed(1)}px after drag — map did not follow finger`).toBeGreaterThan(20);

  // Camera must ease back to the train within 3.5s (no button re-click).
  let backDist = Infinity;
  const deadline = Date.now() + 3_500;
  while (Date.now() < deadline) {
    const s = await readTrainSample(page);
    backDist = Math.hypot(s.x - cx, s.y - cy);
    if (backDist <= 8) break;
    await page.waitForTimeout(100);
  }
  console.log(`(b) peakOff=${peakOff.toFixed(1)}px backDist=${backDist.toFixed(1)}px`);
  expect(backDist, `camera did not auto-return (dist ${backDist.toFixed(1)}px > 8px within 3.5s)`).toBeLessThanOrEqual(8);
});

test("follow (c) zoom persists while following; button toggles", async ({ page }) => {
  test.setTimeout(90_000);
  await openKA249Sim(page);
  const inspector = page.getByRole("region", { name: /Inspektori KA 249/ });
  await inspector.getByRole("button", { name: /Ikuti KA/i }).click();
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toBeVisible({ timeout: 5_000 });
  const vp = page.viewportSize()!;
  const isMobile = vp.width < 1024;
  const sx = Math.floor(vp.width / 2);
  const sy = Math.floor(vp.height / 2);

  if (isMobile) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.synthesizePinchGesture", {
      x: sx,
      y: sy,
      scaleFactor: 1.8,
      relativeSpeed: 600,
    });
  } else {
    await page.mouse.move(sx, sy);
    await page.mouse.wheel(0, -800);
    await page.waitForTimeout(600);
  }
  await page.waitForTimeout(3_200);
  await expect(inspector.getByRole("button", { name: /Mengikuti/i })).toBeVisible();
  await inspector.getByRole("button", { name: /Mengikuti/i }).click();
  await expect(inspector.getByRole("button", { name: /Ikuti KA/i })).toBeVisible({ timeout: 3_000 });
});
