import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MUTE_MINUTES,
  leaveAnnouncementText,
  ModerationEngine,
  PURGE_HISTORY_RETRY_CAP_MS,
} from "../src/bot/engine.js";
import type { EngineDeps } from "../src/bot/engine.js";
import { loadDefaults } from "../src/config.js";
import { collectNewEvents } from "../src/poller.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const bob: XUser = { id: "u-bob", username: "bob", name: "Bob" };
const owner: XUser = { id: "u-owner", username: "owner", name: "Owner" };
const groupId = "1578398451921985538";

const defaults: DefaultsConfig = {
  welcome: { enabled: true, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !rules",
  flood: { max_messages: 3, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: true },
  warns: { limit: 2, auto_mute_ms: 60_000, notify_admins: true },
  filters: [{ type: "keyword", pattern: "spamlink", case_insensitive: true, warn: true }],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: true, attempt_on_flood: true, attempt_on_mute: true },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    ownerId: owner.id,
    globalAdminIds: [],
    defaults,
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "senderId" | "text">): DmEvent {
  const sender =
    partial.sender ??
    [alice, bob, owner].find((user) => user.id === partial.senderId);
  return {
    eventType: "MessageCreate",
    conversationId: groupId,
    participantIds: [],
    participants: [],
    mentions: [],
    sender,
    ...partial,
  };
}

describe("ModerationEngine", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(
    flood?: Partial<DefaultsConfig["flood"]>,
    deps?: EngineDeps,
  ): { engine: ModerationEngine; client: MockXClient; store: Store } {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const config = runtime();
    if (flood) config.defaults = { ...defaults, flood: { ...defaults.flood, ...flood } };
    const engine = new ModerationEngine(store, client, config, undefined, deps);
    return { engine, client, store };
  }

  function floodEventCount(store: Store): number {
    const row = store.db.prepare("SELECT COUNT(*) AS count FROM flood_events").get() as {
      count: number;
    };
    return row.count;
  }

  it("tags the requester and replies to their command", async () => {
    const { engine, client } = setup();
    const actions = await engine.processEvent(
      message({
        id: "help-reply",
        senderId: alice.id,
        text: "!help",
        sequenceId: "55",
        encodedEvent: "blob-help",
      }),
    );
    expect(actions.replies).toEqual(["@alice Type !rules"]);
    expect(client.sent).toEqual([
      {
        conversationId: groupId,
        text: "@alice Type !rules",
        replyToSequenceId: "55",
        replyToEvent: "blob-help",
      },
    ]);
    expect(JSON.stringify(client.sent)).not.toContain("18+");
  });

  it("sends a welcome on ParticipantsJoin", async () => {
    const { engine, client } = setup();
    await engine.processEvent({
      id: "join-1",
      eventType: "ParticipantsJoin",
      conversationId: groupId,
      senderId: owner.id,
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    });
    expect(client.sent[0]?.text).toBe("Welcome @alice!");
  });

  it("welcomes a joiner known only by id, and never prints that id", async () => {
    const { engine, client } = setup();
    const snowflake = "1712950172873809920";
    await engine.processEvent({
      id: "join-id",
      eventType: "ParticipantsJoin",
      conversationId: groupId,
      participantIds: [alice.id],
      participants: [{ id: alice.id }],
      mentions: [],
    });
    await engine.processEvent({
      id: "join-unknown",
      eventType: "ParticipantsJoin",
      conversationId: groupId,
      participantIds: [snowflake],
      participants: [{ id: snowflake }],
      mentions: [],
    });
    expect(client.sent.map((row) => row.text)).toEqual(["Welcome @alice!", "Welcome someone!"]);
    expect(client.sent.some((row) => row.text.includes(snowflake))).toBe(false);
  });

  it("announces a classic ParticipantsLeave with the @handle", async () => {
    const { engine, client } = setup();
    const actions = await engine.processEvent({
      id: "leave-1",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    });
    expect(actions.replies).toEqual(["@alice has left"]);
    expect(client.sent).toEqual([{ conversationId: groupId, text: "@alice has left" }]);
  });

  it("uses the same has-left line for a removal and looks up a handle from an id", async () => {
    const { engine, client } = setup();
    await engine.processEvent({
      id: "kick-1",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      senderId: owner.id,
      participantIds: [bob.id, bob.id],
      participants: [],
      mentions: [],
    });
    expect(client.sent.map((row) => row.text)).toEqual(["@bob has left"]);
  });

  it("does not announce the bot leaving, including when someone else leaves with it", async () => {
    const { engine, client } = setup();
    await engine.processEvent({
      id: "bot-left",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      senderId: "bot-1",
      participantIds: ["bot-1"],
      participants: [{ id: "bot-1", username: "modbot" }],
      mentions: [],
    });
    await engine.processEvent({
      id: "bot-and-alice",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      senderId: owner.id,
      participantIds: ["bot-1", alice.id],
      participants: [{ id: "bot-1" }, alice],
      mentions: [],
    });
    expect(client.sent.map((row) => row.text)).toEqual(["@alice has left"]);
  });

  it("stays quiet when leave announcements are turned off", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({ id: "set-leave", senderId: owner.id, text: "!set leave_enabled off" }),
    );
    await engine.processEvent({
      id: "leave-off",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    });
    expect(client.sent.map((row) => row.text)).toEqual(["@owner Updated leave_enabled."]);
  });

  it("uses a per-conversation leave_text", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({ id: "set-text", senderId: owner.id, text: "!set leave_text {name} has left" }),
    );
    await engine.processEvent({
      id: "leave-name",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    });
    expect(client.sent.at(-1)?.text).toBe("Alice has left");
  });

  it("announces a leave only once for the same event id", async () => {
    const { engine, client } = setup();
    const event: DmEvent = {
      id: "leave-dup",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    };
    await engine.processEvent(event);
    await engine.processEvent(event);
    expect(client.sent).toHaveLength(1);
  });

  it("announces once when Activity and the poll use different ids for one sequence", async () => {
    const { engine, client } = setup();
    const base = {
      eventType: "ParticipantsLeave" as const,
      conversationId: groupId,
      sequenceId: "77",
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    };
    await engine.processEvent({ ...base, id: "activity-uuid" });
    await engine.processEvent({ ...base, id: "poll-message-id" });
    expect(client.sent.map((row) => row.text)).toEqual(["@alice has left"]);
  });

  it("runs a command once when the same Chat sequence arrives under two ids", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({ id: "activity-uuid", senderId: alice.id, text: "!dice", sequenceId: "88" }),
    );
    const rolled = client.sent[0]?.text;
    await engine.processEvent(
      message({ id: "poll-message-id", senderId: alice.id, text: "!dice", sequenceId: "88" }),
    );
    expect(client.sent.map((row) => row.text)).toEqual([rolled]);
    expect(rolled).toMatch(/rolled/);

    await engine.processEvent(
      message({ id: "help-2", senderId: alice.id, text: "!help", sequenceId: "89" }),
    );
    expect(client.sent.map((row) => row.text)).toEqual([rolled, "@alice Type !rules"]);
  });

  it("posts the unresolved +/− error once when that reply is delivered twice", async () => {
    const { engine, client } = setup();
    const vote = {
      senderId: alice.id,
      text: "+",
      sequenceId: "91",
      replyTo: { sequenceId: "missing-target", verified: false },
    };
    await engine.processEvent(message({ id: "activity-plus", ...vote }));
    await engine.processEvent(message({ id: "poll-plus", ...vote }));
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]?.text).toContain("Couldn't tell who that reply is for");
  });

  it("does not rerun a command already handled under another id for the same sequence", async () => {
    const { engine, client, store } = setup();
    store.markProcessed("activity-uuid");
    store.rememberChatMessage("activity-uuid", groupId, "88");
    await engine.processEvent(
      message({ id: "poll-message-id", senderId: alice.id, text: "!dice", sequenceId: "88" }),
    );
    expect(client.sent).toHaveLength(0);
  });

  it("replies once when two raw ids share a ciphertext or decrypted message id", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({
        id: "activity-uuid",
        senderId: alice.id,
        text: "!rules",
        aliasIds: ["cipher:same-blob", "msg-rules"],
      }),
    );
    await engine.processEvent(
      message({
        id: "reconnect-uuid",
        senderId: alice.id,
        text: "!rules",
        aliasIds: ["cipher:same-blob"],
      }),
    );
    await engine.processEvent(
      message({ id: "msg-rules", senderId: alice.id, text: "!rules" }),
    );
    expect(client.sent.map((row) => row.text)).toEqual(["@alice Be nice."]);
  });

  it("says someone when a leaver cannot be resolved", async () => {
    const { engine, client } = setup();
    client.getUserById = async () => {
      throw new Error("rate limited");
    };
    await engine.processEvent({
      id: "leave-ghost",
      eventType: "ParticipantsLeave",
      conversationId: groupId,
      participantIds: ["u-ghost"],
      participants: [],
      mentions: [],
    });
    expect(client.sent[0]?.text).toBe("someone has left");
    expect(client.sent[0]?.text).not.toContain("u-ghost");
  });

  it("ignores a leave in a one-to-one conversation", async () => {
    const { engine, client } = setup();
    await engine.processEvent({
      id: "dm-leave",
      eventType: "ParticipantsLeave",
      conversationId: "111-222",
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    });
    expect(client.sent).toHaveLength(0);
  });

  it("replies to !rules and !help in the group", async () => {
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "m1", senderId: alice.id, text: "!rules" }));
    await engine.processEvent(message({ id: "m2", senderId: alice.id, text: "!help" }));
    expect(client.sent.map((row) => row.text)).toEqual(["@alice Be nice.", "@alice Type !rules"]);
  });

  it("rejects mod commands from non-admins", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(
      message({ id: "m3", senderId: alice.id, text: "!warn @bob" }),
    );
    expect(client.sent[0]?.text).toMatch(/limited to configured admins/);
    expect(store.getWarnCount(groupId, bob.id)).toBe(0);
  });

  it("shows the admin list to admins and denies everyone else", async () => {
    const adminHelp = "Admin commands.\n!warn @user — add a warning";
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, {
      ...runtime(),
      globalAdminIds: [bob.id],
      defaults: { ...defaults, admin_help: adminHelp },
    });

    await engine.processEvent(message({ id: "a1", senderId: alice.id, text: "!admin" }));
    expect(client.sent.at(-1)?.text).toBe(
      "@alice That command is limited to configured admins.",
    );

    await engine.processEvent(message({ id: "a2", senderId: owner.id, text: "/admin" }));
    expect(client.sent.at(-1)?.text).toBe(`@owner ${adminHelp}`);

    await engine.processEvent(message({ id: "a3", senderId: bob.id, text: "!ADMIN help" }));
    expect(client.sent.at(-1)?.text).toBe(`@bob ${adminHelp}`);

    store.addConversationAdmin(groupId, alice.id);
    await engine.processEvent(message({ id: "a4", senderId: alice.id, text: "!admin" }));
    expect(client.sent.at(-1)?.text).toBe(`@alice ${adminHelp}`);

    await engine.processEvent(
      message({
        id: "a5",
        senderId: owner.id,
        text: "!admin add @bob",
        mentions: [{ username: "bob", id: bob.id }],
      }),
    );
    expect(client.sent.at(-1)?.text).toMatch(/@bob can now run mod commands/);
  });

  it("tracks warns and auto-mutes at the limit", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(
      message({
        id: "w1",
        senderId: owner.id,
        text: "!warn @bob spam",
        mentions: [{ username: "bob", id: bob.id }],
      }),
    );
    await engine.processEvent(
      message({
        id: "w2",
        senderId: owner.id,
        text: "!warn @bob again",
        mentions: [{ username: "bob", id: bob.id }],
      }),
    );
    expect(store.getWarnCount(groupId, bob.id)).toBe(2);
    expect(store.isMuted(groupId, bob.id)).toBe(true);
    expect(client.sent.some((row) => /warn limit/i.test(row.text))).toBe(true);
    expect(client.direct.some((row) => row.participantId === owner.id)).toBe(true);
  });

  it("stores and retrieves admin notes", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({ id: "n1", senderId: owner.id, text: "!note topic meetup friday" }),
    );
    await engine.processEvent(message({ id: "n2", senderId: owner.id, text: "!get topic" }));
    expect(client.sent.map((row) => row.text)).toEqual([
      '@owner Saved note "topic".',
      "@owner topic: meetup friday",
    ]);
  });

  it("attempts delete on !del and reports X ownership limitation", async () => {
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "user-msg", senderId: bob.id, text: "hello" }));
    await engine.processEvent(message({ id: "del-1", senderId: owner.id, text: "!del" }));
    expect(client.sent.at(-1)?.text).toMatch(/Could not delete/);
    expect(client.deleted).toEqual([]);
  });

  it("rejects !purge from non-admins and allows the same admin gate", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, {
      ...runtime(),
      globalAdminIds: [bob.id],
    });

    await engine.processEvent(message({ id: "p-deny", senderId: alice.id, text: "!purge 25" }));
    expect(client.sent.at(-1)?.text).toMatch(/limited to configured admins/);
    expect(client.deleted).toEqual([]);
    expect(client.conversationListCalls).toHaveLength(0);

    await engine.processEvent(message({ id: "p-global", senderId: bob.id, text: "/purge 50" }));
    expect(client.conversationListCalls).toHaveLength(1);
    expect(client.deleted).toEqual(["sent-1"]);
    expect(client.sent.at(-1)?.text).toMatch(
      /Deleted 1 of 2 recent messages \(asked for 50\)/,
    );

    store.addConversationAdmin(groupId, alice.id);
    await engine.processEvent(message({ id: "p-local", senderId: alice.id, text: "!purge 100" }));
    expect(client.sent.at(-1)?.text).toMatch(/Deleted \d+ of \d+ recent messages \(asked for 100\)/);
    expect(client.sent.at(-1)?.text).not.toMatch(/limited to configured admins/);
    expect(client.deleted).toContain("sent-2");
  });

  it("purges newest messages and reports classic deletes the bot does not own", async () => {
    const { engine, client } = setup();
    const stamp = (seconds: number) =>
      new Date(Date.UTC(2024, 0, 1, 0, 0, seconds)).toISOString();
    client.events.push(
      message({
        id: "purge-cmd",
        senderId: owner.id,
        text: "!purge 10",
        createdAt: stamp(50),
      }),
      {
        id: "join-mid",
        eventType: "ParticipantsJoin",
        conversationId: groupId,
        createdAt: stamp(40),
        participantIds: [alice.id],
        participants: [alice],
        mentions: [],
      },
      message({
        id: "bot-new",
        senderId: "bot-1",
        text: "newest reply",
        createdAt: stamp(30),
      }),
      message({
        id: "user-new",
        senderId: bob.id,
        text: "member",
        createdAt: stamp(20),
      }),
      message({
        id: "bot-old",
        senderId: "bot-1",
        text: "older reply",
        createdAt: stamp(10),
      }),
      message({
        id: "user-old",
        senderId: alice.id,
        text: "older member",
        createdAt: stamp(0),
      }),
    );

    const actions = await engine.processEvent(
      message({ id: "purge-cmd", senderId: owner.id, text: "!purge 10" }),
    );
    expect(client.conversationListCalls[0]?.maxResults).toBe(100);
    expect(client.deleted).toEqual(["bot-new", "bot-old"]);
    expect(actions.deletes).toEqual(["bot-new", "bot-old"]);
    expect(client.sent.at(-1)?.text).toMatch(
      /Deleted 2 of 4 recent messages \(asked for 10\)\. X only lets the bot delete its own events \(DELETE \/2\/dm_events\/:id\)/,
    );
    expect(client.sent.at(-1)?.text).not.toMatch(/Capped at/);
  });

  it("deletes exactly the last N messages for a count that is not 25, 50, or 100", async () => {
    const { engine, client } = setup();
    const total = 20;
    const count = 17;
    client.events.push(
      message({
        id: "purge-cmd",
        senderId: owner.id,
        text: `!purge ${count}`,
        createdAt: new Date(Date.UTC(2024, 3, 1) + total * 1000).toISOString(),
      }),
    );
    for (let i = 0; i < total; i += 1) {
      client.events.push(
        message({
          id: `bot-n-${i}`,
          senderId: "bot-1",
          text: `m${i}`,
          createdAt: new Date(Date.UTC(2024, 3, 1) + i * 1000).toISOString(),
        }),
      );
    }

    await engine.processEvent(
      message({ id: "purge-cmd", senderId: owner.id, text: `!purge ${count}` }),
    );

    const expected = Array.from({ length: count }, (_, index) => `bot-n-${total - 1 - index}`);
    expect(client.deleted).toEqual(expected);
    expect(client.deleted).not.toContain("bot-n-2");
    expect(client.deleted).not.toContain("purge-cmd");
    expect(client.sent.at(-1)?.text).toMatch(/Deleted 17 of 17\./);
    expect(client.sent.at(-1)?.text).not.toMatch(/Capped at/);
  });

  it("walks backward from the newest message when history arrives oldest-first", async () => {
    const { engine, client } = setup();
    client.allowDeleteOthers = true;
    client.listConversationDmEvents = async () => ({
      events: ["1", "2", "3", "4", "5"].map((id) =>
        message({ id, senderId: bob.id, text: `m${id}` }),
      ),
    });

    await engine.processEvent(message({ id: "purge-order", senderId: owner.id, text: "!purge 2" }));

    expect(client.deleted).toEqual(["5", "4", "purge-order"]);
  });

  it("walks Chat sequence ids backward when timestamps are missing", async () => {
    const { engine, client, store } = setup();
    const chatId = "g2029561975647150382";
    store.authorizeChat(chatId);
    client.allowDeleteOthers = true;
    client.listConversationDmEvents = async () => ({
      events: [
        message({ id: "msg-a", senderId: bob.id, text: "a", conversationId: chatId, sequenceId: "1" }),
        message({ id: "msg-b", senderId: bob.id, text: "b", conversationId: chatId, sequenceId: "2" }),
        message({ id: "msg-c", senderId: alice.id, text: "c", conversationId: chatId, sequenceId: "10" }),
      ],
    });

    await engine.processEvent(
      message({
        id: "purge-seq",
        senderId: owner.id,
        text: "!purge 2",
        conversationId: chatId,
      }),
    );

    expect(client.deleted).toEqual(["msg-c", "msg-b"]);
  });

  it("keeps a newest-first page in that order instead of reversing it", async () => {
    const { engine, client } = setup();
    client.allowDeleteOthers = true;
    client.listConversationDmEvents = async () => ({
      events: ["5", "4", "3", "2", "1"].map((id) =>
        message({ id, senderId: bob.id, text: `m${id}` }),
      ),
    });

    await engine.processEvent(message({ id: "purge-keep", senderId: owner.id, text: "!purge 2" }));

    expect(client.deleted).toEqual(["5", "4", "purge-keep"]);
  });

  it("purges encrypted Chat and names a missing sequence separately from a permission failure", async () => {
    const { engine, client, store } = setup();
    const chatId = "g2029561975647150382";
    store.authorizeChat(chatId);
    const stamp = (seconds: number) =>
      new Date(Date.UTC(2024, 0, 1, 0, 1, seconds)).toISOString();
    client.failDeleteIds.add("member-kept");
    client.events.push(
      message({
        id: "history-command",
        senderId: owner.id,
        text: "!purge 4",
        conversationId: chatId,
        sequenceId: "seq-cmd",
        createdAt: stamp(40),
      }),
      message({
        id: "own-1",
        senderId: "bot-1",
        text: "bot",
        conversationId: chatId,
        sequenceId: "seq-1",
        createdAt: stamp(30),
      }),
      message({
        id: "member-kept",
        senderId: bob.id,
        text: "nope",
        conversationId: chatId,
        sequenceId: "seq-2",
        createdAt: stamp(20),
      }),
      message({
        id: "member-ok",
        senderId: alice.id,
        text: "yes",
        conversationId: chatId,
        sequenceId: "seq-3",
        createdAt: stamp(10),
      }),
      message({
        id: "no-seq",
        senderId: alice.id,
        text: "missing sequence",
        conversationId: chatId,
        createdAt: stamp(0),
      }),
    );

    await engine.processEvent(
      message({
        id: "live-cmd",
        senderId: owner.id,
        text: "!purge 4",
        conversationId: chatId,
        sequenceId: "seq-cmd",
      }),
    );
    expect(client.deleted).toEqual(["own-1", "member-ok", "live-cmd"]);
    expect(client.sent.at(-1)?.text).toMatch(/Deleted 2 of 4\./);
    expect(client.sent.at(-1)?.text).toMatch(
      /1 couldn't be deleted because the bot never saw their X id/,
    );
    expect(client.sent.at(-1)?.text).toMatch(/group admin/);
    expect(client.sent.at(-1)?.text).not.toMatch(/messages\/delete/);
    expect(client.sent.at(-1)?.text).not.toMatch(/own events/);
  });

  it("caps !purge at 100 and does not read another page once that many are selected", async () => {
    const { engine, client } = setup();
    const pageOne = [
      message({
        id: "purge-cap",
        senderId: owner.id,
        text: "!purge 500",
        createdAt: "2024-06-01T00:00:00.000Z",
      }),
    ];
    for (let i = 0; i < 100; i += 1) {
      pageOne.push(
        message({
          id: `bot-page-${i}`,
          senderId: "bot-1",
          text: `m${i}`,
          createdAt: new Date(Date.UTC(2024, 5, 2) + i * 1000).toISOString(),
        }),
      );
    }
    let calls = 0;
    client.listConversationDmEvents = async (params) => {
      calls += 1;
      expect(params.maxResults).toBe(100);
      expect(params.conversationId).toBe(groupId);
      if (calls === 1) return { events: pageOne, nextToken: "more" };
      throw new Error("purge read past the cap");
    };

    await engine.processEvent(
      message({ id: "purge-cap", senderId: owner.id, text: "!purge 500" }),
    );
    expect(calls).toBe(1);
    expect(client.deleted).toHaveLength(100);
    expect(client.deleted[0]).toBe("bot-page-99");
    expect(client.deleted).not.toContain("purge-cap");
    expect(client.sent.at(-1)?.text).toMatch(/Capped at 100\. Deleted 100 of 100\./);
  });

  it("deletes nothing when history cannot be loaded", async () => {
    const { engine, client } = setup();
    client.listConversationDmEvents = async () => {
      throw new Error("history down");
    };
    await engine.processEvent(message({ id: "purge-err", senderId: owner.id, text: "!purge 25" }));
    expect(client.deleted).toEqual([]);
    expect(client.sent.at(-1)?.text).toMatch(/nothing was deleted/);
  });

  it("fills purge memory from processEvent and skips history when that covers the count", async () => {
    const { engine, client } = setup();
    const stamp = (seconds: number) =>
      new Date(Date.UTC(2024, 0, 2, 0, 0, seconds)).toISOString();
    client.events.push(
      message({
        id: "bot-from-history",
        senderId: "bot-1",
        text: "only on the history page",
        createdAt: stamp(1),
      }),
    );
    await engine.processEvent(
      message({
        id: "bot-m1",
        senderId: "bot-1",
        text: "one",
        createdAt: stamp(2),
      }),
    );
    await engine.processEvent(
      message({
        id: "bot-m2",
        senderId: "bot-1",
        text: "two",
        createdAt: stamp(3),
      }),
    );
    await engine.processEvent(
      message({
        id: "bot-m3",
        senderId: "bot-1",
        text: "three",
        createdAt: stamp(4),
      }),
    );

    await engine.processEvent(
      message({ id: "purge-mem", senderId: owner.id, text: "!purge 2", createdAt: stamp(5) }),
    );

    expect(client.conversationListCalls).toHaveLength(0);
    expect(client.deleted).toEqual(["bot-m3", "bot-m2"]);
    expect(client.deleted).not.toContain("purge-mem");
    expect(client.deleted).not.toContain("bot-from-history");
    expect(client.sent.at(-1)?.text).toMatch(/Deleted 2 of 2\./);
  });

  it("purges remembered messages plus history when memory is short", async () => {
    const { engine, client } = setup();
    const stamp = (seconds: number) =>
      new Date(Date.UTC(2024, 0, 3, 0, 0, seconds)).toISOString();
    client.events.push(
      message({
        id: "bot-older",
        senderId: "bot-1",
        text: "from history",
        createdAt: stamp(1),
      }),
    );
    await engine.processEvent(
      message({
        id: "bot-live",
        senderId: "bot-1",
        text: "from activity",
        createdAt: stamp(2),
      }),
    );

    await engine.processEvent(
      message({ id: "purge-mix", senderId: owner.id, text: "!purge 2", createdAt: stamp(3) }),
    );

    expect(client.conversationListCalls).toHaveLength(1);
    expect(client.deleted).toEqual(["bot-live", "bot-older"]);
    expect(client.sent.at(-1)?.text).toMatch(/Deleted 2 of 2\./);
  });

  it("names the history retry wait when purge memory is empty", async () => {
    const sleeps: number[] = [];
    const { engine, client } = setup(undefined, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    let reads = 0;
    client.listConversationDmEvents = async () => {
      reads += 1;
      throw new Error("Rate limited; retry after 284411ms");
    };

    await engine.processEvent(message({ id: "purge-wait", senderId: owner.id, text: "!purge 25" }));

    expect(reads).toBe(2);
    expect(sleeps).toEqual([284411]);
    expect(client.deleted).toEqual([]);
    expect(client.sent.some((row) => /waiting ~5 minutes then retrying once/.test(row.text))).toBe(
      true,
    );
    expect(
      client.sent.filter((row) => /waiting ~5 minutes then retrying once/.test(row.text)),
    ).toHaveLength(1);
    expect(client.sent.at(-1)?.text).toMatch(
      /X is rate-limiting history reads; try again in about 5 minutes/,
    );
    expect(client.sent.at(-1)?.text).not.toMatch(/Could not load recent messages/);
    expect(client.sent.at(-1)?.text).not.toMatch(/nothing was deleted/);
    expect(client.sent.at(-1)?.text).not.toContain(groupId);
  });

  it("purges only remembered messages when history is rate-limited", async () => {
    const sleeps: number[] = [];
    const { engine, client, store } = setup(undefined, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const chatId = "g2029561975647150382";
    store.authorizeChat(chatId);
    const stamp = (seconds: number) =>
      new Date(Date.UTC(2024, 0, 4, 0, 0, seconds)).toISOString();
    let reads = 0;
    client.listConversationDmEvents = async () => {
      reads += 1;
      throw Object.assign(new Error("Rate limited; retry after 284411ms"), {
        status: 429,
        retryAfterMs: 284411,
      });
    };
    await engine.processEvent(
      message({
        id: "bot-keep",
        senderId: "bot-1",
        text: "super-secret-token",
        conversationId: chatId,
        sequenceId: "seq-keep",
        createdAt: stamp(1),
      }),
    );
    await engine.processEvent(
      message({
        id: "act-dup",
        senderId: bob.id,
        text: "same message",
        conversationId: chatId,
        sequenceId: "seq-dup",
        createdAt: stamp(2),
      }),
    );
    await engine.processEvent(
      message({
        id: "poll-dup",
        senderId: bob.id,
        text: "same message",
        conversationId: chatId,
        sequenceId: "seq-dup",
        createdAt: stamp(2),
      }),
    );

    await engine.processEvent(
      message({
        id: "purge-partial",
        senderId: owner.id,
        text: "!purge 10",
        conversationId: chatId,
        sequenceId: "seq-cmd",
        createdAt: stamp(3),
      }),
    );

    expect(reads).toBe(2);
    expect(sleeps).toEqual([284411]);
    expect(client.deleted).toEqual(["poll-dup", "bot-keep", "purge-partial"]);
    expect(client.deleted).not.toContain("act-dup");
    expect(client.sent.some((row) => /waiting ~5 minutes then retrying once/.test(row.text))).toBe(
      true,
    );
    expect(client.sent.at(-1)?.text).toMatch(
      /Deleted 2 of 10 from recent memory because history was rate-limited/,
    );
    expect(client.sent.at(-1)?.text).not.toContain("super-secret-token");
    expect(client.sent.at(-1)?.text).not.toContain(chatId);
  });

  it("retries history once after a 429 and then purges the page", async () => {
    const sleeps: number[] = [];
    const { engine, client } = setup(undefined, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    let reads = 0;
    client.listConversationDmEvents = async () => {
      reads += 1;
      if (reads === 1) throw new Error("Rate limited; retry after 60000ms");
      return {
        events: [
          message({
            id: "bot-after-wait",
            senderId: "bot-1",
            text: "from the second read",
            createdAt: "2024-08-01T00:00:00.000Z",
          }),
        ],
      };
    };

    await engine.processEvent(message({ id: "purge-retry", senderId: owner.id, text: "!purge 4" }));

    expect(reads).toBe(2);
    expect(sleeps).toEqual([60_000]);
    expect(client.deleted).toEqual(["bot-after-wait", "sent-1"]);
    expect(client.sent.some((row) => /waiting ~1 minute then retrying once/.test(row.text))).toBe(
      true,
    );
    expect(client.sent.at(-1)?.text).toMatch(/Deleted 1 of 1 recent messages \(asked for 4\)/);
    expect(client.sent.at(-1)?.text).not.toMatch(/from recent memory/);
  });

  it("does not wait a second time when the history retry is also rate-limited", async () => {
    const sleeps: number[] = [];
    const { engine, client } = setup(undefined, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const waits = [30_000, PURGE_HISTORY_RETRY_CAP_MS];
    let reads = 0;
    client.listConversationDmEvents = async () => {
      const wait = waits[reads] ?? PURGE_HISTORY_RETRY_CAP_MS;
      reads += 1;
      throw new Error(`Rate limited; retry after ${wait}ms`);
    };

    await engine.processEvent(message({ id: "purge-once", senderId: owner.id, text: "!purge 3" }));

    expect(reads).toBe(2);
    expect(sleeps).toEqual([30_000]);
    expect(client.deleted).toEqual([]);
    expect(client.sent.filter((row) => /retrying once/.test(row.text))).toHaveLength(1);
    expect(client.sent.at(-1)?.text).toMatch(/try again in about 15 minutes/);
  });

  it("skips the history retry when the wait is longer than the cap", async () => {
    const sleeps: number[] = [];
    const { engine, client } = setup(undefined, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    let reads = 0;
    client.listConversationDmEvents = async () => {
      reads += 1;
      throw new Error(`Rate limited; retry after ${PURGE_HISTORY_RETRY_CAP_MS + 60_000}ms`);
    };

    await engine.processEvent(message({ id: "purge-long", senderId: owner.id, text: "!purge 2" }));

    expect(reads).toBe(1);
    expect(sleeps).toEqual([]);
    expect(client.sent.some((row) => /retrying once/.test(row.text))).toBe(false);
    expect(client.sent.at(-1)?.text).toMatch(/try again in about 16 minutes/);
    expect(client.deleted).toEqual([]);
  });

  it("includes the bot's own replies and activity messages in the purge window", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({
        id: "bot-seen",
        senderId: "bot-1",
        text: "do-not-echo-this-token",
        createdAt: "2024-09-01T00:00:00.000Z",
      }),
    );
    await engine.processEvent(message({ id: "help-for-purge", senderId: alice.id, text: "!help" }));
    await engine.processEvent(message({ id: "purge-own", senderId: owner.id, text: "!purge 3" }));

    expect(client.conversationListCalls).toHaveLength(1);
    expect(client.deleted).toEqual(["sent-1", "bot-seen"]);
    expect(client.deleted).not.toContain("purge-own");
    expect(client.deleted).not.toContain("help-for-purge");
    expect(client.sent.some((row) => row.text.includes("do-not-echo-this-token"))).toBe(false);
  });

  it("reloads recent message ids after a restart and does not persist plaintext", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-recent-"));
    const file = path.join(dir, "chat-recent-messages.json");
    try {
      const first = setup(undefined, { recentMessagesPath: file, recentMessagesWriteDelayMs: 0 });
      await first.engine.processEvent(
        message({
          id: "bot-saved",
          senderId: "bot-1",
          text: "plaintext-must-not-land-on-disk",
          sequenceId: "seq-saved",
          createdAt: "2024-10-01T00:00:00.000Z",
          encodedEvent: "ciphertext-blob",
        }),
      );
      const raw = fs.readFileSync(file, "utf8");
      expect(raw).toContain("bot-saved");
      expect(raw).toContain("seq-saved");
      expect(raw).not.toContain("plaintext-must-not-land-on-disk");
      expect(raw).not.toContain("ciphertext-blob");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);

      const sleeps: number[] = [];
      const client = new MockXClient();
      client.addUser(alice);
      client.addUser(bob);
      client.addUser(owner);
      let reads = 0;
      client.listConversationDmEvents = async () => {
        reads += 1;
        throw new Error("Rate limited; retry after 1000ms");
      };
      const engine = new ModerationEngine(first.store, client, runtime(), undefined, {
        recentMessagesPath: file,
        recentMessagesWriteDelayMs: 0,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await engine.processEvent(message({ id: "purge-reloaded", senderId: owner.id, text: "!purge 4" }));
      expect(reads).toBe(2);
      expect(sleeps).toEqual([1000]);
      expect(client.deleted).toEqual(["bot-saved", "sent-1"]);
      expect(JSON.stringify(client.sent)).not.toContain("plaintext-must-not-land-on-disk");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tells an admin how to use !purge", async () => {
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "purge-usage", senderId: owner.id, text: "!purge" }));
    await engine.processEvent(message({ id: "purge-bad", senderId: owner.id, text: "!purge nope" }));
    expect(client.sent[0]?.text).toMatch(/Usage: !purge <n>/);
    expect(client.sent[1]?.text).toMatch(/hard cap 100/);
    expect(client.sent[1]?.text).toMatch(/how many of the last messages to delete/);
    expect(client.deleted).toEqual([]);
    expect(client.conversationListCalls).toHaveLength(0);
  });

  it("deletes a muted member's new command immediately and keeps the history row", async () => {
    const { engine, client, store } = setup();
    const chatId = "g2029561975647150382";
    store.authorizeChat(chatId);
    await engine.processEvent(
      message({
        id: "before",
        senderId: bob.id,
        text: "already here",
        conversationId: chatId,
        sequenceId: "10",
      }),
    );
    await engine.processEvent(
      message({
        id: "mute-cmd",
        senderId: owner.id,
        text: "!mute @bob 10",
        conversationId: chatId,
        sequenceId: "11",
      }),
    );
    expect(client.deleted).not.toContain("before");
    const sentAfterMute = client.sent.length;
    const muted = await engine.processEvent(
      message({
        id: "bob-help",
        senderId: bob.id,
        text: "!help",
        conversationId: chatId,
        sequenceId: "12",
      }),
    );
    expect(muted.muted).toBe(true);
    expect(muted.deletes).toContain("bob-help");
    expect(client.deleted).toContain("bob-help");
    expect(client.sent).toHaveLength(sentAfterMute);
    const history = store.db
      .prepare(
        "SELECT text, deleted_by, deleted_in_x_at FROM chat_history_messages WHERE message_id = ?",
      )
      .get("bob-help") as { text: string; deleted_by: string | null; deleted_in_x_at: string | null };
    expect(history.text).toBe("!help");
    expect(history.deleted_by).toBe("mute");
    expect(history.deleted_in_x_at).toBeTruthy();
    expect(store.lookupChatMessage("bob-help")?.sequenceId).toBe("12");

    const loose = await engine.processEvent(
      message({
        id: "bob-hit",
        senderId: bob.id,
        text: "hit",
        conversationId: chatId,
        sequenceId: "16",
      }),
    );
    expect(loose.muted).toBe(true);
    expect(client.deleted).toContain("bob-hit");

    store.mute(chatId, owner.id, Date.now() + 60_000, "manual");
    await engine.processEvent(
      message({
        id: "owner-help",
        senderId: owner.id,
        text: "!help",
        conversationId: chatId,
        sequenceId: "13",
      }),
    );
    expect(client.deleted).not.toContain("owner-help");
    expect(client.sent.at(-1)?.text).toContain("Type !rules");

    await engine.processEvent(
      message({
        id: "audit-deny",
        senderId: alice.id,
        text: "!audit",
        conversationId: chatId,
        sequenceId: "14",
      }),
    );
    expect(client.sent.at(-1)?.text).toMatch(/limited to configured admins/);

    await engine.processEvent(
      message({
        id: "audit",
        senderId: owner.id,
        text: "!audit 20",
        conversationId: chatId,
        sequenceId: "15",
      }),
    );
    const audit = client.sent.at(-1)?.text ?? "";
    expect(audit).toMatch(/mute ok by u-owner target u-bob/);
    expect(audit).toMatch(/delete-on-mute ok by bot-1 target u-bob/);
    expect(audit).toContain("bob-help");
    expect(audit).toContain("sequence 12");
  });

  it("mutes for 6 hours by default and still honors an explicit duration", async () => {
    const { engine, client, store } = setup();
    const chatId = "g2029561975647150382";
    store.authorizeChat(chatId);
    const now = Date.now();
    await engine.processEvent(
      message({
        id: "mute-default",
        senderId: owner.id,
        text: "!mute @bob",
        conversationId: chatId,
        sequenceId: "20",
      }),
    );
    expect(client.sent.at(-1)?.text).toMatch(/soft-muted for 6 hours/);
    expect(client.sent.at(-1)?.text).toMatch(/New messages and commands are deleted as they arrive/);
    const muted = store.db
      .prepare("SELECT until_ms FROM mutes WHERE conversation_id = ? AND user_id = ?")
      .get(chatId, bob.id) as { until_ms: number };
    expect(muted.until_ms).toBeGreaterThanOrEqual(now + DEFAULT_MUTE_MINUTES * 60_000 - 2_000);
    expect(muted.until_ms).toBeLessThanOrEqual(Date.now() + DEFAULT_MUTE_MINUTES * 60_000 + 2_000);

    await engine.processEvent(
      message({
        id: "mute-explicit",
        senderId: owner.id,
        text: "!mute @alice 15",
        conversationId: chatId,
        sequenceId: "21",
      }),
    );
    expect(client.sent.at(-1)?.text).toMatch(/soft-muted for 15 min/);
    const explicit = store.db
      .prepare("SELECT until_ms FROM mutes WHERE conversation_id = ? AND user_id = ?")
      .get(chatId, alice.id) as { until_ms: number };
    expect(explicit.until_ms - Date.now()).toBeLessThan(16 * 60_000);
    expect(explicit.until_ms - Date.now()).toBeGreaterThan(14 * 60_000);

    const loaded = loadDefaults("config/default.yaml");
    const readme = fs.readFileSync("README.md", "utf8");
    expect(loaded.help).toMatch(/6 hours/);
    expect(loaded.help).toMatch(/new messages are deleted right away/);
    expect(loaded.admin_help).toMatch(/6 hours/);
    expect(loaded.admin_help).toMatch(/cannot be decrypted/);
    expect(readme).toMatch(/6 hours when minutes are omitted/);
    expect(readme).toMatch(/fails to decrypt/);
  });

  it("deletes a muted member from an envelope placeholder and keeps the history row", async () => {
    const { engine, client, store } = setup();
    const chatId = "g2029561975647150382";
    store.authorizeChat(chatId);
    store.mute(chatId, bob.id, Date.now() + 60_000, "manual");
    const muted = await engine.processEvent(
      message({
        id: "bob-sealed",
        senderId: bob.id,
        text: "",
        conversationId: chatId,
        sequenceId: "44",
        rawSequenceId: "44",
      }),
    );
    expect(muted.muted).toBe(true);
    expect(muted.deletes).toContain("bob-sealed");
    expect(client.deleteHints.at(-1)).toMatchObject({ eventId: "bob-sealed", sequenceId: "44" });
    const history = store.db
      .prepare(
        "SELECT text, deleted_by, deleted_in_x_at FROM chat_history_messages WHERE message_id = ?",
      )
      .get("bob-sealed") as { text: string; deleted_by: string | null; deleted_in_x_at: string | null };
    expect(history.text).toBe("");
    expect(history.deleted_by).toBe("mute");
    expect(history.deleted_in_x_at).toBeTruthy();
    const audit = store.db
      .prepare(
        "SELECT ok, target_id FROM moderation_audit WHERE action = 'delete-on-mute' AND target_id = ?",
      )
      .get(bob.id) as { ok: number; target_id: string };
    expect(audit.ok).toBe(1);
    expect(audit.target_id).toBe(bob.id);

    const open = await engine.processEvent(
      message({
        id: "alice-sealed",
        senderId: alice.id,
        text: "",
        conversationId: chatId,
        sequenceId: "45",
        rawSequenceId: "45",
      }),
    );
    expect(open.muted).toBe(false);
    expect(open.deletes).not.toContain("alice-sealed");
    expect(client.deleted).not.toContain("alice-sealed");

    store.mute(chatId, owner.id, Date.now() + 60_000, "manual");
    await engine.processEvent(
      message({
        id: "owner-sealed",
        senderId: owner.id,
        text: "",
        conversationId: chatId,
        sequenceId: "46",
        rawSequenceId: "46",
      }),
    );
    expect(client.deleted).not.toContain("owner-sealed");
  });

  it("keeps !purge off public help", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.help).not.toMatch(/!purge/);
    expect(loaded.admin_help).toMatch(/!purge <n>/);
    expect(loaded.admin_help).toMatch(/hard cap 100/);
    expect(loaded.admin_help).toMatch(/the last n live messages/);
    expect(loaded.admin_help).toMatch(/not oldest-first/);
    expect(loaded.admin_help).toMatch(/not a fixed size/);
    expect(loaded.admin_help).toMatch(/is not counted/);
    expect(loaded.admin_help).toMatch(/this account's events only/);
  });

  it("detects flood, attempts delete, and soft-mutes", async () => {
    const { engine, client, store } = setup();
    const now = 1_000_000;
    await engine.processEvent(message({ id: "f1", senderId: bob.id, text: "a" }), now);
    await engine.processEvent(message({ id: "f2", senderId: bob.id, text: "b" }), now + 1);
    await engine.processEvent(message({ id: "f3", senderId: bob.id, text: "c" }), now + 2);
    const result = await engine.processEvent(
      message({ id: "f4", senderId: bob.id, text: "d" }),
      now + 3,
    );
    expect(result.muted).toBe(true);
    expect(store.isMuted(groupId, bob.id, now + 4)).toBe(true);
    expect(client.sent.some((row) => /flooding/i.test(row.text))).toBe(true);
    expect(floodEventCount(store)).toBe(4);
  });

  it("does not mute when flood max_messages is 0", async () => {
    const { engine, client, store } = setup({ max_messages: 0 });
    const now = 1_000_000;
    for (let i = 0; i < 6; i++) {
      const result = await engine.processEvent(
        message({ id: `off-${i}`, senderId: bob.id, text: `m${i}` }),
        now + i,
      );
      expect(result.muted).toBe(false);
    }
    expect(store.isMuted(groupId, bob.id, now + 10)).toBe(false);
    expect(store.getWarnCount(groupId, bob.id)).toBe(0);
    expect(client.sent.some((row) => /flooding/i.test(row.text))).toBe(false);
    expect(floodEventCount(store)).toBe(0);
  });

  it("does not mute when flood window_ms is 0 or max_messages is negative", async () => {
    const now = 1_000_000;
    for (const flood of [{ window_ms: 0 }, { max_messages: -1 }] as const) {
      const { engine, client, store } = setup(flood);
      for (let i = 0; i < 6; i++) {
        const result = await engine.processEvent(
          message({ id: `skip-${flood.window_ms ?? "max"}-${i}`, senderId: bob.id, text: `m${i}` }),
          now + i,
        );
        expect(result.muted).toBe(false);
      }
      expect(store.isMuted(groupId, bob.id, now + 10)).toBe(false);
      expect(store.getWarnCount(groupId, bob.id)).toBe(0);
      expect(client.sent.some((row) => /flooding/i.test(row.text))).toBe(false);
      expect(floodEventCount(store)).toBe(0);
    }
  });

  it.each([
    { key: "flood_max_messages", value: "0" },
    { key: "flood_max_messages", value: "-1" },
    { key: "flood_window_ms", value: "0" },
  ])("!set $key $value disables flood for that conversation", async ({ key, value }) => {
    const { engine, client, store } = setup();
    const now = 2_000_000;
    await engine.processEvent(
      message({ id: `set-${key}-${value}`, senderId: owner.id, text: `!set ${key} ${value}` }),
      now,
    );
    for (let i = 0; i < 6; i++) {
      const result = await engine.processEvent(
        message({ id: `set-off-${key}-${value}-${i}`, senderId: bob.id, text: `m${i}` }),
        now + 1 + i,
      );
      expect(result.muted).toBe(false);
    }
    expect(store.isMuted(groupId, bob.id, now + 20)).toBe(false);
    expect(store.getWarnCount(groupId, bob.id)).toBe(0);
    expect(client.sent.some((row) => /flooding/i.test(row.text))).toBe(false);
    expect(floodEventCount(store)).toBe(0);
  });

  it("rejects a non-numeric warn limit and a warn limit below 1", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(
      message({ id: "set-bad", senderId: owner.id, text: "!set warn_limit nope" }),
    );
    expect(client.sent.at(-1)?.text).toMatch(/Invalid value/);
    expect(store.getSettings(groupId)?.warn_limit).toBeUndefined();
    await engine.processEvent(
      message({ id: "set-zero", senderId: owner.id, text: "!set warn_limit 0" }),
    );
    expect(store.getSettings(groupId)?.warn_limit).toBeUndefined();
  });

  it("retries a command after the reply send throws", async () => {
    const { engine, client, store } = setup();
    const send = client.sendMessage.bind(client);
    let fail = true;
    client.sendMessage = async (conversationId, text, caption) => {
      if (fail) {
        fail = false;
        throw new Error("send failed");
      }
      return send(conversationId, text, caption);
    };
    await expect(
      engine.processEvent(message({ id: "help-retry", senderId: alice.id, text: "!help" })),
    ).rejects.toThrow(/send failed/);
    expect(store.hasProcessed("help-retry")).toBe(false);
    await engine.processEvent(message({ id: "help-retry", senderId: alice.id, text: "!help" }));
    expect(client.sent.at(-1)?.text).toContain("Type !rules");
  });

  it("does not add a second warning when the warn reply is retried", async () => {
    const { engine, client, store } = setup();
    const send = client.sendMessage.bind(client);
    let fail = true;
    client.sendMessage = async (conversationId, text, caption) => {
      if (fail) {
        fail = false;
        throw new Error("send failed");
      }
      return send(conversationId, text, caption);
    };
    await expect(
      engine.processEvent(
        message({ id: "warn-retry", senderId: owner.id, text: "!warn @alice spam" }),
      ),
    ).rejects.toThrow(/send failed/);
    expect(store.getWarnCount(groupId, alice.id)).toBe(1);
    await engine.processEvent(
      message({ id: "warn-retry", senderId: owner.id, text: "!warn @alice spam" }),
    );
    expect(store.getWarnCount(groupId, alice.id)).toBe(1);
  });

  it("says that 0 disables flood in !settings", async () => {
    const enabled = setup();
    await enabled.engine.processEvent(
      message({ id: "settings-on", senderId: owner.id, text: "!settings" }),
    );
    expect(enabled.client.sent.at(-1)?.text).toMatch(/flood: 3 msgs \/ 10000ms, mute 60000ms \(0 disables flood\)/);

    const disabled = setup({ max_messages: 0 });
    await disabled.engine.processEvent(
      message({ id: "settings-off", senderId: owner.id, text: "!settings" }),
    );
    expect(disabled.client.sent.at(-1)?.text).toMatch(
      /flood: off \(max_messages 0, window_ms 10000; 0 disables flood\)/,
    );
  });

  it("still filters and warns when flood is disabled", async () => {
    const { engine, store } = setup({ max_messages: 0 });
    await engine.processEvent(
      message({ id: "spam-off", senderId: bob.id, text: "buy spamlink now" }),
    );
    expect(store.getWarnCount(groupId, bob.id)).toBe(1);
    expect(store.isMuted(groupId, bob.id)).toBe(false);
  });

  it("filters keyword messages and warns", async () => {
    const { engine, store } = setup();
    await engine.processEvent(
      message({ id: "spam-1", senderId: bob.id, text: "buy spamlink now" }),
    );
    expect(store.getWarnCount(groupId, bob.id)).toBe(1);
  });

  it("ignores one-to-one conversations", async () => {
    const { engine, client } = setup();
    await engine.processEvent({
      id: "dm-1",
      eventType: "ParticipantsJoin",
      conversationId: "111-222",
      participantIds: [alice.id],
      participants: [alice],
      mentions: [],
    });
    expect(client.sent).toHaveLength(0);
  });

  it("skips the bot's own messages", async () => {
    const { engine, client } = setup();
    await engine.processEvent(
      message({ id: "bot-msg", senderId: "bot-1", text: "!rules" }),
    );
    expect(client.sent).toHaveLength(0);
  });
});

describe("leave announcement text", () => {
  it("uses the @handle, the display name, or someone", () => {
    expect(leaveAnnouncementText(alice)).toBe("@alice has left");
    expect(leaveAnnouncementText({ id: "9", name: "Nine" }, "{name} has left")).toBe(
      "Nine has left",
    );
    expect(leaveAnnouncementText({ id: "9", name: "Nine" })).toBe("Nine has left");
    expect(leaveAnnouncementText({ id: "1712950172873809920" })).toBe("someone has left");
    expect(leaveAnnouncementText({ id: "1712950172873809920" })).not.toContain("1712950172873809920");
  });

  it("loads leave announcements on by default", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.leave?.enabled).toBe(true);
    expect(loaded.leave?.text).toBe("@{username} has left");
  });

  it("loads flood off by default and documents that 0 disables it", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.flood.max_messages).toBe(0);
    expect(loaded.flood.window_ms).toBe(8000);
    expect(loaded.flood.mute_ms).toBe(300_000);
    expect(loaded.help).not.toMatch(/flood_max_messages 0/);
    expect(loaded.admin_help).toMatch(/flood_max_messages 0 \(or negative\) disables flood/);
    expect(loaded.admin_help).toMatch(/flood_window_ms 0 does too/);
  });
});

describe("collectNewEvents", () => {
  it("returns oldest-first events newer than the watermark", () => {
    const events: DmEvent[] = ["3", "2", "1"].map((id) => ({
      id,
      eventType: "MessageCreate",
      conversationId: groupId,
      participantIds: [],
      participants: [],
      mentions: [],
    }));
    expect(collectNewEvents(events, "1").map((event) => event.id)).toEqual(["2", "3"]);
    expect(collectNewEvents(events, "3")).toEqual([]);
    expect(collectNewEvents(events, "9")).toEqual([]);
    expect(collectNewEvents(events, "0").map((event) => event.id)).toEqual(["1", "2", "3"]);
    expect(collectNewEvents(events, "missing")).toEqual([]);
  });
});
