/**
 * Watchdog unit tests with fake timers.
 *
 * The watchdog fires `onError(fatal)` when a worker never answers (404/abort/
 * throw-on-init all converge here in production; 404/abort/throw also fire
 * `onerror`, which B1 wires in the client). These tests pin the timer behaviour:
 * it fires if nothing answers, it does NOT fire if a message arrives, and a
 * released worker cannot report a phantom failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerClient, WATCHDOG_TIMEOUT_MS, type WorkerClientHandlers } from "./client";
import type { WorkerRequest, WorkerResponse } from "./host";

function fakeWorker() {
  const listeners: Array<(event: MessageEvent<WorkerResponse>) => void> = [];
  const sent: WorkerRequest[] = [];
  let terminated = 0;
  const worker = {
    postMessage: (message: WorkerRequest) => {
      sent.push(message);
    },
    addEventListener: (_type: string, listener: EventListener) => {
      listeners.push(listener as (event: MessageEvent<WorkerResponse>) => void);
    },
    removeEventListener: () => {},
    terminate: () => {
      terminated += 1;
    },
    onerror: null as ((ev: Event) => void) | null,
    onmessageerror: null as ((ev: MessageEvent) => void) | null,
  };
  return {
    worker,
    sent,
    terminated: () => terminated,
    emit(data: WorkerResponse) {
      for (const l of listeners) l({ data } as MessageEvent<WorkerResponse>);
    },
  };
}

function handlers(seen: string[]) {
  const base: WorkerClientHandlers = {
    onReady: () => seen.push("ready"),
    onPositions: () => seen.push("positions"),
    onBoard: () => seen.push("board"),
    onNotReady: () => seen.push("not-ready"),
    onTripsChunk: () => seen.push("chunk"),
    onSnapshotComplete: () => seen.push("complete"),
    onError: (response) => seen.push(`error:fatal=${response.fatal ?? false}`),
  };
  return base;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("boot watchdog", () => {
  it("fires after WATCHDOG_TIMEOUT_MS when nothing answers", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    createWorkerClient(fake.worker, handlers(seen));
    vi.advanceTimersByTime(WATCHDOG_TIMEOUT_MS - 1);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(["error:fatal=true"]);
    expect(fake.terminated()).toBe(1);
  });

  it("does not fire if a ready message arrives first", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    createWorkerClient(fake.worker, handlers(seen));
    fake.emit({
      type: "ready",
      snapshotMetaJson: "{}",
      stationsJson: "[]",
      railJson: "{}",
      railCount: 0,
      stationCount: 0,
      versionName: "test",
      effectiveFrom: "2026-12-01",
      effectiveTo: null,
      contentHash: "abc",
      maxDayOffset: 2,
      trips: 0,
      segments: 0,
      stations: 0,
      attribution: { osm: "", osm_url: "", disclaimer: "" },
    });
    vi.advanceTimersByTime(WATCHDOG_TIMEOUT_MS * 4);
    expect(seen).toEqual(["ready"]);
  });

  it("a terminated worker cannot report a phantom failure afterwards", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    const { cancelWatchdog } = createWorkerClient(fake.worker, handlers(seen));
    cancelWatchdog();
    vi.advanceTimersByTime(WATCHDOG_TIMEOUT_MS * 4);
    expect(seen).toEqual([]);
  });

  it("subsequent messages after termination are ignored (stale worker)", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    const { client } = createWorkerClient(fake.worker, handlers(seen));
    vi.advanceTimersByTime(WATCHDOG_TIMEOUT_MS);
    expect(seen).toEqual(["error:fatal=true"]);
    // A late ready from the now-terminated worker must not be dispatched.
    fake.emit({
      type: "ready",
      snapshotMetaJson: "{}",
      stationsJson: "[]",
      railJson: "{}",
      railCount: 0,
      stationCount: 0,
      versionName: "test",
      effectiveFrom: "2026-12-01",
      effectiveTo: null,
      contentHash: "abc",
      maxDayOffset: 2,
      trips: 0,
      segments: 0,
      stations: 0,
      attribution: { osm: "", osm_url: "", disclaimer: "" },
    });
    expect(seen).toEqual(["error:fatal=true"]);
    expect(client).toBeDefined();
  });

  it("onerror is wired and reports fatal", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    createWorkerClient(fake.worker, handlers(seen));
    expect(fake.worker.onerror).not.toBeNull();
    fake.worker.onerror?.(new Event("error"));
    expect(seen).toEqual(["error:fatal=true"]);
    expect(fake.terminated()).toBe(1);
  });

  it("watchdog value is named and purposeful", () => {
    expect(WATCHDOG_TIMEOUT_MS).toBe(30_000);
  });
});
