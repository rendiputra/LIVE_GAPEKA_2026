/**
 * B1: worker failure must land on the `failed` boot state with a retry affordance.
 *
 * Failure modes (A.4):
 *  (i)   worker script 404
 *  (ii)  network abort
 *  (iii) worker throws on initialisation
 *  (iv)  worker lives but never replies -> watchdog (30 s, driven by page.clock)
 *
 * The production bundle has no test-only hooks; the watchdog is driven with
 * `page.clock` instead of real 30 s waits.
 */
import { expect, test } from "@playwright/test";

const TERMINATED_WORKER_TIMEOUT = 40_000;

async function bootState(page: import("@playwright/test").Page) {
  return page.evaluate(() => ({
    boot: document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state"),
    pill: document.body.innerText.includes("Live (Estimasi)"),
    errorCard: /gagal dimuat/i.test(document.body.innerText),
    retry: !!document.querySelector('button[class*="rounded-full"]'),
  }));
}

const MODES: Array<[string, (route: import("@playwright/test").Route) => Promise<void>]> = [
  ["404", async (route) => { await route.fulfill({ status: 404, body: "" }); }],
  ["abort", async (route) => { await route.abort("connectionrefused"); }],
  [
    "init-throws",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: 'throw new Error("init explosion");',
      });
    },
  ],
];

for (const [name, setup] of MODES) {
  test(`worker ${name}: fails fast into the failed state`, async ({ page }) => {
    await page.route(/positions\.worker-.*\.js$/, (route) => setup(route));
    await page.goto("/");
    // Fails within seconds, not at the watchdog: poll for the failed state.
    await expect
      .poll(async () => (await bootState(page)).boot, { timeout: 20_000 })
      .toBe("failed");
    const s = await bootState(page);
    expect(s.errorCard).toBe(true);
    expect(s.retry).toBe(true);
    expect(s.pill).toBe(true); // pill survives the failed state
  });
}

test("worker never replies: watchdog (30 s, page.clock) lands on failed", async ({ page }) => {
  await page.route(/positions\.worker-.*\.js$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "self.onmessage = () => { /* never replies */ };",
    }),
  );
  await page.clock.install({ time: new Date("2026-11-29T15:00:00Z") });
  await page.goto("/");
  await page.waitForTimeout(2_000);
  expect((await bootState(page)).boot).toBe("loading");
  await page.clock.runFor(20_000); // hint fires, still not failed yet
  expect((await bootState(page)).boot).toBe("loading");
  await expect(page.locator("body")).toContainText("Masih memuat");
  await page.clock.runFor(15_000); // crosses 30 s
  await expect
    .poll(async () => (await bootState(page)).boot, { timeout: TERMINATED_WORKER_TIMEOUT })
    .toBe("failed");
  const s = await bootState(page);
  expect(s.errorCard).toBe(true);
  expect(s.retry).toBe(true);
  expect(s.pill).toBe(true);
});

test("retry from the failed state restarts the boot", async ({ page }) => {
  let workerHits = 0;
  await page.route(/positions\.worker-.*\.js$/, async (route) => {
    workerHits += 1;
    if (workerHits === 1) {
      await route.fulfill({ status: 404, body: "" });
      return;
    }
    await route.continue();
  });
  await page.goto("/");
  await expect
    .poll(async () => (await bootState(page)).boot, { timeout: 20_000 })
    .toBe("failed");
  const retry = page.getByRole("button", { name: /Muat ulang/i });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect
    .poll(async () => (await bootState(page)).boot, { timeout: 40_000 })
    .toBe("ready");
});
