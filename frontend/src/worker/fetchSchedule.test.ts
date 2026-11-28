/**
 * The worker fetches the exported JSON off the main thread. The transport is
 * injected so the cache-busting rules are testable without a network.
 */
import { describe, expect, it } from "vitest";
import { fetchSnapshot, fetchSnapshotWithRetry } from "./fetchSchedule";
import { readExportedBundle } from "../engine/testUtils";

describe("fetchSnapshot", () => {
  it("prefers the content-hashed filenames the manifest lists", async () => {
    const raw = await readExportedBundle();
    const requested: string[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      requested.push(url);
      if (url.endsWith("manifest.json")) return raw.manifest;
      if (url.includes("stations.")) return raw.stations;
      if (url.includes("segments.")) return raw.segments;
      if (url.includes("trips.")) return raw.trips;
      throw new Error(`unexpected url ${url}`);
    };

    const snapshot = await fetchSnapshot("/data", fetchJson);

    expect(requested[0]).toBe("/data/manifest.json");
    expect(requested).toContain(`/data/${raw.manifest.files!.stations}`);
    expect(snapshot.versionName).toBe("Gapeka 2026");
    expect(snapshot.trips).toHaveLength(625);
  });

  it("falls back to the plain filenames when the manifest has no file list", async () => {
    const raw = await readExportedBundle();
    const { files: _files, ...manifestWithoutFiles } = raw.manifest;
    const requested: string[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      requested.push(url);
      if (url.endsWith("manifest.json")) return manifestWithoutFiles;
      if (url.endsWith("stations.json")) return raw.stations;
      if (url.endsWith("segments.json")) return raw.segments;
      if (url.endsWith("trips.json")) return raw.trips;
      throw new Error(`unexpected url ${url}`);
    };

    await fetchSnapshot("/data/", fetchJson);

    expect(requested).toContain("/data/stations.json");
    expect(requested.every((url) => !url.endsWith("//stations.json"))).toBe(true);
  });

  it("surfaces a load failure with the URL that failed", async () => {
    const fetchJson = async (url: string): Promise<unknown> => {
      throw new Error(`404 ${url}`);
    };
    await expect(fetchSnapshot("/data", fetchJson)).rejects.toThrow(/\/data\/manifest\.json/);
  });
});
describe("fetchSnapshotWithRetry", () => {
  it("retries a transient failure and succeeds on the third attempt", async () => {
    const raw = await readExportedBundle();
    let manifestCalls = 0;
    const requested: string[] = [];
    const delays: number[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      requested.push(url);
      if (url.endsWith("manifest.json")) {
        manifestCalls += 1;
        if (manifestCalls < 3) throw new Error("503 Service Unavailable");
        return raw.manifest;
      }
      if (url.includes("stations.")) return raw.stations;
      if (url.includes("segments.")) return raw.segments;
      if (url.includes("trips.")) return raw.trips;
      throw new Error(`unexpected ${url}`);
    };

    const snapshot = await fetchSnapshotWithRetry("/data", fetchJson, {
      attempts: 3,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(manifestCalls).toBe(3);
    expect(delays).toEqual([100, 200]);
    expect(snapshot.trips).toHaveLength(625);
  });

  it("gives up after the configured attempts and keeps the failing URL", async () => {
    const delays: number[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      throw new Error(`500 for ${url}`);
    };
    await expect(
      fetchSnapshotWithRetry("/data", fetchJson, {
        attempts: 3,
        baseDelayMs: 50,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow(/\/data\/manifest\.json/);
    expect(delays).toEqual([50, 100]);
  });
});
