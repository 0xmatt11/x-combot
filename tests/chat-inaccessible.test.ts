import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import {
  CHAT_INACCESSIBLE_BACKOFF_MS,
  isConversationInaccessibleError,
} from "../src/chat/inaccessible.js";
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

  setSigningKeys(): void {}
  verifyKeyBinding(): boolean {
    return true;
  }
  matchesRegisteredKey(): boolean {
    return true;
  }
  decryptEvents(encoded: string[]) {
    const messages = [];
    const errors: Record<string, string> = {};
    for (const blob of encoded) {
      const event = this.events.get(blob);
      if (event) messages.push({ event, originalB64: blob });
      else errors[blob] = "missing";
    }
    return { messages, errors, conversationKeys: this.conversationKeys };
  }
  encryptMessage() {
    return { messageId: "mid", encryptedContent: "enc", encodedEventSignature: "sig" };
  }
  encryptReply() {
    return { messageId: "mid", encryptedContent: "enc", encodedEventSignature: "sig" };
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
  pages = new Map<string, RawChatEventsPage[]>();

  async getConversationEvents(conversationId: string): Promise<RawChatEventsPage> {
    this.eventGets.push(conversationId);
    const queued = this.pages.get(conversationId);
    if (queued && queued.length > 0) return queued.shift()!;
    return { data: [] };
  }

  async getMemberIds(conversationId: string): Promise<string[]> {
    this.memberGets.push(conversationId);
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
    return { http, service, poller };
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
