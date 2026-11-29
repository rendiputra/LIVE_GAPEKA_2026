// Boot performance probe: main-thread long tasks and the two meaningful marks.
//
//   URL=http://127.0.0.1:4183/ OUT=data/review/boot_longtasks_after.json \
//     node e2e/perf-boot.mjs
//
// Conditions match Lighthouse mobile: 4x CPU slowdown, 1.6 Mbps, 150 ms RTT,
// real OpenFreeMap tiles. Reports the raw long tasks (duration > 50 ms), the
// time the schedule became ready, the time the first train feature reached the
// map, and the LCP entries.
import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";

const URL = process.env.URL ?? "http://127.0.0.1:4183/";
const OUT = process.env.OUT ?? null;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send("Network.enable");
await cdp.send("Network.emulateNetworkConditions", {
  offline: false,
  latency: 150,
  downloadThroughput: (1638.4 * 1024) / 8,
  uploadThroughput: (750 * 1024) / 8,
});
await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

await page.addInitScript(() => {
  const w = window;
  w.__longTasks = [];
  w.__lcp = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      w.__longTasks.push({ start: entry.startTime, duration: entry.duration });
    }
  }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      w.__lcp.push({ start: entry.startTime, size: entry.size ?? 0 });
    }
  }).observe({ type: "largest-contentful-paint", buffered: true });
});

if (process.env.BLOCK_TILES === "1") {
  await page.route("**tiles.openfreemap.org/**", (route) => route.abort());
}
const t0 = Date.now();
await page.goto(URL, { waitUntil: "commit" });
const times = { schedule_ready_ms: null, first_train_ms: null };
while (Date.now() - t0 < 40_000) {
  const state = await page.evaluate(() => {
    const root = document.querySelector("[data-boot-state]");
    const map = document.querySelector('[data-testid="live-map"]');
    return {
      boot: root?.getAttribute("data-boot-state") ?? null,
      trains: Number(map?.getAttribute("data-train-features") ?? 0),
      rails: Number(map?.getAttribute("data-rail-features") ?? 0),
    };
  });
  if (times.schedule_ready_ms === null && state.boot === "ready") {
    times.schedule_ready_ms = Date.now() - t0;
  }
  if (times.first_train_ms === null && state.trains > 0) {
    times.first_train_ms = Date.now() - t0;
  }
  if (times.first_train_ms !== null && times.schedule_ready_ms !== null) break;
  await page.waitForTimeout(50);
}
await page.waitForTimeout(2_000);

const data = await page.evaluate(() => {
  const w = window;
  return {
    longTasks: w.__longTasks ?? [],
    lcp: w.__lcp ?? [],
    marks: performance.getEntriesByType("mark").map((m) => ({ name: m.name, startTime: m.startTime })),
  };
});

const over100 = data.longTasks.filter((task) => task.duration > 100);
const summary = {
  url: URL,
  conditions: "4x CPU, 1.6 Mbps, 150 ms RTT, real tiles",
  ...times,
  longTasks: {
    count: data.longTasks.length,
    over_100ms: over100.length,
    total_ms: Math.round(data.longTasks.reduce((sum, task) => sum + task.duration, 0)),
    worst_ms: Math.round(Math.max(0, ...data.longTasks.map((task) => task.duration))),
    items: data.longTasks.map((task) => ({ start: Math.round(task.start), duration: Math.round(task.duration) })),
  },
  marks: data.marks,
  lcp_ms: data.lcp.length ? Math.round(data.lcp.at(-1).startTime) : null,
};
if (OUT) writeFileSync(OUT, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
await browser.close();
