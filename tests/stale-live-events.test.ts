import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMAND_CLEANUP_MS, ModerationEngine } from "../src/bot/engine.js";
import { loadDefaults } from "../src/config.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const bob: XUser = { id: "u-bob", username: "bob", name: "Bob" };
const owner: XUser = { id: "u-owner", username: "owner", name: "Owner" };
const chatId = "g2029561975647150382";
const NOW = Date.parse("2027-01-01T12:00:00.000Z");

function defaults(overrides: Partial<DefaultsConfig["poll"]> = {}): DefaultsConfig {
  return {
    welcome: { enabled: true, text: "Welcome @{username}!" },
    leave: { enabled: true, text: "@{username} has left" },
    rules: "Be nice.",
    help: "Type !rules",
    flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
    warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
    filters: [],
    poll: {
      interval_ms: 1000,
      max_results: 50,
      live_event_max_age_ms: 30 * 60 * 1000,
      live_event_start_skew_ms: 2 * 60 * 1000,
      max_destructive_deletes: 20,
      destructive_delete_window_ms: 60_000,
      ...overrides,
    },
    delete: { attempt_on_filter: true, attempt_on_flood: true, attempt_on_mute: true },
  };
}

function runtime(poll?: Partial<DefaultsConfig["poll"]>): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "modbot",
    ownerId: owner.id,
    globalAdminIds: [],
    defaults: defaults(poll),
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text">): DmEvent {
  const senderId = partial.senderId ?? alice.id;
  const sender = partial.sender ?? [alice, bob, owner].find((user) => user.id === senderId);
  return {
    eventType: "MessageCreate",
    conversationId: chatId,
    participantIds: [],
    participants: [],
    mentions: [],
    senderId,
    sender,
    createdAt: new Date(NOW).toISOString(),
    ...partial,
  };
}

describe("stale live events and delete cap", () => {
  const stores: Store[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(poll?: Partial<DefaultsConfig["poll"]>, chatHistory = true) {
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(chatId);
    const client = new MockXClient({ id: "bot-1", username: "modbot" });
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, runtime(poll), undefined, {
      startedAtMs: NOW,
      commandCleanupMs: 1_000,
      chatHistory: { enabled: chatHistory },
    });
    return { engine, client, store };
  }

  it("loads the live-event max age from default.yaml", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.poll.live_event_max_age_ms).toBe(1_800_000);
    expect(loaded.poll.live_event_start_skew_ms).toBe(120_000);
    expect(loaded.poll.max_destructive_deletes).toBe(20);
    expect(loaded.poll.max_destructive_deletes_process).toBe(60);
  });

  it("records stale joins, leaves, commands, and muted messages without posting or deleting", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { engine, client, store } = setup();
    store.mute(chatId, bob.id, NOW + 60_000, "manual");
    const staleAt = new Date(NOW - 2 * 60 * 60 * 1000).toISOString();

    const join = await engine.processEvent(
      {
        id: "join-stale",
        eventType: "ParticipantsJoin",
        conversationId: chatId,
        senderId: owner.id,
        participantIds: [alice.id],
        participants: [alice],
        mentions: [],
        createdAt: staleAt,
      },
      NOW,
    );
    const leave = await engine.processEvent(
      {
        id: "leave-stale",
        eventType: "ParticipantsLeave",
        conversationId: chatId,
        senderId: owner.id,
        participantIds: [alice.id],
        participants: [alice],
        mentions: [],
        createdAt: staleAt,
      },
      NOW,
    );
    const command = await engine.processEvent(
      message({
        id: "cmd-stale",
        senderId: alice.id,
        text: "!help",
        sequenceId: "11",
        createdAt: staleAt,
      }),
      NOW,
    );
    const muted = await engine.processEvent(
      message({
        id: "mute-stale",
        senderId: bob.id,
        text: "still muted",
        sequenceId: "12",
        createdAt: staleAt,
      }),
      NOW,
    );

    expect(join.stale).toBe(true);
    expect(leave.stale).toBe(true);
    expect(command.stale).toBe(true);
    expect(muted.stale).toBe(true);
    expect(client.sent).toEqual([]);
    expect(client.deleted).toEqual([]);
    expect(command.replies).toEqual([]);
    expect(muted.deletes).toEqual([]);

    const membership = store.db
      .prepare("SELECT COUNT(*) AS n FROM chat_history_membership WHERE conversation_id = ?")
      .get(chatId) as { n: number };
    expect(membership.n).toBeGreaterThan(0);
    const history = store.db
      .prepare("SELECT text FROM chat_history_messages WHERE message_id = ?")
      .get("cmd-stale") as { text: string } | undefined;
    expect(history?.text).toBe("!help");

    await vi.advanceTimersByTimeAsync(COMMAND_CLEANUP_MS);
    expect(client.deleted).toEqual([]);
  });

  it("still handles a fresh command inside the max-age window", async () => {
    const { engine, client } = setup();
    const actions = await engine.processEvent(
      message({
        id: "fresh",
        text: "!help",
        createdAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
      }),
      NOW,
    );
    expect(actions.stale).toBeUndefined();
    expect(client.sent.at(-1)?.text).toContain("Type !rules");
  });

  it("still indexes a stale message author when chat history is off", async () => {
    const { engine, store } = setup(undefined, false);
    await engine.processEvent(
      message({
        id: "old-msg",
        senderId: alice.id,
        text: "hello",
        sequenceId: "77",
        createdAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
      }),
      NOW,
    );
    expect(store.lookupMessageAuthor(chatId, "old-msg")).toBe(alice.id);
    expect(store.lookupMessageAuthor(chatId, "77")).toBe(alice.id);
  });

  it("does not spend the delete budget on a command with no sequence id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { engine, client } = setup({ max_destructive_deletes: 1 });
    await engine.processEvent(message({ id: "no-seq", text: "!help" }), NOW);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.deleted).toEqual([]);
    await engine.processEvent(
      message({ id: "with-seq", text: "!rules", sequenceId: "88" }),
      NOW,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.deleted).toEqual(["with-seq"]);
  });

  it("caps mute and command-cleanup deletes in one burst", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { engine, client, store } = setup({ max_destructive_deletes: 2 });
    store.mute(chatId, bob.id, NOW + 60_000, "manual");
    for (const id of ["m1", "m2", "m3", "m4"]) {
      await engine.processEvent(
        message({
          id,
          senderId: bob.id,
          text: "muted",
          sequenceId: id,
          createdAt: new Date(NOW).toISOString(),
        }),
        NOW,
      );
    }
    expect(client.deleted).toEqual(["m1", "m2"]);
  });

  it("does not let one chat fill another chat's delete budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const otherChat = "g2029561975647150999";
    const { engine, client, store } = setup({
      max_destructive_deletes: 1,
      max_destructive_deletes_process: 10,
    });
    store.authorizeChat(otherChat);
    store.mute(chatId, bob.id, NOW + 60_000, "manual");
    store.mute(otherChat, bob.id, NOW + 60_000, "manual");
    await engine.processEvent(
      message({
        id: "chat-a-1",
        senderId: bob.id,
        text: "muted",
        sequenceId: "a1",
        createdAt: new Date(NOW).toISOString(),
      }),
      NOW,
    );
    await engine.processEvent(
      message({
        id: "chat-a-2",
        senderId: bob.id,
        text: "muted again",
        sequenceId: "a2",
        createdAt: new Date(NOW).toISOString(),
      }),
      NOW,
    );
    await engine.processEvent(
      message({
        id: "chat-b-1",
        conversationId: otherChat,
        senderId: bob.id,
        text: "muted elsewhere",
        sequenceId: "b1",
        createdAt: new Date(NOW).toISOString(),
      }),
      NOW,
    );
    expect(client.deleted).toEqual(["chat-a-1", "chat-b-1"]);
  });

  it("still applies the process-wide delete ceiling across chats", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const otherChat = "g2029561975647150999";
    const { engine, client, store } = setup({
      max_destructive_deletes: 5,
      max_destructive_deletes_process: 2,
    });
    store.authorizeChat(otherChat);
    store.mute(chatId, bob.id, NOW + 60_000, "manual");
    store.mute(otherChat, bob.id, NOW + 60_000, "manual");
    await engine.processEvent(
      message({
        id: "ceil-a",
        senderId: bob.id,
        text: "muted",
        sequenceId: "c1",
        createdAt: new Date(NOW).toISOString(),
      }),
      NOW,
    );
    await engine.processEvent(
      message({
        id: "ceil-b",
        conversationId: otherChat,
        senderId: bob.id,
        text: "muted",
        sequenceId: "c2",
        createdAt: new Date(NOW).toISOString(),
      }),
      NOW,
    );
    await engine.processEvent(
      message({
        id: "ceil-c",
        senderId: bob.id,
        text: "muted",
        sequenceId: "c3",
        createdAt: new Date(NOW).toISOString(),
      }),
      NOW,
    );
    expect(client.deleted).toEqual(["ceil-a", "ceil-b"]);
  });
});
