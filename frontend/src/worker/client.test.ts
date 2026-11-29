/**
 * The main-thread side of the worker protocol: response routing.
 *
 * Two streams share one worker. Positions are latest-wins (every frame asks for
 * a new instant); board answers must survive a positions burst, which used to
 * drop them because both shared one `latestId`.
 */
import { describe, expect, it } from "vitest";
import { createWorkerClient, type WorkerClientHandlers } from "./client";
import type { WorkerRequest, WorkerResponse } from "./host";

function fakeWorker() {
  const listeners: Array<(event: MessageEvent<WorkerResponse>) => void> = [];
  const sent: WorkerRequest[] = [];
  const worker = {
    postMessage: (message: WorkerRequest) => {
      sent.push(message);
    },
    addEventListener: (_type: string, listener: EventListener) => {
      listeners.push(listener as (event: MessageEvent<WorkerResponse>) => void);
    },
    removeEventListener: () => {},
    terminate: () => {},
    onerror: null,
    onmessageerror: null,
  };
  return {
    worker,
    sent,
    emit(data: WorkerResponse) {
      for (const listener of listeners) listener({ data } as MessageEvent<WorkerResponse>);
    },
  };
}

function handlers(seen: string[]) {
  const base: WorkerClientHandlers = {
    onReady: () => seen.push("ready"),
    onPositions: (response) => seen.push(`positions:${response.requestId}`),
    onBoard: (response) => seen.push(`board:${response.requestId}`),
    onNotReady: (response) => seen.push(`not-ready:${response.requestId}`),
    onTripsChunk: (response) => seen.push(`chunk:${response.index}`),
    onSnapshotComplete: () => seen.push("complete"),
    onError: (response) => seen.push(`error:${response.message}`),
  };
  return base;
}

describe("worker client response routing", () => {
  it("delivers a not-ready response instead of treating it as an error", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    const { client } = createWorkerClient(fake.worker, handlers(seen));

    client.requestPositions(0);
    const request = fake.sent[0] as Extract<WorkerRequest, { type: "positions" }>;
    fake.emit({ type: "not-ready", requestId: request.requestId });

    expect(seen).toEqual([`not-ready:${request.requestId}`]);
    expect(seen.some((entry) => entry.startsWith("error"))).toBe(false);
  });

  it("keeps a board answer alive across a later positions request", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    const { client } = createWorkerClient(fake.worker, handlers(seen));

    client.requestBoard("GMR", 0);
    const board = fake.sent[0] as Extract<WorkerRequest, { type: "board" }>;
    client.requestPositions(1);
    fake.emit({
      type: "board",
      requestId: board.requestId,
      stationCode: "GMR",
      instant: 0,
      entries: [],
    });

    expect(seen).toContain(`board:${board.requestId}`);
  });

  it("ignores a superseded positions answer", () => {
    const fake = fakeWorker();
    const seen: string[] = [];
    const { client } = createWorkerClient(fake.worker, handlers(seen));

    client.requestPositions(0);
    client.requestPositions(1);
    const [first, second] = fake.sent as Extract<WorkerRequest, { type: "positions" }>[];
    fake.emit({
      type: "positions",
      requestId: first!.requestId,
      instant: 0,
      count: 0,
      geojson: { type: "FeatureCollection", features: [] },
    });
    fake.emit({
      type: "positions",
      requestId: second!.requestId,
      instant: 1,
      count: 0,
      geojson: { type: "FeatureCollection", features: [] },
    });

    expect(seen).toEqual([`positions:${second!.requestId}`]);
  });
});