// Production smoke test: real network, real tiles, real replay.
//
//   make smoke-prod URL=https://live-ka.rendiputra-dev.workers.dev/
//
// Exits non-zero on any failed check and writes data/review/smoke_prod.json.
// Checks: the deployed bundle is the fixed one, no console errors, no error
// card, positions within the configured timeout, replay 2026-12-01 09:00 has
// KA 249, replay 2026-12-02 00:05 has KA 260F (with fakultatif enabled), the
// Tentang hash equals the local build, and the cache/compression headers.
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const TARGET = process.env.URL ?? process.argv[2];
if (!TARGET) {
  console.error("usage: URL=https://… node e2e/smoke-prod.mjs");
  process.exit(2);
}
const OUT = process.env.SMOKE_OUT ?? "../data/review/smoke_prod.json";
const POSITION_TIMEOUT_MS = Number(process.env.POSITION_TIMEOUT_MS ?? 30_000);
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const consoleErrors = [];
page.on("console", (message) => {
  if (message.type() !== "error") return;
  if (/GL Driver Message|WebGL/i.test(message.text())) return;
  consoleErrors.push(message.text());
});
page.on("pageerror", (error) => consoleErrors.push(String(error)));

const header = (url) => {
  const raw = execFileSync(
    "curl",
    ["-sS", "-o", "/dev/null", "-D", "-", "-H", "Accept-Encoding: gzip, br, zstd", "-w", "\nBYTES %{size_download}", url],
    { encoding: "utf8" },
  );
  const [head, tail] = raw.split("\nBYTES ");
  const lines = head.trim().split(/\r?\n/);
  const status = Number(lines[0]?.split(" ")[1] ?? 0);
  const headers = {};
  for (const line of lines.slice(1)) {
    const index = line.indexOf(":");
    if (index > 0) headers[line.slice(0, index).toLowerCase().trim()] = line.slice(index + 1).trim();
  }
  return { status, headers, bytes: Number(tail?.trim() ?? 0) };
};

const localManifest = JSON.parse(
  readFileSync(new URL("../public/data/manifest.json", import.meta.url), "utf8"),
);

try {
  await page.goto(TARGET, { waitUntil: "commit", timeout: 45_000 });
  const hasFixedBundle = await page
    .waitForSelector("[data-boot-state]", { timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  check("deployed bundle has the boot state machine", hasFixedBundle, hasFixedBundle ? "" : "old bundle?");
  if (!hasFixedBundle) throw new Error("old bundle deployed");

  await page.waitForFunction(
    () => document.querySelector("[data-boot-state]")?.getAttribute("data-boot-state") === "ready",
    null,
    { timeout: 45_000 },
  );
  const map = page.locator('[data-testid="live-map"]');
  await page.waitForFunction(
    (timeout) => {
      const el = document.querySelector('[data-testid="live-map"]');
      return Number(el?.getAttribute("data-train-features") ?? 0) > 0 || timeout === 0;
    },
    POSITION_TIMEOUT_MS,
    { timeout: POSITION_TIMEOUT_MS + 5_000 },
  ).catch(() => undefined);
  const trains = Number(await map.getAttribute("data-train-features"));
  check("positions appear", trains > 0, `${trains} trains`);
  check("no fatal error card", (await page.getByRole("alert").count()) === 0);

  // Newer builds stream the searchable snapshot after boot; older fixed builds
  // already have it. Only wait when the attribute exists.
  const snapshotAttr = await page
    .locator("[data-boot-state]")
    .getAttribute("data-snapshot-trips");
  if (snapshotAttr !== null) {
    await page.waitForFunction(
      () => Number(document.querySelector("[data-boot-state]")?.getAttribute("data-snapshot-trips") ?? 0) > 0,
      null,
      { timeout: 30_000 },
    );
  }

  const replay = async (date, minutes) => {
    await page.getByLabel("Tanggal simulasi").fill(date);
    await page.getByRole("slider", { name: /Geser waktu/i }).fill(String(minutes));
    await page.getByText(/Simulasi \(Estimasi\)/).filter({ visible: true }).first().waitFor();
  };

  // 2026-12-01 09:00 WIB — KA 249 must be running and searchable.
  await replay("2026-12-01", 540);
  await page.locator("#search").fill("249");
  const results = page.getByRole("dialog", { name: "Hasil pencarian" });
  await results.waitFor({ state: "visible" });
  await results.getByRole("region", { name: "Kereta Api" }).getByRole("button").first().click();
  const inspector = page.getByRole("region", { name: /Inspektori KA 249/i });
  await inspector.waitFor({ state: "visible", timeout: 15_000 });
  // The inspector renders before the worker answers for the scrubbed instant.
  await page
    .waitForFunction(
      () => {
        const el = document.querySelector('[aria-label^="Inspektori KA 249"]');
        return el !== null && !/tidak aktif/i.test(el.textContent ?? "");
      },
      null,
      { timeout: 15_000 },
    )
    .catch(() => undefined);
  check("replay 2026-12-01 09:00 shows KA 249", !/tidak aktif/i.test(await inspector.innerText()));
  await page.keyboard.press("Escape");

  // 2026-12-02 00:05 WIB — the previous service date's KA 260F tail.
  await page.getByRole("button", { name: "Filter kereta" }).filter({ visible: true }).first().click();
  await page
    .getByRole("dialog", { name: "Filter kereta" })
    .filter({ visible: true })
    .getByRole("checkbox", { name: /Tampilkan KA fakultatif/i })
    .check();
  await page.keyboard.press("Escape");
  await replay("2026-12-02", 5);
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="live-map"]')?.getAttribute("data-train-numbers") ?? "").split(",").includes("260F"),
    null,
    { timeout: 20_000 },
  );
  check("replay 2026-12-02 00:05 includes KA 260F", true);
  await page.locator("#search").fill("260F");
  await results.waitFor({ state: "visible" });
  check("search finds KA 260F", (await results.innerText()).includes("260F"));

  // Data hash must match the local build.
  await page.getByRole("button", { name: "Tentang aplikasi ini" }).click();
  const about = page.getByRole("dialog", { name: /Tentang/i });
  await about.waitFor({ state: "visible" });
  const aboutText = await about.innerText();
  check(
    "Tentang shows the local data hash",
    aboutText.includes(localManifest.content_hash),
    localManifest.content_hash,
  );
  await page.keyboard.press("Escape");

  // Headers + compression. Local `vite preview` ignores `_headers`, so the
  // functional run can skip these with SMOKE_SKIP_HEADERS=1.
  if (process.env.SMOKE_SKIP_HEADERS === "1") {
    check("header checks skipped (local preview)", true, "SMOKE_SKIP_HEADERS=1");
  } else {
  const index = header(TARGET);
  check("index.html is not cached", /no-cache|max-age=0/i.test(index.headers["cache-control"] ?? ""), index.headers["cache-control"] ?? "missing");
  const scriptSrc = await page.locator("script[src]").first().getAttribute("src");
  const asset = header(new URL(scriptSrc ?? "", TARGET).href);
  check(
    "hashed assets are immutable",
    /immutable/i.test(asset.headers["cache-control"] ?? "") && /max-age=31536000/i.test(asset.headers["cache-control"] ?? ""),
    asset.headers["cache-control"] ?? "missing",
  );
  check("assets are compressed", Boolean(asset.headers["content-encoding"]), `${asset.headers["content-encoding"] ?? "none"}, ${asset.bytes} B`);
  const manifestHeader = header(new URL("data/manifest.json", TARGET).href);
  check(
    "data/manifest.json is not cached",
    /no-cache|max-age=0/i.test(manifestHeader.headers["cache-control"] ?? ""),
    manifestHeader.headers["cache-control"] ?? "missing",
  );
  const trips = header(new URL(`data/${localManifest.files.trips}`, TARGET).href);
  check(
    "hashed data is immutable and compressed",
    /immutable/i.test(trips.headers["cache-control"] ?? "") && Boolean(trips.headers["content-encoding"]),
    `${trips.headers["content-encoding"] ?? "none"}, ${trips.bytes} B`,
  );
  // Every manifest file must be reachable (HTTP 200, non-zero bytes, content-encoding).
  // This closes the class of failure where the bundle ships but data/ files 404.
  for (const [key, filename] of Object.entries(localManifest.files)) {
    const h = header(new URL(`data/${filename}`, TARGET).href);
    check(
      `manifest file ${key} (${filename}) reachable`,
      h.status === 200 && h.bytes > 0 && Boolean(h.headers["content-encoding"]),
      `status=${h.status} bytes=${h.bytes} enc=${h.headers["content-encoding"] ?? "none"}`,
    );
  }
  }

  check("no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
} catch (error) {
  check("smoke run completed", false, String(error));
} finally {
  const failed = checks.filter((entry) => !entry.ok);
  const summary = {
    url: TARGET,
    checked_at: new Date().toISOString(),
    effective_from: localManifest.effective_from,
    data_hash: localManifest.content_hash,
    ok: failed.length === 0,
    checks,
    console_errors: consoleErrors,
  };
  writeFileSync(OUT, JSON.stringify(summary, null, 2) + "\n");
  console.log(`\n${failed.length === 0 ? "PASS" : `${failed.length} FAILED`} — ${OUT}`);
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
