import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMAND_CLEANUP_MS, ModerationEngine } from "../src/bot/engine.js";
import { loadDefaults } from "../src/config.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const bob: XUser = { id: "u-bob", username: "bob", name: "Bob" };
const owner: XUser = { id: "u-owner", username: "owner", name: "Owner" };
const groupId = "1578398451921985538";
const chatId = "g1578398451921985538";

const defaults: DefaultsConfig = {
  welcome: { enabled: true, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !rules",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "modbot",
    ownerId: owner.id,
    globalAdminIds: [],
    defaults,
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text">): DmEvent {
  const senderId = partial.senderId ?? alice.id;
  const sender =
    partial.sender ??
    [alice, bob, owner].find((user) => user.id === senderId);
  return {
    eventType: "MessageCreate",
    conversationId: groupId,
    participantIds: [],
    participants: [],
    mentions: [],
    senderId,
    sender,
    ...partial,
  };
}

describe("command cleanup", () => {
  const stores: Store[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(): { engine: ModerationEngine; client: MockXClient; store: Store } {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, runtime(), undefined, {
      commandCleanupMs: COMMAND_CLEANUP_MS,
      imagine: {
        async generate() {
          return { bytes: Uint8Array.from([1, 2, 3]), mimeType: "image/jpeg" };
        },
      },
      video: {
        async generate() {
          return { url: "https://cdn.example/clip.mp4", width: 16, height: 9 };
        },
      },
      cheeseSearch: {
        async searchKittens() {
          return ["https://i.redd.it/kitten-a.jpg"];
        },
        async searchCheese() {
          return ["https://i.redd.it/cheese-a.jpg"];
        },
      },
      milady: {
        async randomImage() {
          return {
            url: "https://memedepot.com/cdn-cgi/imagedelivery/naCPMwxXX46-hrE49eZovw/57b85cf0-f015-4285-ad1c-8a3ea4eda400/public",
          };
        },
      },
      meow: {
        async randomImage() {
          return {
            url: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/88/Cute_Kitten.jpg/960px-Cute_Kitten.jpg",
          };
        },
      },
      fathom: {
        async randomImage() {
          return {
            tokenId: "42",
            url: "https://i2c.seadn.io/ethereum/0xce62f2a3f0ab5b5f0f5c71313cde70d96e14de23/fathom.png",
          };
        },
      },
      fetchImage: async (url) =>
        url.includes("seadn.io") || url.includes("upload.wikimedia.org")
          ? { bytes: Uint8Array.from([4, 5, 6]), mimeType: "image/png" }
          : undefined,
    });
    return { engine, client, store };
  }

  async function age(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }

  it("leaves the help reply up and cannot delete a classic command", async () => {
    vi.useFakeTimers();
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "cmd-help", text: "!help" }));
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]?.text).toContain("Type !rules");

    await age(COMMAND_CLEANUP_MS - 1);
    expect(client.deleted).toEqual([]);
    await age(1);
    expect(client.deleted).toEqual([]);
    expect(client.sent).toHaveLength(1);
  });

  it("deletes the Chat command only, and keeps !auth plus the confirmation", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);

    await engine.processEvent(
      message({
        id: "cmd-rules",
        senderId: alice.id,
        conversationId: chatId,
        text: "!rules",
        sequenceId: "41",
      }),
    );
    store.rememberChatMessage("sent-1", chatId, "88");
    const rulesReply = client.sent[0]?.text ?? "";
    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted).toEqual(["cmd-rules"]);
    expect(client.sent[0]?.text).toBe(rulesReply);

    await engine.processEvent(
      message({
        id: "cmd-auth",
        senderId: owner.id,
        sender: owner,
        conversationId: chatId,
        text: "!auth",
        sequenceId: "42",
      }),
    );
    expect(store.isChatAuthorized(chatId)).toBe(true);
    expect(client.sent.at(-1)?.text).toMatch(/already authorized/i);
    store.rememberChatMessage("sent-2", chatId, "89");
    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted).toEqual(["cmd-rules", "cmd-auth"]);
    expect(client.sent.at(-1)?.text).toMatch(/already authorized/i);
    expect(store.isChatAuthorized(chatId)).toBe(true);
  });

  it("skips a Chat command that has no sequence id and still keeps the reply", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);
    await engine.processEvent(
      message({
        id: "cmd-help",
        conversationId: chatId,
        text: "!help",
      }),
    );
    expect(client.sent).toHaveLength(1);
    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted).toEqual([]);
    expect(client.sent).toHaveLength(1);
  });

  it("keeps a warn confirmation and the warning", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    await engine.processEvent(
      message({ id: "cmd-warn", senderId: owner.id, text: "!warn @bob" }),
    );
    expect(store.getWarnCount(groupId, bob.id)).toBe(1);
    expect(client.sent.length).toBeGreaterThan(0);
    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted).toEqual([]);
    expect(client.sent.length).toBeGreaterThan(0);
    expect(store.getWarnCount(groupId, bob.id)).toBe(1);
  });

  it("keeps pictures, video, welcomes, and ordinary chat", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);
    await engine.processEvent(
      message({ id: "chat", conversationId: chatId, text: "hello", sequenceId: "1" }),
    );
    await engine.processEvent({
      id: "join",
      eventType: "ParticipantsJoin",
      conversationId: chatId,
      participantIds: [bob.id],
      participants: [bob],
      mentions: [],
    });
    await engine.processEvent(
      message({
        id: "cmd-img",
        conversationId: chatId,
        text: "!imagine a red boat",
        sequenceId: "2",
      }),
    );
    expect(client.images).toHaveLength(1);

    await engine.processEvent(
      message({
        id: "cmd-vid",
        conversationId: chatId,
        text: "!video a paper boat",
        sequenceId: "3",
      }),
    );
    await engine.waitForBackgroundWork();
    const sentBefore = client.sent.length;
    expect(sentBefore).toBeGreaterThan(0);

    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted).toEqual(["cmd-img", "cmd-vid"]);
    expect(client.images).toHaveLength(1);
    expect(client.sent).toHaveLength(sentBefore);
    expect(client.sent.some((row) => /Welcome/.test(row.text))).toBe(true);
  });

  it("deletes only the bang for every public !help command, including !help", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);
    const commands = [
      "!help",
      "/help",
      "!rules",
      "!dice",
      "!games",
      "!troll @bob",
      "!roast @bob",
      "!darwin",
      "!lastwords",
      "!obituary",
      "!finalboss",
      "!xp",
      "!ask what is up",
      "!boobs",
      "!cheese",
      "!meow",
      "!milady",
      "!fathom",
      "!imagine a red boat",
    ];
    for (const [index, text] of commands.entries()) {
      const sentBefore = client.sent.length;
      const imagesBefore = client.images.length;
      const id = `pub-${index}`;
      await engine.processEvent(
        message({ id, conversationId: chatId, text, sequenceId: String(100 + index) }),
      );
      const replied = client.sent.length > sentBefore || client.images.length > imagesBefore;
      expect(replied, text).toBe(true);
      await age(COMMAND_CLEANUP_MS);
      expect(client.deleted, text).toContain(id);
      expect(client.deleted.filter((row) => row.startsWith("sent-") || row.startsWith("img-")), text).toEqual(
        [],
      );
    }
    expect(client.sent.length).toBeGreaterThan(0);
    expect(client.images.length).toBeGreaterThan(0);
  });

  it("is described in !help and the README", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.help).toMatch(/Your command deletes after 15 minutes; the reply stays/);
    const readme = fs.readFileSync("README.md", "utf8");
    expect(readme).toMatch(/User command messages auto-delete after 15 minutes when the API allows/);
    expect(readme).toMatch(/Bot replies stay/);
    expect(readme).toMatch(/including `!help` itself/);
    expect(readme).toMatch(/only that command's `sequence_id`/);
    expect(readme).toMatch(/does not delete or hide that reply/);
    expect(readme).toMatch(/quote strip on the reply can show the command as deleted/);
    expect(COMMAND_CLEANUP_MS).toBe(15 * 60 * 1000);
    expect(loaded.help).toMatch(/new messages are deleted right away/);
    expect(readme).toMatch(/deleted_by='mute'/);
    expect(readme).toMatch(/deleted_by='cleanup'/);
    expect(readme).toMatch(/!audit/);
    expect(loaded.admin_help).toMatch(/!audit \[n\]/);
  });

  it("deletes with the sequence id stored at fire time, not the one saved at schedule time", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);
    await engine.processEvent(
      message({
        id: "cmd-rules",
        conversationId: chatId,
        text: "!rules",
        sequenceId: "41",
        aliasIds: ["shared-msg"],
      }),
    );
    await engine.processEvent(
      message({
        id: "events-list-rules",
        conversationId: chatId,
        text: "!rules",
        sequenceId: "99",
        rawSequenceId: "99",
        aliasIds: ["shared-msg"],
      }),
    );
    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted).toContain("cmd-rules");
    expect(client.deleteHints.find((row) => row.eventId === "cmd-rules")?.sequenceId).toBe("99");
    const rows = store.db
      .prepare(
        "SELECT text, deleted_by, deleted_in_x_at FROM chat_history_messages WHERE message_id = ?",
      )
      .all("cmd-rules") as { text: string; deleted_by: string | null; deleted_in_x_at: string | null }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe("!rules");
    expect(rows[0]?.deleted_by).toBe("cleanup");
    expect(rows[0]?.deleted_in_x_at).toBeTruthy();
    const indexed = store.db
      .prepare("SELECT COUNT(*) AS n FROM chat_message_index WHERE event_id = ?")
      .get("cmd-rules") as { n: number };
    expect(indexed.n).toBe(1);
  });

  it("does not delete a command that !purge already removed", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);
    await engine.processEvent(
      message({
        id: "cmd-rules",
        senderId: alice.id,
        conversationId: chatId,
        text: "!rules",
        sequenceId: "41",
        createdAt: "2024-01-01T00:00:00.000Z",
      }),
    );
    await engine.processEvent(
      message({
        id: "purge-1",
        senderId: owner.id,
        sender: owner,
        conversationId: chatId,
        text: "!purge 5",
        sequenceId: "42",
        createdAt: "2024-01-01T00:00:01.000Z",
      }),
    );
    const before = client.deleted.filter((id) => id === "cmd-rules").length;
    expect(before).toBe(1);
    await age(COMMAND_CLEANUP_MS);
    expect(client.deleted.filter((id) => id === "cmd-rules")).toHaveLength(1);
  });

  it("stops cleanup deletes after X says the bot is not a member", async () => {
    vi.useFakeTimers();
    const { engine, client, store } = setup();
    store.authorizeChat(chatId);
    let calls = 0;
    client.deleteEvent = async () => {
      calls += 1;
      return {
        deleted: false,
        error:
          "Invalid request: the messages are not deletable with the requested action, or you are not a member of this conversation.",
        status: 400,
      };
    };
    await engine.processEvent(
      message({
        id: "cmd-a",
        senderId: alice.id,
        conversationId: chatId,
        text: "!rules",
        sequenceId: "41",
      }),
    );
    await age(COMMAND_CLEANUP_MS);
    expect(calls).toBe(1);
    await engine.processEvent(
      message({
        id: "cmd-b",
        senderId: alice.id,
        conversationId: chatId,
        text: "!help",
        sequenceId: "42",
      }),
    );
    await age(COMMAND_CLEANUP_MS);
    expect(calls).toBe(1);
  });
});
