// LCP element + CLS under Lighthouse-like throttling.
//
//   LH_URL=… LH_OUT=data/review/frontend_lcp_after.json node e2e/lcp-element.mjs
//
// The Lighthouse JSON does not expose the LCP element for this page (the
// element is removed when loading finishes), so this probe records the
// PerformanceObserver entries verbatim.
import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";

const URL = process.env.LH_URL ?? "http://127.0.0.1:4183/";
const OUT = process.env.LH_OUT;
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
  w.__lcp = [];
  w.__cls = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const e = entry;
      w.__lcp.push({
        startTime: e.startTime,
        size: e.size ?? 0,
        tag: e.element?.tagName ?? null,
        cls: e.element?.className?.toString().slice(0, 80) ?? null,
        text: (e.element?.textContent ?? "").replace(/\s+/g, " ").slice(0, 90),
      });
    }
  }).observe({ type: "largest-contentful-paint", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (!entry.hadRecentInput) w.__cls += entry.value;
    }
  }).observe({ type: "layout-shift", buffered: true });
});

await page.goto(URL, { waitUntil: "commit" });
await page.waitForTimeout(20_000);
const out = await page.evaluate(() => {
  const w = window;
  return { lcp: w.__lcp, cls: w.__cls, boot: document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state") };
});
if (OUT) writeFileSync(OUT, JSON.stringify({ url: URL, ...out }, null, 2) + "\n");
console.log(JSON.stringify(out, null, 1));
await browser.close();
