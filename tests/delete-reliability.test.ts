import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { chatEventToDm } from "../src/chat/normalize.js";
import { ChatPoller } from "../src/chat/poller.js";
import { watermarkKey } from "../src/chat/ids.js";
import type { ChatService } from "../src/chat/service.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const GROUP = "g2029561975647150382";
const owner = { id: "owner-1", username: "owner", name: "Owner" };
const bob = { id: "bob-1", username: "bob", name: "Bob" };

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "HELP",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: true },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "miladybot",
    ownerId: owner.id,
    globalAdminIds: [],
    defaults,
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text">): DmEvent {
  return {
    eventType: "MessageCreate",
    conversationId: GROUP,
    senderId: bob.id,
    participantIds: [],
    participants: [],
    mentions: [],
    ...partial,
  };
}

describe("delete reliability", () => {
  const stores: Store[] = [];
  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup() {
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    const client = new MockXClient({ id: "bot-1", username: "miladybot" });
    client.addUser(owner);
    client.addUser(bob);
    const engine = new ModerationEngine(store, client, runtime());
    return { store, client, engine };
  }

  it("uses a numeric event id as the delete sequence when sequence_id is absent", () => {
    const snowflake = "1987654321098765432";
    const event = chatEventToDm(
      GROUP,
      { id: snowflake, sender_id: bob.id },
      {
        type: "message",
        sequenceId: "client-uuid",
        content: { contentType: "text", text: "hello" },
      },
    );
    expect(event?.sequenceId).toBe(snowflake);
    expect(event?.rawSequenceId).toBe(snowflake);
    expect(event?.aliasIds).toContain("client-uuid");
  });

  it("keeps a media message when contentType is not text", () => {
    const event = chatEventToDm(
      GROUP,
      { id: "evt-pic", sender_id: bob.id, sequence_id: "77" },
      {
        type: "message",
        content: {
          contentType: "media",
          attachments: [{ attachmentType: "media", mediaHashKey: "abc" }],
        },
      },
    );
    expect(event?.eventType).toBe("MessageCreate");
    expect(event?.media).toBe("image");
    expect(event?.sequenceId).toBe("77");
  });

  it("pages past a page of non-messages to fill N live deletes", async () => {
    const { engine, client } = setup();
    let calls = 0;
    client.listConversationDmEvents = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          events: [
            message({ id: "purge-pages", text: "!purge 3", senderId: owner.id, sequenceId: "seq-cmd" }),
            ...Array.from({ length: 5 }, (_, index) => ({
              id: `join-${index}`,
              eventType: "ParticipantsJoin" as const,
              conversationId: GROUP,
              participantIds: [bob.id],
              participants: [],
              mentions: [],
            })),
          ],
          nextToken: "more",
        };
      }
      return {
        events: [1, 2, 3].map((n) =>
          message({
            id: `live-${n}`,
            text: `m${n}`,
            sequenceId: `seq-${n}`,
            createdAt: new Date(Date.UTC(2024, 0, 1, 0, 0, n)).toISOString(),
          }),
        ),
      };
    };
    await engine.processEvent(
      message({
        id: "purge-pages",
        text: "!purge 3",
        senderId: owner.id,
        sequenceId: "seq-cmd",
      }),
    );
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(client.deleted).toEqual(expect.arrayContaining(["live-1", "live-2", "live-3", "purge-pages"]));
  });

  it("does not resubmit ids a previous purge already deleted", async () => {
    const { engine, client, store } = setup();
    const stamp = (seconds: number) => new Date(Date.UTC(2024, 2, 1, 0, 0, seconds)).toISOString();
    await engine.processEvent(
      message({ id: "old-1", text: "one", sequenceId: "seq-1", createdAt: stamp(1) }),
    );
    await engine.processEvent(
      message({ id: "old-2", text: "two", sequenceId: "seq-2", createdAt: stamp(2) }),
    );
    await engine.processEvent(
      message({
        id: "purge-a",
        text: "!purge 10",
        senderId: owner.id,
        sequenceId: "seq-a",
        createdAt: stamp(3),
      }),
    );
    expect(client.deleted).toEqual(expect.arrayContaining(["old-1", "old-2"]));
    client.deleted.length = 0;
    await engine.processEvent(
      message({ id: "new-1", text: "three", sequenceId: "seq-3", createdAt: stamp(4) }),
    );
    await engine.processEvent(
      message({ id: "new-2", text: "four", sequenceId: "seq-4", createdAt: stamp(5) }),
    );
    await engine.processEvent(
      message({
        id: "purge-b",
        text: "!purge 2",
        senderId: owner.id,
        sequenceId: "seq-b",
        createdAt: stamp(6),
      }),
    );
    expect(client.deleted).not.toContain("old-1");
    expect(client.deleted).not.toContain("old-2");
    expect(client.deleted).toEqual(expect.arrayContaining(["new-1", "new-2"]));
    const stamped = store.db
      .prepare(
        "SELECT message_id FROM chat_history_messages WHERE conversation_id = ? AND deleted_in_x_at IS NOT NULL",
      )
      .all(GROUP) as { message_id: string }[];
    expect(stamped.map((row) => row.message_id)).toEqual(
      expect.arrayContaining(["old-1", "old-2"]),
    );
  });

  it("deletes a muted poll placeholder once and writes the audit", async () => {
    const { engine, client, store } = setup();
    store.mute(GROUP, bob.id, Date.now() + 60_000, "manual");
    store.setWatermark(watermarkKey(GROUP), "older");
    const placeholder = message({
      id: "evt-muted",
      text: "",
      sequenceId: "seq-muted",
      rawSequenceId: "seq-muted",
      createdAt: new Date().toISOString(),
    });
    const chat = {
      pullNew: async () => ({
        events: [placeholder],
        newestId: placeholder.id,
        watermarkId: placeholder.id,
      }),
      isConversationInaccessible: () => false,
      listInboxGroupIds: async () => ({ ids: [], supported: false, nextToken: undefined }),
    };
    const poller = new ChatPoller(
      chat as unknown as ChatService,
      store,
      engine,
      1000,
      [GROUP],
      10,
    );
    await poller.pollOnce();
    expect(client.deleted).toContain("evt-muted");
    const audit = store.db
      .prepare("SELECT ok, action FROM moderation_audit WHERE action = 'delete-on-mute'")
      .get() as { ok: number; action: string };
    expect(audit.ok).toBe(1);
    const row = store.db
      .prepare(
        "SELECT text, deleted_by FROM chat_history_messages WHERE message_id = ?",
      )
      .get("evt-muted") as { text: string; deleted_by: string };
    expect(row.text).toBe("");
    expect(row.deleted_by).toBe("mute");

    client.deleted.length = 0;
    await poller.pollOnce();
    expect(client.deleted).not.toContain("evt-muted");
  });
});
