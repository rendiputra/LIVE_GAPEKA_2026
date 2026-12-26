// First-load state trace, for diagnosing boot regressions.
//
//   TRACE_URL=https://…/ TRACE_DELAY=3000 node e2e/boot-trace.mjs
//
// Writes one JSON document to stdout: the ordered worker messages and every
// first sighting of a UI boot state. `TRACE_DELAY` artificially delays the
// schedule files so a fast local machine reproduces a slow first load.
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RAIL_SEGMENTS = String(
  JSON.parse(readFileSync(resolve(HERE, "../public/data/manifest.json"), "utf8")).counts.segments,
);

const URL = process.env.TRACE_URL ?? "http://127.0.0.1:4183/";
const DELAY = Number(process.env.TRACE_DELAY ?? 0);
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const t0 = Date.now();

await page.addInitScript(() => {
  const Native = window.Worker;
  window.__boot = [];
  window.Worker = function (url, options) {
    const worker = new Native(url, options);
    worker.addEventListener("message", (event) => {
      const data = event.data;
      window.__boot.push({ t: performance.now(), kind: "worker->main", type: data?.type, message: data?.message });
    });
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message) => {
      window.__boot.push({ t: performance.now(), kind: "main->worker", type: message?.type });
      return post(message);
    };
    return worker;
  };
  window.Worker.prototype = Native.prototype;
});

if (DELAY > 0) {
  await page.route("**/data/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, DELAY));
    await route.continue();
  });
}

await page.goto(URL, { waitUntil: "commit" });

const states = [];
let lastKey = "";
const started = Date.now();
while (Date.now() - started < 25_000) {
  const state = await page.evaluate(() => {
    const text = document.body?.innerText ?? "";
    const visible = (needle) => {
      const node = [...document.querySelectorAll("p,h2,span")].find((el) => (el.textContent ?? "").includes(needle));
      return node ? node.getBoundingClientRect().width > 0 : false;
    };
    const map = document.querySelector('[data-testid="live-map"]');
    return {
      boot: document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state") ?? null,
      loadingCard: visible("Memuat jadwal Gapeka 2026"),
      errorCard: visible("Jadwal tidak dapat dimuat"),
      layerNotice: visible("layer peta belum termuat") || visible("Peta dasar tidak termuat"),
      rails: map?.getAttribute("data-rail-features") ?? null,
      trains: map?.getAttribute("data-train-features") ?? null,
      worker: window.__boot ?? [],
    };
  });
  const key = [state.boot, state.loadingCard, state.errorCard, state.layerNotice, state.rails, state.trains].join("|");
  if (key !== lastKey) {
    lastKey = key;
    states.push({ ms: Date.now() - started, ...state, worker: undefined });
  }
  if (state.rails === RAIL_SEGMENTS && Number(state.trains) > 0) break;
  await page.waitForTimeout(100);
}

const worker = await page.evaluate(() => window.__boot ?? []);
console.log(
  JSON.stringify(
    {
      url: URL,
      data_delay_ms: DELAY,
      states,
      worker_events: worker.filter((event) => event.type !== "positions" || event.kind === "main->worker"),
    },
    null,
    2,
  ),
);
await browser.close();
