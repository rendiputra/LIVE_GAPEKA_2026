// Boot-state regression suite.
//
// The production bug: the rAF loop asked the worker for positions before its
// init finished, the worker answered "worker not ready", and the app turned that
// transient control-flow message into a full-screen fatal card (and the status
// pill mislabelled it as a map-layer warning). A slow network only made the
// card stay longer.
//
// These tests pin the new contract:
//   - a slow schedule shows a quiet loading state, never the fatal card;
//   - only a real load failure (after retries) shows the card;
//   - "Muat ulang" recovers;
//   - a dead basemap falls back to a plain background and the app still works;
//   - no app console errors during a throttled first load.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const RAIL_SEGMENTS = String(
  (
    JSON.parse(readFileSync(resolve(process.cwd(), "public", "data", "manifest.json"), "utf8")) as {
      counts: { segments: number };
    }
  ).counts.segments,
);

const MINIMAL_STYLE = {
  version: 8,
  name: "test-style",
  sources: {},
  layers: [{ id: "bg", type: "background", paint: { "background-color": "#eef1f4" } }],
};

/** Keep MapLibre off the real tile network; a background-only style is enough. */
async function stubBasemap(page: Page): Promise<void> {
  await page.route("https://tiles.openfreemap.org/styles/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MINIMAL_STYLE) }),
  );
}

async function recordBoot(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen = { states: [] as string[], error: false, notice: false, loading: false };
    (window as unknown as { __bootSeen: typeof seen }).__bootSeen = seen;
    const read = (): void => {
      const root = document.querySelector("[data-boot-state]");
      const state = root?.getAttribute("data-boot-state");
      if (state && seen.states.at(-1) !== state) seen.states.push(state);
      const text = document.body?.innerText ?? "";
      if (text.includes("Jadwal tidak dapat dimuat")) seen.error = true;
      if (text.includes("Sebagian layer peta belum termuat")) seen.notice = true;
      if (text.includes("Memuat jadwal Gapeka 2026")) seen.loading = true;
    };
    const start = (): void => {
      read();
      new MutationObserver(read).observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
    };
    if (document.documentElement) start();
    else document.addEventListener("DOMContentLoaded", start, { once: true });
  });
}

async function seen(page: Page) {
  return page.evaluate(
    () => (window as unknown as { __bootSeen: { states: string[]; error: boolean; notice: boolean; loading: boolean } }).__bootSeen,
  );
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator("[data-boot-state]")).toHaveAttribute("data-boot-state", "ready", {
    timeout: 60_000,
  });
  await expect
    .poll(async () => page.locator('[data-testid="live-map"]').getAttribute("data-rail-features"), {
      timeout: 30_000,
    })
    .toBe(RAIL_SEGMENTS);
}

function collectConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // Headless Chromium's GPU driver logs are not application errors.
    if (/GL Driver Message|WebGL/i.test(message.text())) return;
    errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  return errors;
}

test("3 s schedule delay: loading -> ready, never the error card", async ({ page }) => {
  const errors = collectConsole(page);
  await stubBasemap(page);
  await recordBoot(page);
  await page.route("**/data/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await route.continue();
  });

  await page.goto("/");
  await expect(page.getByText("Memuat jadwal Gapeka 2026…")).toBeVisible({ timeout: 5_000 });
  // The dock is inert and quiet while loading.
  const dock = page.locator('[aria-label="Kontrol waktu"]');
  await expect(dock).toHaveAttribute("aria-busy", "true");
  const pill = page.getByText(/Live \(Estimasi\)/).filter({ visible: true }).first();
  const dockWhileLoading = await dock.boundingBox();
  const pillWhileLoading = await pill.boundingBox();

  await ready(page);

  // Loading must not move the shell: same dock box, same pill box.
  const dockReady = await dock.boundingBox();
  const pillReady = await pill.boundingBox();
  for (const [label, before, after] of [
    ["dock", dockWhileLoading, dockReady],
    ["pill", pillWhileLoading, pillReady],
  ] as const) {
    expect(before, `${label} before`).not.toBeNull();
    expect(after, `${label} after`).not.toBeNull();
    expect(Math.abs(after!.x - before!.x), `${label} x`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after!.y - before!.y), `${label} y`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after!.width - before!.width), `${label} width`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after!.height - before!.height), `${label} height`).toBeLessThanOrEqual(0.5);
  }
  const state = await seen(page);
  expect(state.error).toBe(false);
  expect(state.notice).toBe(false);
  expect(state.loading).toBe(true);
  expect(state.states).toContain("loading");
  expect(state.states.at(-1)).toBe("ready");
  expect(errors).toEqual([]);

  // The dock comes back without moving.
  await expect(dock).not.toHaveAttribute("aria-busy", "true");
});

test("8 s schedule delay: loading survives, still no error card", async ({ page }) => {
  test.slow();
  await stubBasemap(page);
  await recordBoot(page);
  await page.route("**/data/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    await route.continue();
  });

  await page.goto("/");
  await expect(page.getByText("Memuat jadwal Gapeka 2026…")).toBeVisible({ timeout: 5_000 });
  await ready(page);

  const state = await seen(page);
  expect(state.error).toBe(false);
  expect(state.notice).toBe(false);
});

test("Slow 3G: quiet loading, then ready, with no app console errors", async ({ page }) => {
  test.slow();
  const errors = collectConsole(page);
  await stubBasemap(page);
  await recordBoot(page);
  const context = page.context();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 400,
    downloadThroughput: (400 * 1024) / 8,
    uploadThroughput: (400 * 1024) / 8,
  });

  await page.goto("/");
  await expect(page.getByText("Memuat jadwal Gapeka 2026…")).toBeVisible({ timeout: 30_000 });
  await ready(page);

  const state = await seen(page);
  expect(state.error).toBe(false);
  expect(state.notice).toBe(false);
  expect(errors).toEqual([]);
});

test("HTTP 500: the card appears only after retries, and Muat ulang recovers", async ({ page }) => {
  test.slow();
  await stubBasemap(page);
  await recordBoot(page);

  let failManifest = true;
  await page.route("**/data/manifest.json", async (route) => {
    if (failManifest) {
      await route.fulfill({ status: 500, contentType: "text/plain", body: "boom" });
      return;
    }
    await route.continue();
  });

  await page.goto("/");
  const card = page.getByRole("alert");
  await expect(card).toContainText("Jadwal tidak dapat dimuat", { timeout: 30_000 });
  await expect(card).toContainText("beberapa percobaan");
  expect(await page.locator("[data-boot-state]").getAttribute("data-boot-state")).toBe("failed");

  failManifest = false;
  await card.getByRole("button", { name: "Muat ulang" }).click();

  // The reload starts a new document, so the observer starts fresh; the
  // pre-reload failure was asserted above through `data-boot-state`.
  await ready(page);
  expect((await seen(page)).states.at(-1)).toBe("ready");
});

test("offline data: a real failure reaches the fatal card", async ({ page }) => {
  test.slow();
  await stubBasemap(page);
  await page.route("**/data/**", (route) => route.abort("internetdisconnected"));

  await page.goto("/");
  const card = page.getByRole("alert");
  await expect(card).toContainText("Jadwal tidak dapat dimuat", { timeout: 30_000 });
  expect(await page.locator("[data-boot-state]").getAttribute("data-boot-state")).toBe("failed");
});

test("dead basemap: plain-background fallback keeps trains and rails", async ({ page }) => {
  test.slow();
  await page.route("https://tiles.openfreemap.org/**", (route) => route.abort());
  await recordBoot(page);

  await page.goto("/");
  await ready(page);

  const map = page.locator('[data-testid="live-map"]');
  await expect.poll(async () => map.getAttribute("data-basemap-fallback"), { timeout: 15_000 }).toBe("1");
  await expect.poll(async () => Number(await map.getAttribute("data-train-features")), { timeout: 30_000 }).toBeGreaterThan(0);

  // Quiet notice, after the grace period, and never the fatal card.
  await expect(
    page.getByText(/Peta dasar tidak termuat/).filter({ visible: true }).first(),
  ).toBeVisible({ timeout: 15_000 });
  const state = await seen(page);
  expect(state.error).toBe(false);
});
