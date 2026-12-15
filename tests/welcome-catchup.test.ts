import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { resolveChatPollIntervalMs } from "../src/chat/activity.js";
import { ChatPoller } from "../src/chat/poller.js";
import { watermarkKey } from "../src/chat/ids.js";
import {
  ACTIVITY_CATCHUP_POLL_INTERVAL_MS,
  DEFAULT_ACTIVITY_CONFIG,
  loadDefaults,
  normalizeActivityConfig,
} from "../src/config.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DmEvent } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";
import type { ChatService } from "../src/chat/service.js";

const GROUP = "g100";
const ALICE = { id: "alice-1", username: "alice", name: "Alice" };

function joinEvent(): DmEvent {
  return {
    id: "join-1",
    eventType: "ParticipantsJoin",
    conversationId: GROUP,
    senderId: "owner-1",
    participantIds: [ALICE.id],
    participants: [ALICE],
    mentions: [],
  };
}

describe("welcome catch-up interval", () => {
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

  it("defaults the Activity catch-up to one minute and lets CHAT_POLL_INTERVAL_MS override it", () => {
    expect(ACTIVITY_CATCHUP_POLL_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_ACTIVITY_CONFIG.poll_interval_ms).toBe(60_000);
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.activity?.poll_interval_ms).toBe(60_000);
    expect(normalizeActivityConfig(undefined).poll_interval_ms).toBe(60_000);
    expect(normalizeActivityConfig({ ...DEFAULT_ACTIVITY_CONFIG, poll_interval_ms: 0 }).poll_interval_ms).toBe(
      60_000,
    );

    expect(
      resolveChatPollIntervalMs({
        activityOn: true,
        activityPollIntervalMs: loaded.activity?.poll_interval_ms ?? 0,
        classicIntervalMs: loaded.poll.interval_ms,
      }),
    ).toBe(60_000);
    expect(
      resolveChatPollIntervalMs({
        activityOn: true,
        overrideMs: 300_000,
        activityPollIntervalMs: 60_000,
        classicIntervalMs: 12_000,
      }),
    ).toBe(300_000);
    expect(
      resolveChatPollIntervalMs({
        activityOn: false,
        activityPollIntervalMs: 60_000,
        classicIntervalMs: 12_000,
      }),
    ).toBe(12_000);

    const readme = fs.readFileSync("README.md", "utf8");
    expect(readme).toMatch(/activity\.poll_interval_ms`, 60000/);
    expect(readme).not.toMatch(/activity\.poll_interval_ms`, 300000/);
    expect(readme).toMatch(/CHAT_POLL_INTERVAL_MS=300000/);
  });

  it("welcomes a missed join on the one-minute catch-up and does not wait five minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const loaded = loadDefaults("config/default.yaml");
    const interval = loaded.activity?.poll_interval_ms ?? 0;
    expect(interval).toBe(60_000);

    let now = 1_000_000;
    let pulls = 0;
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    store.setWatermark(watermarkKey(GROUP), "already-seeded");
    const client = new MockXClient();
    client.addUser(ALICE);
    const runtime: BotRuntimeConfig = {
      botUserId: "bot-1",
      botUsername: "miladybot",
      ownerId: "owner-1",
      globalAdminIds: [],
      defaults: loaded,
    };
    const engine = new ModerationEngine(store, client, runtime);
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          if (pulls === 1) return { events: [joinEvent()], newestId: "join-1", watermarkId: "join-1" };
          return { events: [], newestId: "join-1", watermarkId: "join-1" };
        },
      } as unknown as ChatService,
      store,
      engine,
      interval,
      [GROUP],
      loaded.poll.max_results,
      interval,
      { now: () => now },
    );
    pollers.push(poller);

    await poller.tick();
    expect(pulls).toBe(1);
    expect(client.sent.some((row) => row.text.includes("Welcome @alice"))).toBe(true);

    now += 59_999;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(pulls).toBe(1);

    now += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(pulls).toBe(2);
    expect(now - 1_000_000).toBe(60_000);
  });
});
