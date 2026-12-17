import { describe, expect, it, vi } from "vitest";
import { log } from "../src/log.js";
import { createChatHistory } from "../src/bot/chat-history.js";
import {
  archiveCursorPassIds,
  isKeyRotationGroupChange,
  isPermanentArchiveDecryptError,
  UNDECRYPTABLE_TEXT,
} from "../src/chat/archive-cursor.js";
import { ChatService } from "../src/chat/service.js";
import type { ChatCipher, DecryptedEvent } from "../src/chat/cipher.js";
import type { ChatHttp, RawChatEventsPage } from "../src/chat/http.js";
import { Store } from "../src/store.js";

const GROUP = "g2029561975647150382";

describe("archive decrypt failures", () => {
  it("treats no signing key, a bad signature, key rotation, and an unauthorized skip as final", () => {
    expect(isPermanentArchiveDecryptError("no signing key")).toBe(true);
    expect(isPermanentArchiveDecryptError("no matching signing key for sender")).toBe(true);
    expect(isPermanentArchiveDecryptError("ECDSA signature verification failed")).toBe(true);
    expect(isPermanentArchiveDecryptError("GroupChange for_key_rotation")).toBe(true);
    expect(isPermanentArchiveDecryptError("conversation is not authorized")).toBe(true);
    expect(isPermanentArchiveDecryptError("network down")).toBe(false);
    expect(
      isKeyRotationGroupChange({ type: "groupChange", changeType: "for_key_rotation" }),
    ).toBe(true);
    expect(isKeyRotationGroupChange({ type: "groupChange", changeType: "membersAdded" })).toBe(false);
  });

  it("holds a transient failure for N polls, then passes it", () => {
    const holds = new Map<string, { polls: number; sinceMs: number }>();
    const raws = [{ id: "evt", encoded_event: "blob" }];
    const errors = new Map([["blob", "network down"]]);
    const limits = { polls: 2, maxMs: 60_000 };
    const first = archiveCursorPassIds({
      raws,
      decryptedIds: new Set(),
      errorsByEncoded: errors,
      keyRotationIds: new Set(),
      holds,
      holdKey: (id) => id,
      nowMs: 0,
      limits,
    });
    expect(first.passIds.has("evt")).toBe(false);
    expect(first.hold).toEqual({
      eventId: "evt",
      reason: "transient decrypt failure, poll 1 of 2: network down",
    });
    const second = archiveCursorPassIds({
      raws,
      decryptedIds: new Set(),
      errorsByEncoded: errors,
      keyRotationIds: new Set(),
      holds,
      holdKey: (id) => id,
      nowMs: 1_000,
      limits,
    });
    expect(second.passIds.has("evt")).toBe(true);
    expect(second.finalizedIds).toEqual(["evt"]);
    expect(second.hold).toBeUndefined();
    holds.set("evt", { polls: 3, sinceMs: 0 });
    archiveCursorPassIds({
      raws,
      decryptedIds: new Set(["evt"]),
      errorsByEncoded: errors,
      keyRotationIds: new Set(),
      holds,
      holdKey: (id) => id,
      nowMs: 2_000,
      limits,
    });
    expect(holds.has("evt")).toBe(false);
  });

  it("passes a decrypted event that is not a message and holds only a transient error", () => {
    const holds = new Map<string, { polls: number; sinceMs: number }>();
    const raws = [
      { id: "newer", encoded_event: "good" },
      { id: "react", encoded_event: "react" },
      { id: "net", encoded_event: "net" },
    ];
    const decided = archiveCursorPassIds({
      raws,
      decryptedIds: new Set(["newer"]),
      errorsByEncoded: new Map([["net", "network down"]]),
      keyRotationIds: new Set(),
      holds,
      holdKey: (id) => id,
      nowMs: 0,
      limits: { polls: 8, maxMs: 60_000 },
    });
    expect(decided.passIds.has("react")).toBe(true);
    expect(decided.passIds.has("net")).toBe(false);
    expect(decided.finalizedIds).toEqual([]);
    expect(decided.hold?.eventId).toBe("net");
  });
});

describe("archive live cursor", () => {
  it("moves past a no-signing-key event and then reads only the newest page", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page(
        [
          { id: "good", encoded_event: "good-b64", sender_id: "s1", created_at: "2026-12-17T05:33:00.000Z" },
          { id: "nosign", encoded_event: "nosign-b64", sender_id: "s2", created_at: "2026-12-17T05:31:00.000Z" },
        ],
        "older",
      ),
      page([{ id: "old", encoded_event: "old-b64", sender_id: "s1" }]),
      page([
        { id: "good", encoded_event: "good-b64", sender_id: "s1" },
        { id: "nosign", encoded_event: "nosign-b64", sender_id: "s2" },
      ]),
    ]);
    const chat = new ChatService(http, cipher(), store, { archiveCursor: true, publicKeySummaryIntervalMs: 3_600_000 });
    const first = await chat.pullNew(GROUP, "old", 50);
    expect(first.watermarkId).toBe("good");
    expect(first.events.map((event) => event.text)).toEqual(["hello"]);
    expect(http.calls).toBe(2);
    const history = createChatHistory(store.db);
    const placeholder = history
      .listMessages(GROUP)
      .find((row) => row.message_id === "nosign");
    expect(placeholder?.text).toBe(UNDECRYPTABLE_TEXT);

    const second = await chat.pullNew(GROUP, "good", 50);
    expect(http.calls).toBe(3);
    expect(second.watermarkId).toBeUndefined();
    store.close();
  });

  it("does not move the posting bot's cursor past a no-signing-key event", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page(
        [
          { id: "good", encoded_event: "good-b64", sender_id: "s1" },
          { id: "nosign", encoded_event: "nosign-b64", sender_id: "s2" },
        ],
        "older",
      ),
      page([{ id: "old", encoded_event: "old-b64", sender_id: "s1" }]),
    ]);
    const chat = new ChatService(http, cipher(), store, { publicKeySummaryIntervalMs: 3_600_000 });
    const pulled = await chat.pullNew(GROUP, "old", 50);
    expect(pulled.watermarkId).toBeUndefined();
    expect(pulled.events.map((event) => event.text)).toEqual(["hello"]);
    expect(createChatHistory(store.db).listMessages(GROUP).some((row) => row.text === UNDECRYPTABLE_TEXT)).toBe(
      false,
    );
    store.close();
  });

  it("gives up on a network failure after the retry count", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page([{ id: "net", encoded_event: "net-b64", sender_id: "s2" }, { id: "mark", encoded_event: "mark-b64" }]),
      page([{ id: "net", encoded_event: "net-b64", sender_id: "s2" }, { id: "mark", encoded_event: "mark-b64" }]),
    ]);
    let now = 1_000;
    const chat = new ChatService(http, cipher(), store, {
      archiveCursor: true,
      archiveDecryptRetryPolls: 2,
      archiveDecryptRetryMs: 60_000,
      now: () => now,
      publicKeySummaryIntervalMs: 3_600_000,
    });
    const first = await chat.pullNew(GROUP, "mark", 50);
    expect(first.watermarkId).toBeUndefined();
    now = 2_000;
    const second = await chat.pullNew(GROUP, "mark", 50);
    expect(second.watermarkId).toBe("net");
    store.close();
  });

  it("moves past a key-rotation group change that is not a message", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page([{ id: "rotate", encoded_event: "rotate-b64", sender_id: "s1" }, { id: "mark", encoded_event: "mark-b64" }]),
    ]);
    const chat = new ChatService(http, cipher(), store, {
      archiveCursor: true,
      publicKeySummaryIntervalMs: 3_600_000,
    });
    const pulled = await chat.pullNew(GROUP, "mark", 50);
    expect(pulled.watermarkId).toBe("rotate");
    expect(pulled.events).toEqual([]);
    expect(http.calls).toBe(1);
    const row = createChatHistory(store.db).listMessages(GROUP).find((item) => item.message_id === "rotate");
    expect(row?.text).toBe(UNDECRYPTABLE_TEXT);
    store.close();
  });

  it("moves to the newest event when a removed reaction sits ahead of real messages", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page([
        { id: "newer", encoded_event: "good-b64", sender_id: "s1" },
        { id: "react", encoded_event: "react-b64", sender_id: "s2" },
        { id: "older", encoded_event: "older-b64", sender_id: "s1" },
        { id: "mark" },
      ]),
    ]);
    const chat = new ChatService(http, cipher(), store, {
      archiveCursor: true,
      publicKeySummaryIntervalMs: 3_600_000,
    });
    const pulled = await chat.pullNew(GROUP, "mark", 50);
    expect(pulled.events.map((event) => event.text)).toEqual(["before", "hello"]);
    expect(pulled.watermarkId).toBe("newer");
    expect(
      createChatHistory(store.db).listMessages(GROUP).some((row) => row.message_id === "react"),
    ).toBe(false);
    store.close();
  });

  it("does not move the posting bot past a removed reaction", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page([
        { id: "newer", encoded_event: "good-b64", sender_id: "s1" },
        { id: "react", encoded_event: "react-b64", sender_id: "s2" },
        { id: "older", encoded_event: "older-b64", sender_id: "s1" },
        { id: "mark" },
      ]),
    ]);
    const chat = new ChatService(http, cipher(), store, { publicKeySummaryIntervalMs: 3_600_000 });
    const pulled = await chat.pullNew(GROUP, "mark", 50);
    expect(pulled.events.map((event) => event.text)).toEqual(["before", "hello"]);
    expect(pulled.watermarkId).toBe("older");
    store.close();
  });

  it("logs the event id and reason when a transient error holds the cursor", async () => {
    const store = new Store(":memory:");
    const http = scriptedHttp([
      page([
        { id: "newer", encoded_event: "good-b64", sender_id: "s1" },
        { id: "net", encoded_event: "net-b64", sender_id: "s2" },
        { id: "mark" },
      ]),
    ]);
    const debug = vi.spyOn(log, "debug").mockImplementation(() => {});
    const chat = new ChatService(http, cipher(), store, {
      archiveCursor: true,
      publicKeySummaryIntervalMs: 3_600_000,
    });
    const pulled = await chat.pullNew(GROUP, "mark", 50);
    expect(pulled.watermarkId).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(
      `Archive cursor held at net in ${GROUP}: transient decrypt failure, poll 1 of 8: network down`,
    );
    debug.mockRestore();
    store.close();
  });
});

function page(
  data: NonNullable<RawChatEventsPage["data"]>,
  next?: string,
): RawChatEventsPage {
  return { data, ...(next ? { meta: { next_token: next } } : {}) };
}

function scriptedHttp(pages: RawChatEventsPage[]): ChatHttp & { calls: number } {
  const state = { calls: 0 };
  const http: ChatHttp & { calls: number } = {
    get calls() {
      return state.calls;
    },
    set calls(value: number) {
      state.calls = value;
    },
    async getConversationEvents() {
      const page = pages[state.calls] ?? pages[pages.length - 1]!;
      state.calls += 1;
      return page;
    },
    async getMemberIds() {
      return [];
    },
    async getUserPublicKeys() {
      return [];
    },
    async sendChatMessage() {
      throw new Error("send");
    },
    async deleteChatMessages() {
      throw new Error("delete");
    },
    async addConversationKeys() {
      throw new Error("keys");
    },
    async addUserPublicKey() {
      throw new Error("pub");
    },
    async uploadChatMedia() {
      throw new Error("upload");
    },
  };
  return http;
}

function cipher(): ChatCipher {
  return {
    setSigningKeys() {},
    verifyKeyBinding() {
      return false;
    },
    matchesRegisteredKey() {
      return false;
    },
    loadedIdentity() {
      return undefined;
    },
    decryptEvents(eventsB64) {
      const messages: { event: DecryptedEvent; originalB64?: string }[] = [];
      const errors: Record<string, string> = {};
      eventsB64.forEach((blob, index) => {
        if (blob === "nosign-b64") errors[String(index)] = "no signing key";
        else if (blob === "net-b64") errors[String(index)] = "network down";
        else if (blob === "good-b64" || blob === "older-b64") {
          messages.push({
            originalB64: blob,
            event: {
              type: "message",
              id: blob,
              senderId: "s1",
              content: { contentType: "text", text: blob === "older-b64" ? "before" : "hello" },
            },
          });
        } else if (blob === "react-b64") {
          messages.push({
            originalB64: blob,
            event: {
              type: "message",
              senderId: "s2",
              content: { contentType: "reactionRemoved", emoji: "x" },
            },
          });
        } else if (blob === "rotate-b64") {
          messages.push({
            originalB64: blob,
            event: { type: "groupChange", changeType: "for_key_rotation" },
          });
        }
      });
      return { messages, errors };
    },
    encryptMessage() {
      throw new Error("encrypt");
    },
    encryptReply() {
      throw new Error("reply");
    },
    encryptStream() {
      throw new Error("stream");
    },
    prepareMessageDelete() {
      throw new Error("delete");
    },
    prepareConversationKeyChange() {
      throw new Error("rotate");
    },
    signingPublicKey() {
      return "";
    },
  };
}
