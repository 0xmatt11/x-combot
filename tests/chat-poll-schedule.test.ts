import { afterEach, describe, expect, it, vi } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import {
  ChatPoller,
  loadChatPollConcurrency,
  nextChatPollWaitMs,
} from "../src/chat/poller.js";
import { watermarkKey } from "../src/chat/ids.js";
import type { ChatService } from "../src/chat/service.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const GROUP = "g100";
const NOW = Date.parse("2026-11-29T13:22:00.000Z");
const ALICE = { id: "alice-1", username: "alice", name: "Alice" };

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "RULES_TEXT",
  help: "HELP_TEXT",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 2, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 300_000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "miladybot",
    ownerId: "owner-1",
    globalAdminIds: [],
    defaults,
  };
}

function command(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text">): DmEvent {
  return {
    eventType: "MessageCreate",
    conversationId: GROUP,
    senderId: ALICE.id,
    sender: ALICE,
    participantIds: [],
    participants: [],
    mentions: [],
    ...partial,
  };
}

function emptyPull() {
  return { events: [] as DmEvent[], newestId: "n", watermarkId: "n" };
}

function rateLimit(retryAfterMs = 60_000): Error {
  return Object.assign(new Error("HTTP 429"), { status: 429, retryAfterMs });
}

describe("Chat poll schedule", () => {
  const stores: Store[] = [];
  const pollers: ChatPoller[] = [];

  afterEach(() => {
    for (const poller of pollers) poller.stop();
    pollers.length = 0;
    for (const store of stores) store.close();
    stores.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function track(poller: ChatPoller, store: Store): void {
    pollers.push(poller);
    stores.push(store);
  }

  it("computes a start-to-start wait and leaves a full backoff intact", () => {
    expect(nextChatPollWaitMs(0, 300_000)).toBe(300_000);
    expect(nextChatPollWaitMs(40_000, 300_000)).toBe(260_000);
    expect(nextChatPollWaitMs(300_000, 300_000)).toBe(0);
    expect(nextChatPollWaitMs(450_000, 300_000)).toBe(0);
    expect(loadChatPollConcurrency({})).toBe(4);
    expect(loadChatPollConcurrency({ CHAT_POLL_CONCURRENCY: "8" })).toBe(8);
    expect(() => loadChatPollConcurrency({ CHAT_POLL_CONCURRENCY: "9" })).toThrow(
      /CHAT_POLL_CONCURRENCY/,
    );
  });

  it("runs the next tick on the configured interval measured from the start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 1_000_000;
    const interval = 300_000;
    let pulls = 0;
    const gaps: number[] = [];
    const store = new Store(":memory:");
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          now += 250_000;
          return emptyPull();
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      interval,
      [GROUP],
      50,
      interval,
      {
        now: () => now,
        onPollTiming: (timing) => {
          if (timing.sincePreviousMs !== undefined) gaps.push(timing.sincePreviousMs);
        },
      },
    );
    track(poller, store);

    await poller.tick();
    expect(pulls).toBe(1);
    now += 49_999;
    await vi.advanceTimersByTimeAsync(49_999);
    expect(pulls).toBe(1);
    now += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(pulls).toBe(2);
    expect(gaps).toEqual([300_000]);
  });

  it("starts the next tick immediately when work already exceeded the interval, without overlapping", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 0;
    let pulls = 0;
    let active = 0;
    let maxActive = 0;
    const store = new Store(":memory:");
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          pulls += 1;
          now += 400_000;
          active -= 1;
          return emptyPull();
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      300_000,
      [GROUP],
      50,
      300_000,
      { now: () => now },
    );
    track(poller, store);

    const first = poller.tick();
    const second = poller.tick();
    expect(pulls).toBe(0);
    await first;
    await second;
    expect(pulls).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(pulls).toBe(2);
    expect(maxActive).toBe(1);
  });

  it("keeps a rate-limit backoff after the failure instead of shortening it by the pass", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 5_000;
    let pulls = 0;
    const store = new Store(":memory:");
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          now += 250_000;
          if (pulls === 1) throw rateLimit(60_000);
          return emptyPull();
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      300_000,
      [GROUP],
      50,
      300_000,
      { now: () => now },
    );
    track(poller, store);

    await poller.tick();
    now += 59_999;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(pulls).toBe(1);
    now += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(pulls).toBe(2);
  });

  it("polls groups together up to the concurrency cap and stops a 429 from starting more", async () => {
    const groups = ["g1", "g2", "g3", "g4"];
    const started: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = new Store(":memory:");
    const poller = new ChatPoller(
      {
        pullNew: async (id: string) => {
          started.push(id);
          await gate;
          return emptyPull();
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      300_000,
      groups,
      50,
      300_000,
      { pollConcurrency: 2 },
    );
    track(poller, store);

    const pending = poller.pollOnce();
    await vi.waitFor(() => expect(started).toEqual(["g1", "g2"]));
    release();
    await pending;
    expect(started).toEqual(groups);

    const limited: string[] = [];
    const blocked = new Store(":memory:");
    const serial = new ChatPoller(
      {
        pullNew: async (id: string) => {
          limited.push(id);
          if (id === "g1") throw rateLimit();
          return emptyPull();
        },
      } as unknown as ChatService,
      blocked,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      300_000,
      groups,
      50,
      300_000,
      { pollConcurrency: 1 },
    );
    track(serial, blocked);
    await expect(serial.pollOnce()).rejects.toMatchObject({ status: 429 });
    expect(limited).toEqual(["g1"]);
  });
});

describe("stream and poll dedupe", () => {
  const stores: Store[] = [];
  const pollers: ChatPoller[] = [];

  afterEach(() => {
    for (const poller of pollers) poller.stop();
    pollers.length = 0;
    for (const store of stores) store.close();
    stores.length = 0;
    vi.restoreAllMocks();
  });

  it("handles a message once across the stream and the poll, and reconnects when the poll finds one the stream missed", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    store.setWatermark(watermarkKey(GROUP), "seed");
    const client = new MockXClient({ id: "bot-1", username: "miladybot", name: "Mod Bot" });
    client.addUser(ALICE);
    const engine = new ModerationEngine(store, client, runtime());
    const createdAt = new Date(NOW - 60_000).toISOString();
    await engine.processEvent(
      command({ id: "activity-help", sequenceId: "55", text: "!help", createdAt }),
    );
    expect(client.sent).toHaveLength(1);

    const help = command({ id: "evt-help", sequenceId: "55", text: "!help", createdAt });
    const rules = command({ id: "evt-rules", sequenceId: "56", text: "!rules", createdAt });
    const pull = vi.fn(async () => ({
      events: [help, rules],
      newestId: rules.id,
      watermarkId: rules.id,
    }));
    let misses = 0;
    const poller = new ChatPoller(
      { pullNew: pull } as unknown as ChatService,
      store,
      engine,
      300_000,
      [GROUP],
      50,
      300_000,
      {
        now: () => NOW,
        streamDelivery: {
          connectedAt: () => NOW - 10 * 60_000,
          missGraceMs: 15_000,
          onMiss: () => {
            misses += 1;
          },
        },
      },
    );
    pollers.push(poller);

    await poller.pollOnce();
    expect(misses).toBe(1);
    expect(client.sent.filter((message) => message.text.includes("HELP_TEXT"))).toHaveLength(1);
    expect(client.sent.filter((message) => message.text.includes("RULES_TEXT"))).toHaveLength(1);

    await poller.pollOnce();
    expect(misses).toBe(1);
    expect(client.sent.filter((message) => message.text.includes("HELP_TEXT"))).toHaveLength(1);
    expect(client.sent.filter((message) => message.text.includes("RULES_TEXT"))).toHaveLength(1);
    expect(pull).toHaveBeenCalledTimes(2);
  });

  it("does not call the stream stale when the polled message is still in flight or predates the socket", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    store.setWatermark(watermarkKey(GROUP), "seed");
    const client = new MockXClient({ id: "bot-1", username: "miladybot" });
    client.addUser(ALICE);
    const engine = new ModerationEngine(store, client, runtime());
    let misses = 0;
    const fresh = command({
      id: "evt-fresh",
      sequenceId: "70",
      text: "!rules",
      createdAt: new Date(NOW - 5_000).toISOString(),
    });
    const older = command({
      id: "evt-old",
      sequenceId: "71",
      text: "!help",
      createdAt: new Date(NOW - 20 * 60_000).toISOString(),
    });
    const pages = [
      { events: [fresh], newestId: fresh.id, watermarkId: fresh.id },
      { events: [older], newestId: older.id, watermarkId: older.id },
    ];
    let page = 0;
    const poller = new ChatPoller(
      {
        pullNew: async () => pages[page++] ?? pages[1],
      } as unknown as ChatService,
      store,
      engine,
      300_000,
      [GROUP],
      50,
      300_000,
      {
        now: () => NOW,
        streamDelivery: {
          connectedAt: () => NOW - 10 * 60_000,
          missGraceMs: 15_000,
          onMiss: () => {
            misses += 1;
          },
        },
      },
    );
    pollers.push(poller);

    await poller.pollOnce();
    await poller.pollOnce();
    expect(misses).toBe(0);
    expect(client.sent.filter((message) => message.text.includes("RULES_TEXT"))).toHaveLength(1);
    expect(client.sent.filter((message) => message.text.includes("HELP_TEXT"))).toHaveLength(1);
  });

  it("does not advance the Chat watermark past an event whose handler throws", async () => {
    const store = new Store(":memory:");
    store.authorizeChat(GROUP);
    store.setWatermark(watermarkKey(GROUP), "old");
    const first = command({ id: "evt-1", text: "one", sequenceId: "11" });
    const second = command({ id: "evt-2", text: "two", sequenceId: "12" });
    const seen: string[] = [];
    let fail = true;
    const poller = new ChatPoller(
      {
        pullNew: async () => ({
          events: [first, second],
          newestId: "evt-2",
          watermarkId: "evt-2",
        }),
      } as unknown as ChatService,
      store,
      {
        processEvent: async (event: DmEvent) => {
          seen.push(event.id);
          if (fail && event.id === "evt-1") throw new Error("handler failed");
        },
      } as unknown as ModerationEngine,
      300_000,
      [GROUP],
      50,
    );
    pollers.push(poller);
    stores.push(store);

    await poller.pollOnce();
    expect(seen).toEqual(["evt-1"]);
    expect(store.getWatermark(watermarkKey(GROUP))).toBe("old");

    fail = false;
    await poller.pollOnce();
    expect(seen).toEqual(["evt-1", "evt-1", "evt-2"]);
    expect(store.getWatermark(watermarkKey(GROUP))).toBe("evt-2");
  });

  it("polls an unauthorized group again only after a minute", async () => {
    let now = NOW;
    let pulls = 0;
    const store = new Store(":memory:");
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          return emptyPull();
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      300_000,
      [GROUP],
      50,
      300_000,
      { now: () => now },
    );
    pollers.push(poller);
    stores.push(store);

    await poller.pollOnce();
    expect(pulls).toBe(1);
    now += 59_999;
    await poller.pollOnce();
    expect(pulls).toBe(1);
    now += 1;
    await poller.pollOnce();
    expect(pulls).toBe(2);
  });
});
