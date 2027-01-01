import { afterEach, describe, expect, it } from "vitest";
import { createChatHistory } from "../src/bot/chat-history.js";
import { ModerationEngine } from "../src/bot/engine.js";
import { DEFAULT_LLM_CONFIG } from "../src/config.js";
import { MockLlmClient } from "../src/llm/mock.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const bob: XUser = { id: "u-bob", username: "bob", name: "Bob" };
const owner: XUser = { id: "u-owner", username: "owner", name: "Owner" };
const groupId = "1578398451921985538";
const chatGroupId = "g2029561975647150382";

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !rules",
  flood: { max_messages: 8, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 2, auto_mute_ms: 60_000, notify_admins: true },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: true, attempt_on_flood: true, attempt_on_mute: true },
  llm: {
    ...DEFAULT_LLM_CONFIG,
    enabled: true,
    allow: "everyone",
    context_mode: "recent",
    recent_messages: 4,
    none_recent_messages: 1,
    rate_limit_per_user: 8,
    rate_limit_window_ms: 60_000,
  },
};

function runtime(extra?: Partial<DefaultsConfig["llm"]>): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "modbot",
    ownerId: owner.id,
    globalAdminIds: [],
    defaults: { ...defaults, llm: { ...defaults.llm!, ...extra } },
  };
}

function message(
  partial: Partial<DmEvent> & Pick<DmEvent, "id" | "senderId" | "text">,
  conversationId = groupId,
): DmEvent {
  const sender =
    partial.sender ?? [alice, bob, owner].find((user) => user.id === partial.senderId);
  return {
    eventType: "MessageCreate",
    conversationId,
    participantIds: [],
    participants: [],
    mentions: [],
    sender,
    createdAt: partial.createdAt ?? "2026-01-01T00:00:00Z",
    ...partial,
  };
}

describe("reply to bot wake", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(llm: MockLlmClient, extra?: Partial<DefaultsConfig["llm"]>) {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, runtime(extra), llm);
    return { engine, client, store, llm };
  }

  it("treats a reply to the bot as an @mention ask", async () => {
    const llm = new MockLlmClient("standup is at 10");
    const { engine, client } = setup(llm);
    const result = await engine.processEvent(
      message({
        id: "r1",
        senderId: alice.id,
        text: "when is standup?",
        replyToSenderId: "bot-1",
      }),
    );
    expect(result.llm).toBe(true);
    expect(client.sent.at(-1)?.text).toBe("@alice standup is at 10");
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.[1]?.content ?? "").toContain("when is standup?");
  });

  it("does not treat a reply to someone else as an ask", async () => {
    const llm = new MockLlmClient("should not run");
    const { engine, client } = setup(llm);
    const result = await engine.processEvent(
      message({
        id: "r2",
        senderId: alice.id,
        text: "when is standup?",
        replyToSenderId: bob.id,
      }),
    );
    expect(result.llm).toBe(false);
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(0);
  });

  it("answers once when the reply also @mentions the bot", async () => {
    const llm = new MockLlmClient("one answer");
    const { engine, client } = setup(llm);
    await engine.processEvent(
      message({
        id: "r3",
        senderId: alice.id,
        text: "@modbot when is standup?",
        replyToSenderId: "bot-1",
        mentions: [{ username: "modbot", id: "bot-1" }],
      }),
    );
    expect(llm.calls).toHaveLength(1);
    expect(client.sent.map((row) => row.text)).toEqual(["@alice one answer"]);
  });

  it("runs only the command when the reply starts with !", async () => {
    const llm = new MockLlmClient("should not run");
    const { engine, client } = setup(llm);
    await engine.processEvent(
      message({
        id: "r4",
        senderId: alice.id,
        text: "!help",
        replyToSenderId: "bot-1",
      }),
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]?.text).toBe("@alice Type !rules");
  });

  it("does nothing when the LLM is disabled", async () => {
    const llm = new MockLlmClient("should not run");
    const { engine, client } = setup(llm, { enabled: false });
    const result = await engine.processEvent(
      message({
        id: "r5",
        senderId: alice.id,
        text: "when is standup?",
        replyToSenderId: "bot-1",
      }),
    );
    expect(result.llm).toBe(false);
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(0);
  });

  it("does nothing when llm_reply_wake is off for the chat", async () => {
    const llm = new MockLlmClient("should not run");
    const { engine, client, store } = setup(llm);
    store.patchSettings(groupId, { llm_reply_wake: false });
    await engine.processEvent(
      message({
        id: "r6",
        senderId: alice.id,
        text: "when is standup?",
        replyToSenderId: "bot-1",
      }),
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(0);
  });

  it("looks up a stored bot author after restart when replyToSenderId is missing", async () => {
    const llm = new MockLlmClient("from history");
    const { engine, client, store } = setup(llm);
    await engine.processEvent(message({ id: "ask-1", senderId: alice.id, text: "!ask ping" }));
    expect(client.sent.at(-1)?.text).toBe("@alice from history");
    const botMessageId = "sent-1";
    expect(store.lookupMessageAuthor(groupId, botMessageId)).toBe("bot-1");

    const restarted = new ModerationEngine(store, client, runtime(), llm);
    const result = await restarted.processEvent(
      message({
        id: "r7",
        senderId: bob.id,
        sender: bob,
        text: "and after lunch?",
        replyTo: { eventId: botMessageId },
      }),
    );
    expect(result.llm).toBe(true);
    expect(client.sent.at(-1)?.text).toBe("@bob from history");
    expect(llm.calls).toHaveLength(2);
  });

  it("looks up the bot author from chat history when message_authors has no row", async () => {
    const llm = new MockLlmClient("history author");
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(chatGroupId);
    const history = createChatHistory(store.db);
    history.observe(
      message(
        {
          id: "bot-msg",
          senderId: "bot-1",
          sender: { id: "bot-1", username: "modbot", name: "Mod" },
          text: "standup is at 10",
          sequenceId: "seq-bot",
        },
        chatGroupId,
      ),
      "@modbot",
    );
    const client = new MockXClient();
    client.addUser(alice);
    const engine = new ModerationEngine(store, client, runtime(), llm);
    const result = await engine.processEvent(
      message(
        {
          id: "r8",
          senderId: alice.id,
          text: "what about friday?",
          replyTo: { sequenceId: "seq-bot" },
        },
        chatGroupId,
      ),
    );
    expect(result.llm).toBe(true);
    expect(client.sent.at(-1)?.text).toBe("@alice history author");
    expect(llm.calls).toHaveLength(1);
  });

  it("ignores a reply from the bot itself", async () => {
    const llm = new MockLlmClient("should not run");
    const { engine, client } = setup(llm);
    await engine.processEvent(
      message({
        id: "r9",
        senderId: "bot-1",
        sender: { id: "bot-1", username: "modbot", name: "Mod" },
        text: "when is standup?",
        replyToSenderId: "bot-1",
      }),
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(0);
  });
});
