/**
 * Terminate-once unit tests.
 *
 * Each `createWorkerClient` owns exactly one worker instance. Every terminal
 * path — fatal error, watchdog, hook cleanup — funnels through
 * `terminateOnce()`, so a worker is never terminated twice and a late message
 * from a terminated instance can never overwrite a new state.
 *
 * A counting fake stands in for `Worker` so "exactly once" is assertable
 * without a real WebWorker (which jsdom does not provide).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerClient, WATCHDOG_TIMEOUT_MS, type WorkerClientHandlers } from "./client";
import type { WorkerRequest, WorkerResponse } from "./host";

function fakeWorkerCounter() {
  const listeners: Array<(event: MessageEvent<WorkerResponse>) => void> = [];
  let terminated = 0;
  const worker = {
    postMessage: (_message: WorkerRequest) => {},
    addEventListener: (_type: string, listener: EventListener) => {
      listeners.push(listener as (event: MessageEvent<WorkerResponse>) => void);
    },
    removeEventListener: () => {},
    terminate: () => {
      terminated += 1;
    },
    // A Worker with working handlers; the fake just stores them so the
    // client's assignment is observable.
    onerror: null as unknown as ((ev: Event) => void) | null,
    onmessageerror: null as unknown as ((ev: MessageEvent) => void) | null,
  };
  return {
    worker,
    terminateCount: () => terminated,
    emit(data: WorkerResponse) {
      for (const l of listeners) l({ data } as MessageEvent<WorkerResponse>);
    },
  };
}

function handlers(seen: string[]): WorkerClientHandlers {
  return {
    onReady: () => seen.push("ready"),
    onPositions: () => seen.push("positions"),
    onBoard: () => seen.push("board"),
    onNotReady: () => seen.push("not-ready"),
    onTripsChunk: () => seen.push("chunk"),
    onSnapshotComplete: () => seen.push("complete"),
    onError: (response) => seen.push(`error:fatal=${response.fatal === true}`),
  };
}

const READY = {
  type: "ready" as const,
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
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("terminate-once", () => {
  it("mount → unmount → mount (StrictMode): each instance terminates exactly once, none leak", () => {
    // React StrictMode mounts the effect, runs the cleanup, then mounts it
    // again. Each mount creates a new worker; each cleanup must terminate it.
    const first = fakeWorkerCounter();
    const second = fakeWorkerCounter();
    const seen: string[] = [];

    const clientA = createWorkerClient(first.worker, handlers(seen));
    clientA.cancelWatchdog(); // cleanup of mount #1
    expect(first.terminateCount()).toBe(1);

    const clientB = createWorkerClient(second.worker, handlers(seen));
    // Mount #2 gets its own, live instance. It must still work — the first
    // instance's termination must not have poisoned anything.
    second.emit(READY);
    expect(seen).toEqual(["ready"]);

    clientB.cancelWatchdog(); // cleanup of mount #2
    expect(second.terminateCount()).toBe(1);
    expect(first.terminateCount()).toBe(1);

    // The final unmount must not double-terminate either instance.
    clientB.cancelWatchdog();
    expect(second.terminateCount()).toBe(1);
    expect(first.terminateCount()).toBe(1);
  });

  it("fatal error then unmount: no double-terminate", () => {
    const fake = fakeWorkerCounter();
    const seen: string[] = [];
    const { cancelWatchdog } = createWorkerClient(fake.worker, handlers(seen));
    fake.worker.onerror?.(new Event("error"));
    expect(fake.terminateCount()).toBe(1);
    cancelWatchdog();
    expect(fake.terminateCount()).toBe(1);
    expect(seen).toEqual(["error:fatal=true"]);
  });

  it("watchdog fires once even if cancel is called after it", () => {
    const fake = fakeWorkerCounter();
    const seen: string[] = [];
    const { cancelWatchdog } = createWorkerClient(fake.worker, handlers(seen));
    vi.advanceTimersByTime(WATCHDOG_TIMEOUT_MS);
    expect(fake.terminateCount()).toBe(1);
    cancelWatchdog();
    expect(fake.terminateCount()).toBe(1);
    expect(seen).toEqual(["error:fatal=true"]);
  });

  it("the watchdog does not fire after unmount (cancelWatchdog)", () => {
    const fake = fakeWorkerCounter();
    const seen: string[] = [];
    const { cancelWatchdog } = createWorkerClient(fake.worker, handlers(seen));
    cancelWatchdog();
    vi.advanceTimersByTime(WATCHDOG_TIMEOUT_MS * 4);
    expect(seen).toEqual([]);
    expect(fake.terminateCount()).toBe(1);
  });

  it("double cancel is idempotent", () => {
    const fake = fakeWorkerCounter();
    const seen: string[] = [];
    const { cancelWatchdog } = createWorkerClient(fake.worker, handlers(seen));
    cancelWatchdog();
    cancelWatchdog();
    expect(fake.terminateCount()).toBe(1);
    expect(seen).toEqual([]);
  });

  it("messages from a terminated worker are ignored (no stale overwrite)", () => {
    const fake = fakeWorkerCounter();
    const seen: string[] = [];
    const { cancelWatchdog } = createWorkerClient(fake.worker, handlers(seen));
    cancelWatchdog();
    fake.emit(READY); // stale: instance already dead
    expect(seen).toEqual([]);
  });
});
