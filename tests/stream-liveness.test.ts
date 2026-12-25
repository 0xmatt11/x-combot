import { afterEach, describe, expect, it, vi } from "vitest";
import { startActivityStream } from "../src/chat/activity-stream.js";
import { readActivityBody } from "../src/chat/activity-stream.js";
import {
  decideStreamLiveness,
  DEFAULT_STREAM_BYTE_STALE_MS,
  DEFAULT_STREAM_HEALTH_LOG_MS,
  DEFAULT_STREAM_MISS_GRACE_MS,
  DEFAULT_STREAM_RECYCLE_MS,
  formatStreamHealth,
  loadStreamLivenessConfig,
  startStreamLivenessSupervisor,
  STREAM_LIVENESS_CHECK_MS,
  type StreamLivenessConfig,
  type StreamLivenessState,
} from "../src/chat/stream-liveness.js";

const config: StreamLivenessConfig = {
  byteStaleMs: 60_000,
  recycleMs: 1_800_000,
  missGraceMs: 15_000,
  healthLogMs: 180_000,
};

function state(partial: StreamLivenessState = {}): StreamLivenessState {
  return { ...partial };
}

describe("decideStreamLiveness", () => {
  it("reconnects when no byte, keepalive included, has arrived for 60s", () => {
    const decision = decideStreamLiveness({
      now: 60_000,
      config,
      state: state({ connectedAt: 0, lastByteAt: 0, lastEventAt: 0 }),
    });
    expect(decision.action).toBe("reconnect");
    expect(decision.kind).toBe("byte-stale");
    expect(decision.reason).toBe("stream stale: no bytes for 60s, reconnecting");
  });

  it("treats a keepalive byte as proof the socket is alive", () => {
    const quiet = decideStreamLiveness({
      now: 200_000,
      config,
      state: state({
        connectedAt: 0,
        lastByteAt: 200_000,
        lastEventAt: 0,
      }),
    });
    expect(quiet.action).toBe("ok");
  });

  it("does not require a recent chat before reconnecting a silent socket", () => {
    const decision = decideStreamLiveness({
      now: 60_000,
      config,
      state: state({ connectedAt: 0, lastByteAt: 0 }),
    });
    expect(decision.kind).toBe("byte-stale");
  });

  it("gives a fresh socket a full stale window", () => {
    const decision = decideStreamLiveness({
      now: 1_000_000,
      config,
      state: state({
        connectedAt: 1_000_000,
        lastEventAt: 100_000,
        lastByteAt: 1_000_000,
      }),
    });
    expect(decision.action).toBe("ok");
  });

  it("suppresses a second byte-stale reconnect until a newer byte arrives", () => {
    const shared = {
      now: 400_000,
      config,
      state: state({ connectedAt: 200_000, lastByteAt: 200_000 }),
    };
    expect(decideStreamLiveness({ ...shared, suppressByteStale: true }).action).toBe("ok");
  });

  it("recycles a long-lived session even when events are flowing", () => {
    const decision = decideStreamLiveness({
      now: 1_800_000,
      config,
      state: state({
        connectedAt: 0,
        lastEventAt: 1_800_000,
        lastChatActivityAt: 1_800_000,
        lastByteAt: 1_800_000,
      }),
    });
    expect(decision.kind).toBe("recycle");
    expect(decision.reason).toBe("stream recycle: planned reconnect after 1800s");
  });

  it("treats a poll miss as proof and does not wait for the stale window", () => {
    const decision = decideStreamLiveness({
      now: 10_000,
      config,
      pollMissed: true,
      state: state({ connectedAt: 10_000, lastEventAt: 10_000, lastChatActivityAt: 10_000 }),
    });
    expect(decision.kind).toBe("poll-miss");
    expect(decision.reason).toBe(
      "stream stale: poll found messages the stream never delivered, reconnecting",
    );
  });

  it("stays quiet while the socket is down", () => {
    expect(
      decideStreamLiveness({
        now: 9_000_000,
        config,
        state: state({ lastChatActivityAt: 9_000_000 }),
      }).action,
    ).toBe("ok");
  });

  it("honors disabled thresholds", () => {
    const off: StreamLivenessConfig = { ...config, byteStaleMs: 0, recycleMs: 0 };
    expect(
      decideStreamLiveness({
        now: 9_000_000,
        config: off,
        state: state({ connectedAt: 0, lastByteAt: 0 }),
      }).action,
    ).toBe("ok");
  });
});

describe("loadStreamLivenessConfig", () => {
  it("uses the documented defaults", () => {
    expect(loadStreamLivenessConfig({})).toEqual({
      byteStaleMs: DEFAULT_STREAM_BYTE_STALE_MS,
      recycleMs: DEFAULT_STREAM_RECYCLE_MS,
      missGraceMs: DEFAULT_STREAM_MISS_GRACE_MS,
      healthLogMs: DEFAULT_STREAM_HEALTH_LOG_MS,
    });
  });

  it("accepts 0 as off and rejects a non-numeric byte threshold", () => {
    expect(loadStreamLivenessConfig({ ACTIVITY_STREAM_RECYCLE_MS: "0" }).recycleMs).toBe(0);
    expect(loadStreamLivenessConfig({ ACTIVITY_STREAM_BYTE_STALE_MS: "0" }).byteStaleMs).toBe(0);
    expect(() => loadStreamLivenessConfig({ ACTIVITY_STREAM_BYTE_STALE_MS: "nope" })).toThrow(
      /ACTIVITY_STREAM_BYTE_STALE_MS/,
    );
  });
});

describe("formatStreamHealth", () => {
  it("reports seconds since the event, keepalive, and poll, plus the interval", () => {
    expect(
      formatStreamHealth(
        {
          lastEventAt: 1_000,
          lastByteAt: 4_000,
          lastPollAt: 2_000,
          lastPollIntervalMs: 300_000,
        },
        5_000,
      ),
    ).toBe("stream health: last event 4s, last keepalive 1s, last poll 3s, poll interval 300000ms");
  });
});

describe("startStreamLivenessSupervisor", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects once for byte silence, then again after a newer byte, and logs health", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let now = 0;
    const current: StreamLivenessState = {
      connectedAt: 0,
      lastByteAt: 0,
    };
    const warnings: string[] = [];
    const infos: string[] = [];
    let reconnects = 0;
    const supervisor = startStreamLivenessSupervisor({
      config: {
        byteStaleMs: 60_000,
        recycleMs: 0,
        missGraceMs: 15_000,
        healthLogMs: STREAM_LIVENESS_CHECK_MS,
      },
      now: () => now,
      snapshot: () => current,
      onReconnect: () => {
        reconnects += 1;
      },
      logInfo: (message) => infos.push(message),
      logWarn: (message) => warnings.push(message),
    });

    now = 60_000;
    await vi.advanceTimersByTimeAsync(STREAM_LIVENESS_CHECK_MS);
    expect(reconnects).toBe(1);
    expect(warnings).toContain("stream stale: no bytes for 60s, reconnecting");
    expect(infos[0]).toContain("stream health:");
    expect(infos[0]).toContain("event loop p99");

    now = 75_000;
    await vi.advanceTimersByTimeAsync(STREAM_LIVENESS_CHECK_MS);
    expect(reconnects).toBe(1);

    current.lastByteAt = 75_000;
    now = 140_000;
    await vi.advanceTimersByTimeAsync(STREAM_LIVENESS_CHECK_MS);
    expect(reconnects).toBe(2);
    supervisor.stop();
  });
});

describe("activity stream reconnect", () => {
  it("keeps a single read open across reconnect and stop", async () => {
    let active = 0;
    let maxActive = 0;
    let opens = 0;
    const handle = startActivityStream({
      nextToken: async () => "token",
      open: (_token, signal) => {
        opens += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const release = () => {
              active = Math.max(0, active - 1);
              try {
                controller.error(new DOMException("aborted", "AbortError"));
              } catch {
                // The reader already cancelled this stream.
              }
            };
            if (signal.aborted) {
              release();
              return;
            }
            signal.addEventListener("abort", release, { once: true });
            controller.enqueue(new TextEncoder().encode("\n"));
          },
        });
        return Promise.resolve(new Response(stream));
      },
      onEvent: async () => {},
    });

    await vi.waitFor(() => expect(opens).toBe(1));
    handle.reconnect();
    await vi.waitFor(() => expect(opens).toBe(2));
    handle.reconnect();
    await vi.waitFor(() => expect(opens).toBe(3));
    expect(maxActive).toBe(1);
    handle.stop();
    await vi.waitFor(() => expect(active).toBe(0));
  });
});

describe("activity stream read queue", () => {
  it("reads the next chunk while a handler is still stalled", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chunks = [
      new TextEncoder().encode('{"n":1}\n'),
      new TextEncoder().encode('{"n":2}\n'),
    ];
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[pulls];
        pulls += 1;
        if (!next) {
          controller.close();
          return;
        }
        controller.enqueue(next);
      },
    });
    let handlers = 0;
    const done = readActivityBody(stream, async () => {
      handlers += 1;
      if (handlers === 1) await gate;
    });
    await vi.waitFor(() => expect(pulls).toBeGreaterThanOrEqual(2));
    expect(handlers).toBe(1);
    release();
    await done;
    expect(handlers).toBe(2);
  });

  it("finishes queued events after the reader is aborted", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chunks = [
      new TextEncoder().encode('{"n":1}\n'),
      new TextEncoder().encode('{"n":2}\n'),
    ];
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[pulls];
        pulls += 1;
        if (!next) {
          controller.close();
          return;
        }
        controller.enqueue(next);
      },
    });
    const seen: number[] = [];
    const abort = new AbortController();
    const done = readActivityBody(
      stream,
      async (event) => {
        seen.push((event as { n: number }).n);
        if (seen.length === 1) await gate;
      },
      { signal: abort.signal },
    );
    await vi.waitFor(() => expect(seen).toEqual([1]));
    abort.abort();
    release();
    await done;
    expect(seen).toEqual([1, 2]);
  });
});
