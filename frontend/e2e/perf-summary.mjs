// Summarise Lighthouse LHR files into the before/after table used by the
// report. Raw LHRs are ~1 MB each and stay out of git; this compact summary is
// the artefact the report quotes.
//
//   node e2e/perf-summary.mjs before=/tmp/b1.json,/tmp/b2.json after=/tmp/a1.json,/tmp/a2.json
import { readFileSync, writeFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.split("=");
    return [key, value.split(",")];
  }),
);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

function readRun(file) {
  const lhr = JSON.parse(readFileSync(file, "utf8"));
  const a = lhr.audits;
  return {
    performance: Math.round((lhr.categories.performance?.score ?? 0) * 100),
    accessibility: Math.round((lhr.categories.accessibility?.score ?? 0) * 100),
    best_practices: Math.round((lhr.categories["best-practices"]?.score ?? 0) * 100),
    seo: Math.round((lhr.categories.seo?.score ?? 0) * 100),
    lcp_ms: Math.round(a["largest-contentful-paint"].numericValue),
    tbt_ms: Math.round(a["total-blocking-time"].numericValue),
    cls: Number(a["cumulative-layout-shift"].numericValue.toFixed(5)),
    speed_index_ms: Math.round(a["speed-index"].numericValue),
  };
}

function summarise(files) {
  const runs = files.map(readRun);
  return {
    runs,
    median: {
      performance: median(runs.map((r) => r.performance)),
      lcp_ms: median(runs.map((r) => r.lcp_ms)),
      tbt_ms: median(runs.map((r) => r.tbt_ms)),
      cls: median(runs.map((r) => r.cls)),
      speed_index_ms: median(runs.map((r) => r.speed_index_ms)),
    },
  };
}

const summary = {
  conditions: {
    lighthouse: "13.x, mobile default form factor, simulated throttling (4x CPU, 1.6 Mbps, 150 ms RTT)",
    server: "same machine, gzip static server, identical data (content hash 2f8588adc0168c0e)",
    tiles: "real OpenFreeMap tiles (not stubbed)",
    before: "the deployed bundle (frontend/dist at commit 25f81f3)",
    after: "the fixed bundle",
  },
  before: summarise(args.before ?? []),
  after: summarise(args.after ?? []),
};

writeFileSync(new URL("../../data/review/frontend_perf.json", import.meta.url), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
