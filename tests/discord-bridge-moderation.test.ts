import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { loadDefaults } from "../src/config.js";
import { attachChatObserver, discordRelayModerationFromStore } from "../src/discord-bridge/start.js";
import {
  DISCORD_RELAY_FLOOD_USER_ID,
  discordTextHitsFilter,
  evaluateDiscordRelaySend,
  shouldSkipDeletedXRelay,
  xEventDeletedByModeration,
} from "../src/discord-bridge/moderation.js";
import { relayDiscordPayloadToX } from "../src/discord-bridge/to-x.js";
import { Store } from "../src/store.js";
import type { EngineActions } from "../src/bot/engine.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const chatId = "g2029561975647150382";
const alice = { id: "u-alice", username: "alice", name: "Alice" };
const matt = { id: "u-matt", username: "matt", name: "Matt" };

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  leave: { enabled: false, text: "@{username} has left" },
  rules: "Be nice.",
  help: "Type !help",
  flood: { max_messages: 2, window_ms: 60_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [{ type: "keyword", pattern: "free followers", case_insensitive: true, warn: true }],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: true, attempt_on_flood: true, attempt_on_mute: true },
  llm: {
    enabled: false,
    allow: "everyone",
    wake_prefixes: ["!ask"],
    context_mode: "none",
    none_recent_messages: 0,
    recent_messages: 5,
    full_max_messages: 20,
    full_max_chars: 1000,
    truncate: "oldest",
    rate_limit_per_user: 8,
    rate_limit_window_ms: 60_000,
    max_reply_chars: 500,
    max_pages: 1,
    system_prompt: "test",
  },
};

function runtime(overrides: Partial<DefaultsConfig> = {}): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "miladybot669",
    ownerId: matt.id,
    globalAdminIds: [],
    defaults: { ...defaults, ...overrides },
  };
}

function xEvent(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text">): DmEvent {
  return {
    eventType: "MessageCreate",
    conversationId: chatId,
    senderId: alice.id,
    sender: alice,
    participantIds: [],
    participants: [],
    mentions: [],
    createdAt: new Date().toISOString(),
    media: "image",
    mediaFiles: [{ index: 0, kind: "image", filename: "secret.png", mediaHashKey: "hash-1" }],
    ...partial,
  };
}

describe("discord bridge moderation flags", () => {
  it("detects a default filter phrase in Discord text", () => {
    expect(
      discordTextHitsFilter("come get free followers now", [
        { type: "keyword", pattern: "free followers", case_insensitive: true, warn: true },
      ]),
    ).toBe(true);
    expect(
      discordTextHitsFilter("hello", [
        { type: "keyword", pattern: "free followers", case_insensitive: true, warn: true },
      ]),
    ).toBe(false);
  });

  it("relays deleted X messages by default and can skip them when flipped", () => {
    const event = { id: "evt-1", sequenceId: "99", aliasIds: ["alias"] };
    const actions = { deletes: ["evt-1"] };
    expect(shouldSkipDeletedXRelay(event, actions, true)).toBe(false);
    expect(shouldSkipDeletedXRelay(event, actions, false)).toBe(true);
    expect(shouldSkipDeletedXRelay(event, { deletes: [] }, false)).toBe(false);
  });
});

describe("discord bridge moderation", () => {
  const stores: Store[] = [];
  const dirs: string[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function setup(config: BotRuntimeConfig = runtime()): {
    engine: ModerationEngine;
    client: MockXClient;
    store: Store;
  } {
    const dir = mkdtempSync(path.join(tmpdir(), "discord-bridge-"));
    dirs.push(dir);
    const store = new Store(path.join(dir, "bot.sqlite"));
    stores.push(store);
    store.authorizeChat(chatId);
    const client = new MockXClient({ id: "bot-1", username: "miladybot669", name: "Bot" });
    client.addUser(alice);
    client.addUser(matt);
    client.allowDeleteOthers = true;
    const engine = new ModerationEngine(store, client, config);
    return { engine, client, store };
  }

  it("does not relay an X message after a successful filter delete when RelayDeletedXMessages is off", async () => {
    const { engine } = setup();
    const relayed: string[] = [];
    attachChatObserver(engine, (event, actions) => {
      if (!shouldSkipDeletedXRelay(event, actions, false)) relayed.push(event.id);
    });
    const event = xEvent({ id: "filtered-1", text: "want free followers?" });
    const actions = await engine.processEvent(event);
    expect(actions.deletes).toContain("filtered-1");
    expect(relayed).toEqual([]);
  });

  it("still relays when the filter delete fails", async () => {
    const { engine, client } = setup();
    client.allowDeleteOthers = false;
    client.failDeleteIds.add("filtered-fail");
    const relayed: string[] = [];
    attachChatObserver(engine, (event, actions) => {
      if (!shouldSkipDeletedXRelay(event, actions, false)) relayed.push(event.id);
    });
    const actions = await engine.processEvent(xEvent({ id: "filtered-fail", text: "free followers" }));
    expect(actions.deletes).toEqual([]);
    expect(relayed).toEqual(["filtered-fail"]);
  });

  it("does not relay after a successful mute delete when RelayDeletedXMessages is off", async () => {
    const { engine, store } = setup();
    store.mute(chatId, alice.id, Date.now() + 60_000, "manual");
    const relayed: string[] = [];
    attachChatObserver(engine, (event, actions) => {
      if (!shouldSkipDeletedXRelay(event, actions, false)) relayed.push(event.id);
    });
    const actions = await engine.processEvent(
      xEvent({ id: "muted-1", text: "hello", sequenceId: "11" }),
    );
    expect(actions.deletes).toContain("muted-1");
    expect(relayed).toEqual([]);
  });

  it("does not deliver a default filter phrase from Discord when ModerateDiscordRelays is on", async () => {
    const shipped = loadDefaults(path.resolve("config/default.yaml"));
    const { engine, client, store } = setup(runtime({ filters: shipped.filters, delete: shipped.delete }));
    const moderation = discordRelayModerationFromStore(store, engine);
    await relayDiscordPayloadToX(
      {
        id: "d1",
        conversationId: chatId,
        displayName: "Pat",
        username: "pat",
        content: "Get FREE Followers today",
        attachments: [],
      },
      { x: client, moderation },
    );
    expect(client.sent).toEqual([]);
    expect(client.sent.some((row) => /filtered a message/i.test(row.text))).toBe(false);
  });

  it("drops a filtered Discord caption and does not upload the file", async () => {
    const { engine, client, store } = setup();
    const moderation = discordRelayModerationFromStore(store, engine);
    await relayDiscordPayloadToX(
      {
        id: "d2",
        conversationId: chatId,
        displayName: "Pat",
        username: "pat",
        content: "",
        attachments: [
          {
            url: "https://cdn.example.invalid/a.png",
            name: "free followers.png",
            contentType: "image/png",
            size: 12,
          },
        ],
      },
      {
        x: client,
        moderation,
        fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      },
    );
    expect(client.images).toEqual([]);
    expect(client.sent.filter((row) => /free followers/i.test(row.text))).toEqual([]);
    expect(client.sent).toEqual([]);
  });

  it("counts Discord relay flood against the destination chat, not the bot user", async () => {
    const { engine, client, store } = setup();
    const moderation = discordRelayModerationFromStore(store, engine);
    const send = (id: string, text: string) =>
      relayDiscordPayloadToX(
        {
          id,
          conversationId: chatId,
          displayName: "Pat",
          username: "pat",
          content: text,
          attachments: [],
        },
        { x: client, moderation, nowMs: 1_000 },
      );
    await send("f1", "one");
    await send("f2", "two");
    await send("f3", "three");
    expect(client.sent.map((row) => row.text)).toEqual(["[Discord] Pat: one", "[Discord] Pat: two"]);
    const botFlood = store.recordFloodEvent(chatId, "bot-1", "probe-bot", 1_000, 60_000);
    const relayFlood = store.recordFloodEvent(
      chatId,
      DISCORD_RELAY_FLOOD_USER_ID,
      "probe-relay",
      1_000,
      60_000,
    );
    expect(botFlood).toBe(1);
    expect(relayFlood).toBeGreaterThan(2);
  });

  it("does not let Discord relay stand in for a muted X member", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(xEvent({ id: "hello-1", text: "hello there", media: undefined, mediaFiles: [] }));
    store.mute(chatId, alice.id, Date.now() + 60_000, "manual");
    const moderation = discordRelayModerationFromStore(store, engine);
    await relayDiscordPayloadToX(
      {
        id: "d-mute",
        conversationId: chatId,
        displayName: "alice",
        username: "alice",
        content: "still talking",
        attachments: [],
      },
      { x: client, moderation },
    );
    expect(client.sent.filter((row) => row.text.includes("still talking"))).toEqual([]);
  });

  it("does not treat a Discord snowflake as an X mute id", () => {
    const { engine, store } = setup();
    const discordSnowflake = ["10000", "00000", "00001"].join("");
    store.mute(chatId, discordSnowflake, Date.now() + 60_000, "manual");
    const moderation = discordRelayModerationFromStore(store, engine);
    const decision = evaluateDiscordRelaySend({
      conversationId: chatId,
      texts: ["hello"],
      authorNames: ["pat"],
      floodEventId: "discord:snow:gate",
      nowMs: Date.now(),
      moderation,
      countFlood: false,
    });
    expect(decision.drop).toBe(false);
    expect(store.isMuted(chatId, ["10000", "00000", "00001"].join(""))).toBe(true);
  });

  it("keeps resolveXMedia off the path when moderation deleted the event", () => {
    const actions: Pick<EngineActions, "deletes"> = { deletes: ["evt-9"] };
    expect(xEventDeletedByModeration({ id: "evt-9" }, actions)).toBe(true);
    expect(xEventDeletedByModeration({ id: "evt-9" }, { deletes: [] })).toBe(false);
  });
});
