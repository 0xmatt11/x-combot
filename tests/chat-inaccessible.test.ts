import { afterEach, describe, expect, it, vi } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { ChatActivityIntake } from "../src/chat/activity.js";
import {
  CHAT_INACCESSIBLE_BACKOFF_MS,
  CHAT_INACCESSIBLE_RECHECK_MS,
  isConversationInaccessibleError,
} from "../src/chat/inaccessible.js";
import { chatListenPolicy } from "../src/chat/listen.js";
import { ChatPoller } from "../src/chat/poller.js";
import { ChatService } from "../src/chat/service.js";
import type {
  ChatCipher,
  DecryptedEvent,
  LoadedChatIdentity,
} from "../src/chat/cipher.js";
import type { ChatHttp, RawChatEventsPage } from "../src/chat/http.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";
import { RoutedXClient } from "../src/x/routed-client.js";

const LIVE = "g1111111111111111111";
const DEAD = "g2048095018733445194";

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "" },
  rules: "Be nice.",
  help: "HELP",
  flood: { max_messages: 5, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: true, attempt_on_flood: true, attempt_on_mute: true },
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

function notParticipantError(conversationId: string): Error & {
  status: number;
  body: { detail: string; status: number };
} {
  const detail =
    "Conversation not found: the conversation does not exist or you are not a participant.";
  const error = new Error(
    `X API GET /2/chat/conversations/${conversationId} -> 404: ${JSON.stringify({ detail, status: 404 })}`,
  ) as Error & { status: number; body: { detail: string; status: number } };
  error.status = 404;
  error.body = { detail, status: 404 };
  return error;
}

class FakeCipher implements ChatCipher {
  events = new Map<string, DecryptedEvent>();
  conversationKeys: { keys: Record<string, Uint8Array>; latestVersion: string | null } | undefined;
  identity: LoadedChatIdentity | undefined;
  readonly texts: string[] = [];
  decrypts = 0;

  setSigningKeys(): void {}
  verifyKeyBinding(): boolean {
    return true;
  }
  matchesRegisteredKey(): boolean {
    return true;
  }
  decryptEvents(encoded: string[]) {
    this.decrypts += 1;
    const messages = [];
    const errors: Record<string, string> = {};
    for (const blob of encoded) {
      const event = this.events.get(blob);
      if (event) messages.push({ event, originalB64: blob });
      else errors[blob] = "missing";
    }
    return { messages, errors, conversationKeys: this.conversationKeys };
  }
  encryptMessage(_conversationId: string, text: string) {
    this.texts.push(text);
    return { messageId: "mid", encryptedContent: "enc", encodedEventSignature: "sig" };
  }
  encryptReply(conversationId: string, text: string) {
    return this.encryptMessage(conversationId, text);
  }
  encryptStream(plaintext: Uint8Array): Uint8Array {
    return plaintext;
  }
  prepareMessageDelete() {
    return {
      messageId: "mid",
      encodedMessageEventDetail: "detail",
      signature: "sig",
      signatureVersion: "1",
      publicKeyVersion: "1",
    };
  }
  prepareConversationKeyChange() {
    return {
      conversationId: "g",
      conversationKeyVersion: "1",
      participantKeys: [],
      actionSignatures: [],
    };
  }
  loadedIdentity(): LoadedChatIdentity | undefined {
    return this.identity;
  }
  signingPublicKey(): string {
    return "signing";
  }
}

class TrackingHttp implements ChatHttp {
  eventGets: string[] = [];
  memberGets: string[] = [];
  memberErrorFor = new Set<string>();
  memberRateLimitFor = new Set<string>();
  pages = new Map<string, RawChatEventsPage[]>();
  inboxIds: string[] = [];
  /** One-shot 429s for getConversationEvents, keyed by conversation id. */
  eventFailures = new Map<string, number>();

  async listConversations() {
    return { data: this.inboxIds.map((id) => ({ id, type: "group" })) };
  }

  async getConversationEvents(conversationId: string): Promise<RawChatEventsPage> {
    this.eventGets.push(conversationId);
    const failures = this.eventFailures.get(conversationId) ?? 0;
    if (failures > 0) {
      this.eventFailures.set(conversationId, failures - 1);
      const error = new Error(`X API GET /2/chat/conversations/${conversationId}/events -> 429`) as Error & {
        status: number;
        retryAfterMs: number;
      };
      error.status = 429;
      error.retryAfterMs = 1_000;
      throw error;
    }
    const queued = this.pages.get(conversationId);
    if (queued && queued.length > 0) return queued.shift()!;
    return { data: [] };
  }

  async getMemberIds(conversationId: string): Promise<string[]> {
    this.memberGets.push(conversationId);
    if (this.memberRateLimitFor.has(conversationId)) {
      const error = new Error(`X API GET /2/chat/conversations/${conversationId} -> 429`) as Error & {
        status: number;
        retryAfterMs: number;
      };
      error.status = 429;
      error.retryAfterMs = 5_000;
      throw error;
    }
    if (this.memberErrorFor.has(conversationId)) throw notParticipantError(conversationId);
    return ["alice-1"];
  }

  async getUserPublicKeys(userId: string) {
    return [
      {
        userId,
        publicKeyVersion: "1",
        publicKey: "identity",
        signingPublicKey: "signing",
        identityPublicKeySignature: "bind",
      },
    ];
  }

  async sendChatMessage() {
    return { messageId: "mid" };
  }
  async deleteChatMessages() {
    return { deleted: true };
  }
  async addConversationKeys(): Promise<void> {}
  async addUserPublicKey(): Promise<{ version?: string }> {
    return { version: "1" };
  }
  async uploadChatMedia() {
    return "media-hash";
  }
}

describe("isConversationInaccessibleError", () => {
  it("matches a 404 not-a-participant or conversation-not-found body", () => {
    expect(isConversationInaccessibleError(notParticipantError(DEAD))).toBe(true);
    const bare = Object.assign(new Error("Conversation not found"), { status: 404 });
    expect(isConversationInaccessibleError(bare)).toBe(true);
  });

  it("does not treat decrypt or other failures as inaccessible", () => {
    expect(isConversationInaccessibleError(new Error("ECDSA mismatch"))).toBe(false);
    const other404 = Object.assign(new Error("user not found"), { status: 404 });
    expect(isConversationInaccessibleError(other404)).toBe(false);
    const forbidden = Object.assign(new Error("you are not a participant"), { status: 403 });
    expect(isConversationInaccessibleError(forbidden)).toBe(false);
  });
});

describe("ChatPoller skips conversations this account left", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(options?: { now?: () => number }) {
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(LIVE);
    store.authorizeChat(DEAD);
    const http = new TrackingHttp();
    const cipher = new FakeCipher();
    const service = new ChatService(http, cipher, store, { now: options?.now });
    const dm = new MockXClient({ id: "bot-1", username: "miladybot" });
    const engine = new ModerationEngine(store, new RoutedXClient(dm, service), runtime());
    const poller = new ChatPoller(service, store, engine, 12_000, [LIVE, DEAD], 50, 12_000, {
      now: options?.now,
    });
    return { http, service, poller, store };
  }

  it("stops polling a 404 not-a-participant group until backoff expires", async () => {
    let now = 1_000;
    const { http, service, poller } = setup({ now: () => now });
    http.pages.set(LIVE, [{ data: [] }]);
    http.pages.set(DEAD, [{ data: [{ id: "evt-dead", sender_id: "alice-1", encoded_event: "blob" }] }]);
    http.memberErrorFor.add(DEAD);

    await poller.pollOnce();
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(1);
    expect(http.eventGets.filter((id) => id === DEAD).length).toBeGreaterThanOrEqual(1);
    expect(service.isConversationInaccessible(DEAD)).toBe(true);
    const deadEventsAfterFirst = http.eventGets.filter((id) => id === DEAD).length;
    const liveEventsAfterFirst = http.eventGets.filter((id) => id === LIVE).length;
    expect(liveEventsAfterFirst).toBeGreaterThanOrEqual(1);

    await poller.pollOnce();
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(1);
    expect(http.eventGets.filter((id) => id === DEAD)).toHaveLength(deadEventsAfterFirst);
    expect(http.eventGets.filter((id) => id === LIVE).length).toBeGreaterThan(liveEventsAfterFirst);

    now += CHAT_INACCESSIBLE_BACKOFF_MS + 1;
    expect(service.isConversationInaccessible(DEAD)).toBe(false);
    await poller.pollOnce();
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(2);
    expect(service.isConversationInaccessible(DEAD)).toBe(true);
  });

  it("does not clear a 6h skip when the inbox lists the group again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(LIVE);
    store.authorizeChat(DEAD);
    const http = new TrackingHttp();
    http.inboxIds = [LIVE, DEAD];
    http.pages.set(LIVE, [{ data: [] }, { data: [] }]);
    http.pages.set(DEAD, [{ data: [{ id: "evt-dead", sender_id: "alice-1", encoded_event: "blob" }] }]);
    http.memberErrorFor.add(DEAD);
    const service = new ChatService(http, new FakeCipher(), store);
    const engine = new ModerationEngine(store, new RoutedXClient(new MockXClient({ id: "bot-1", username: "miladybot" }), service), runtime());
    const poller = new ChatPoller(service, store, engine, 12_000, [LIVE, DEAD], 50, 12_000, {
      policy: chatListenPolicy({ mode: "all" }),
      discoveryIntervalMs: 0,
    });
    try {
      await poller.pollOnce();
      expect(service.isConversationInaccessible(DEAD)).toBe(true);
      const members = http.memberGets.filter((id) => id === DEAD).length;
      const events = http.eventGets.filter((id) => id === DEAD).length;
      const skips = warn.mock.calls.filter((call) => String(call[0]).includes("Retrying in 6h"));
      expect(skips).toHaveLength(1);
      expect(String(skips[0]?.[0])).not.toContain("inbox lists");

      await poller.pollOnce();
      expect(service.isConversationInaccessible(DEAD)).toBe(true);
      expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(members);
      expect(http.eventGets.filter((id) => id === DEAD)).toHaveLength(events);
      expect(warn.mock.calls.filter((call) => String(call[0]).includes("Retrying in 6h"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("re-seeds a stored watermark only when X_COMBOT_SKIP_BACKLOG=1", async () => {
    const quiet = vi.spyOn(console, "info").mockImplementation(() => {});
    const first = setup();
    first.store.setWatermark(`chat_events:${LIVE}`, "old-watermark");
    first.http.pages.set(LIVE, [{ data: [{ id: "newest-evt", sender_id: "alice-1", encoded_event: "blob" }] }]);
    first.http.pages.set(DEAD, [{ data: [] }]);
    await first.poller.pollOnce();
    expect(quiet.mock.calls.some((call) => String(call[0]).includes("Skip-backlog"))).toBe(false);
    quiet.mockRestore();

    process.env.X_COMBOT_SKIP_BACKLOG = "1";
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const second = setup();
      second.store.setWatermark(`chat_events:${LIVE}`, "old-watermark");
      second.http.pages.set(LIVE, [{ data: [{ id: "newest-evt", sender_id: "alice-1", encoded_event: "blob" }] }]);
      second.http.pages.set(DEAD, [{ data: [] }]);
      await second.poller.pollOnce();
      expect(second.store.getWatermark(`chat_events:${LIVE}`)).toBe("newest-evt");
      expect(logged.mock.calls.some((call) => String(call[0]).includes("Skip-backlog"))).toBe(true);
    } finally {
      delete process.env.X_COMBOT_SKIP_BACKLOG;
      logged.mockRestore();
    }
  });

  it("retries skip-backlog after a failed seed instead of replaying the old watermark", async () => {
    process.env.X_COMBOT_SKIP_BACKLOG = "1";
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { http, store, poller } = setup();
      store.setWatermark(`chat_events:${LIVE}`, "old-watermark");
      http.eventFailures.set(LIVE, 1);
      http.pages.set(LIVE, [{ data: [{ id: "newest-evt", sender_id: "alice-1", encoded_event: "blob" }] }]);
      http.pages.set(DEAD, [{ data: [] }]);

      await expect(poller.pollOnce()).rejects.toMatchObject({ status: 429 });
      expect(store.getWatermark(`chat_events:${LIVE}`)).toBe("old-watermark");
      expect(logged.mock.calls.some((call) => String(call[0]).includes("Skip-backlog"))).toBe(false);

      await poller.pollOnce();
      expect(store.getWatermark(`chat_events:${LIVE}`)).toBe("newest-evt");
      expect(logged.mock.calls.some((call) => String(call[0]).includes("Skip-backlog"))).toBe(true);
    } finally {
      delete process.env.X_COMBOT_SKIP_BACKLOG;
      vi.restoreAllMocks();
    }
  });

  it("resumes a skipped group when Activity or inbox discovery sees it again", async () => {
    const { http, service, poller } = setup();
    http.memberErrorFor.add(DEAD);
    await poller.pollOnce();
    expect(service.isConversationInaccessible(DEAD)).toBe(true);
    const membersAfterSkip = http.memberGets.filter((id) => id === DEAD).length;

    http.memberErrorFor.delete(DEAD);
    poller.observeFromActivity(DEAD);
    expect(service.isConversationInaccessible(DEAD)).toBe(false);
    await poller.pollOnce();
    expect(http.memberGets.filter((id) => id === DEAD).length).toBeGreaterThan(membersAfterSkip);
    expect(service.isConversationInaccessible(DEAD)).toBe(false);
  });
});

function activityReceived(id = "evt-readd") {
  return {
    data: {
      event_type: "chat.received",
      payload: {
        id,
        sender_id: "alice-1",
        conversation_id: DEAD,
        encoded_event: "b64-help",
        created_at_msec: "1710000000000",
      },
    },
  };
}

describe("Activity handles a group the poll marked inaccessible", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(options?: { now?: () => number }) {
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(LIVE);
    store.authorizeChat(DEAD);
    const http = new TrackingHttp();
    const cipher = new FakeCipher();
    cipher.events.set("b64-help", {
      type: "message",
      sequenceId: "55",
      senderId: "alice-1",
      content: { contentType: "text", text: "!help" },
    });
    const service = new ChatService(http, cipher, store, { now: options?.now });
    const dm = new MockXClient({ id: "bot-1", username: "miladybot" });
    const engine = new ModerationEngine(store, new RoutedXClient(dm, service), runtime());
    const policy = chatListenPolicy({ allowIds: [LIVE, DEAD] });
    const poller = new ChatPoller(service, store, engine, 12_000, [LIVE, DEAD], 50, 12_000, {
      now: options?.now,
      policy,
    });
    const intake = new ChatActivityIntake(service, engine, policy, (conversationId, eventId) =>
      poller.observeFromActivity(conversationId, eventId),
    );
    return { http, cipher, service, poller, intake };
  }

  async function markRemoved(http: TrackingHttp, poller: ChatPoller, service: ChatService) {
    http.pages.set(LIVE, [{ data: [] }]);
    http.pages.set(DEAD, [{ data: [{ id: "evt-dead", sender_id: "alice-1", encoded_event: "blob" }] }]);
    http.memberErrorFor.add(DEAD);
    await poller.pollOnce();
    expect(service.isConversationInaccessible(DEAD)).toBe(true);
  }

  it("processes chat.received as soon as the re-added group is reachable", async () => {
    const { http, cipher, service, poller, intake } = setup();
    await markRemoved(http, poller, service);
    const membersAfterRemoval = http.memberGets.filter((id) => id === DEAD).length;
    const decryptsAfterRemoval = cipher.decrypts;
    http.memberErrorFor.delete(DEAD);

    await intake.handle(activityReceived());

    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);
    expect(cipher.decrypts).toBeGreaterThan(decryptsAfterRemoval);
    expect(cipher.texts).toEqual(["someone HELP"]);
    expect(service.isConversationInaccessible(DEAD)).toBe(false);
  });

  it("does not call X on every Activity event while the group is still inaccessible", async () => {
    let now = 1_000;
    const { http, cipher, service, poller, intake } = setup({ now: () => now });
    await markRemoved(http, poller, service);
    const membersAfterRemoval = http.memberGets.filter((id) => id === DEAD).length;
    const eventsAfterRemoval = http.eventGets.filter((id) => id === DEAD).length;
    const decryptsAfterRemoval = cipher.decrypts;

    await Promise.all([intake.handle(activityReceived("evt-a")), intake.handle(activityReceived("evt-b"))]);
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);
    expect(cipher.decrypts).toBe(decryptsAfterRemoval);
    expect(cipher.texts).toEqual([]);
    expect(service.isConversationInaccessible(DEAD)).toBe(true);

    await intake.handle(activityReceived("evt-c"));
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);

    await poller.pollOnce();
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);
    expect(http.eventGets.filter((id) => id === DEAD)).toHaveLength(eventsAfterRemoval);

    now += CHAT_INACCESSIBLE_RECHECK_MS;
    await poller.pollOnce();
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);

    await intake.handle(activityReceived("evt-d"));
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 2);
    expect(service.isConversationInaccessible(DEAD)).toBe(true);
    expect(cipher.texts).toEqual([]);

    now += CHAT_INACCESSIBLE_BACKOFF_MS;
    expect(service.isConversationInaccessible(DEAD)).toBe(false);
  });

  it("keeps the skip when an Activity recheck is rate limited", async () => {
    let now = 5_000;
    const { http, cipher, service, poller, intake } = setup({ now: () => now });
    await markRemoved(http, poller, service);
    http.memberErrorFor.delete(DEAD);
    http.memberRateLimitFor.add(DEAD);
    const membersAfterRemoval = http.memberGets.filter((id) => id === DEAD).length;

    await intake.handle(activityReceived("evt-limit"));
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);
    expect(service.isConversationInaccessible(DEAD)).toBe(true);
    expect(cipher.texts).toEqual([]);

    await intake.handle(activityReceived("evt-limit-2"));
    expect(http.memberGets.filter((id) => id === DEAD)).toHaveLength(membersAfterRemoval + 1);

    now += 5_000;
    http.memberRateLimitFor.delete(DEAD);
    await intake.handle(activityReceived("evt-open"));
    expect(cipher.texts).toEqual(["someone HELP"]);
    expect(service.isConversationInaccessible(DEAD)).toBe(false);
  });
});
