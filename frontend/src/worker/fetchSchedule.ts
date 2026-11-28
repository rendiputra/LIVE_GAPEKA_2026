/**
 * Fetching the exported schedule inside the worker.
 *
 * The manifest lists content-hashed filenames; using them means a new export
 * never serves a stale file from the HTTP cache. The transport is a parameter so
 * this module has no hidden dependency on `fetch`, and so the tests can assert
 * exactly which URLs are requested.
 */
import { buildSnapshot, type RawExport } from "../engine/load";
import type { ScheduleSnapshot } from "../engine/types";

export type FetchJson = (url: string) => Promise<unknown>;

/** Per-request ceiling. A hung connection must not leave the app loading forever. */
export const REQUEST_TIMEOUT_MS = 10_000;

const defaultFetchJson: FetchJson = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  return response.json() as Promise<unknown>;
};

function joinUrl(base: string, name: string): string {
  return `${base.replace(/\/+$/, "")}/${name}`;
}

/**
 * Load and build the snapshot from `baseUrl`.
 *
 * `manifest.json` is always fetched first and is never hash-suffixed: it is the
 * document that names the hashed files.
 */
export async function fetchSnapshot(
  baseUrl: string,
  fetchJson: FetchJson = defaultFetchJson,
): Promise<ScheduleSnapshot> {
  const manifestUrl = joinUrl(baseUrl, "manifest.json");

  let manifest: RawExport["manifest"];
  try {
    manifest = (await fetchJson(manifestUrl)) as RawExport["manifest"];
  } catch (error) {
    throw new Error(`cannot load ${manifestUrl}: ${String(error)}`);
  }

  const files = manifest.files ?? {};
  const resolve = (name: "stations" | "segments" | "trips"): string =>
    joinUrl(baseUrl, files[name] ?? `${name}.json`);

  const [stations, segments, trips] = await Promise.all([
    fetchJson(resolve("stations")) as Promise<RawExport["stations"]>,
    fetchJson(resolve("segments")) as Promise<RawExport["segments"]>,
    fetchJson(resolve("trips")) as Promise<RawExport["trips"]>,
  ]);

  return buildSnapshot({ manifest, stations, segments, trips });
}
export interface RetryOptions {
  /** Total attempts, including the first. */
  readonly attempts?: number;
  /** First backoff; doubles on every retry. */
  readonly baseDelayMs?: number;
  /** Injected so tests do not wait in real time. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Load the schedule, retrying with exponential backoff.
 *
 * Only a real failure reaches this function's rejection — a transient 500, a
 * dropped connection or a timeout gets another chance before the UI is allowed
 * to show its fatal card.
 */
export async function fetchSnapshotWithRetry(
  baseUrl: string,
  fetchJson: FetchJson = defaultFetchJson,
  options: RetryOptions = {},
): Promise<ScheduleSnapshot> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 800;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchSnapshot(baseUrl, fetchJson);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
