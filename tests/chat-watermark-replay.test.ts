import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { ChatPoller } from "../src/chat/poller.js";
import type {
  ChatCipher,
  DecryptedEvent,
  EncryptMessageOptions,
  EncryptReplyOptions,
  LoadedChatIdentity,
  PublicKeyMaterial,
} from "../src/chat/cipher.js";
import type { ChatHttp, RawChatEventsPage } from "../src/chat/http.js";
import {
  pagesResolveWatermark,
  rawEventsAfterWatermark,
} from "../src/chat/raw.js";
import { ChatService } from "../src/chat/service.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";
import { RoutedXClient } from "../src/x/routed-client.js";

const GROUP = "g2029561975647150382";

const defaults: DefaultsConfig = {
  welcome: { enabled: true, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "CHAT_HELP_OK",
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

class FakeCipher implements ChatCipher {
  readonly texts: string[] = [];
  readonly events = new Map<string, DecryptedEvent>();
  conversationKeys: { keys: Record<string, Uint8Array>; latestVersion: string | null } | undefined;
  identity: LoadedChatIdentity | undefined;

  setSigningKeys(): void {}
  verifyKeyBinding(): boolean {
    return true;
  }
  matchesRegisteredKey(): boolean {
    return true;
  }
  loadedIdentity(): LoadedChatIdentity | undefined {
    return this.identity;
  }
  decryptEvents(eventsB64: string[]) {
    const messages = [];
    const errors: Record<string, string> = {};
    for (const b64 of eventsB64) {
      const event = this.events.get(b64);
      if (event) messages.push({ event, originalB64: b64 });
      else errors[b64] = "missing";
    }
    return { messages, errors, conversationKeys: this.conversationKeys };
  }
  encryptMessage(_conversationId: string, text: string, _options?: EncryptMessageOptions) {
    this.texts.push(text);
    return {
      messageId: `mid-${this.texts.length}`,
      encryptedContent: `enc:${text}`,
      encodedEventSignature: "sig",
    };
  }
  encryptReply(conversationId: string, text: string, options?: EncryptReplyOptions) {
    return this.encryptMessage(conversationId, text, options);
  }
  encryptStream(plaintext: Uint8Array) {
    return plaintext;
  }
  prepareMessageDelete(_conversationId: string, sequenceIds: string[]) {
    return {
      messageId: "del-1",
      encodedMessageEventDetail: "detail",
      signature: "sig",
      signatureVersion: "7",
      publicKeyVersion: "1",
      signaturePayload: sequenceIds.join(","),
    };
  }
  prepareConversationKeyChange(params: { conversationId: string; publicKeys: PublicKeyMaterial[] }) {
    return {
      conversationId: params.conversationId,
      conversationKeyVersion: "100",
      participantKeys: params.publicKeys.map((key) => ({
        userId: key.userId,
        encryptedKey: "enc",
        publicKeyVersion: key.keyVersion,
      })),
      actionSignatures: [],
    };
  }
  signingPublicKey(): string {
    return "bot-signing-key";
  }
}

class FakeHttp implements ChatHttp {
  pages: RawChatEventsPage[] = [];
  sends: Record<string, string>[] = [];
  gets = 0;

  async getConversationEvents(): Promise<RawChatEventsPage> {
    this.gets += 1;
    return this.pages.shift() ?? { data: [] };
  }
  async getMemberIds(): Promise<string[]> {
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
  async sendChatMessage(_conversationId: string, body: Record<string, string>) {
    this.sends.push(body);
    return { messageId: body.message_id ?? "" };
  }
  async deleteChatMessages() {
    return { deleted: true };
  }
  async addConversationKeys(): Promise<void> {}
  async addUserPublicKey() {
    return { version: "1" };
  }
  async uploadChatMedia() {
    return "media-hash";
  }
}

describe("Chat watermark replay protection", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup() {
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    const http = new FakeHttp();
    const cipher = new FakeCipher();
    cipher.events.set("b64-new", {
      type: "message",
      sequenceId: "300",
      senderId: "alice-1",
      content: { contentType: "text", text: "!help" },
    });
    cipher.events.set("b64-old", {
      type: "message",
      sequenceId: "200",
      senderId: "alice-1",
      content: { contentType: "text", text: "history" },
    });
    cipher.events.set("b64-older", {
      type: "message",
      sequenceId: "100",
      senderId: "alice-1",
      content: { contentType: "text", text: "!rules" },
    });
    cipher.events.set("b64-delete", {
      type: "message",
      sequenceId: "260",
      senderId: "alice-1",
      content: { contentType: "text", text: "" },
    });
    const service = new ChatService(http, cipher, store);
    const dm = new MockXClient({ id: "bot-1", username: "miladybot" });
    const engine = new ModerationEngine(store, new RoutedXClient(dm, service), runtime());
    const poller = new ChatPoller(service, store, engine, 12_000, [GROUP], 50);
    return { store, http, cipher, service, poller };
  }

  it("does not treat a deleted watermark as a reason to replay the fetched window", () => {
    const pages: RawChatEventsPage[] = [
      {
        data: [
          { id: "300", sequence_id: "300", encoded_event: "b64-new" },
          { id: "200", sequence_id: "200", encoded_event: "b64-old" },
          { id: "100", sequence_id: "100", encoded_event: "b64-older" },
        ],
      },
    ];
    expect(rawEventsAfterWatermark(pages, "250").map((event) => event.id)).toEqual(["300"]);
    expect(pagesResolveWatermark(pages, "250")).toBe(true);
    expect(rawEventsAfterWatermark(pages, "evt-missing")).toEqual([]);
    expect(pagesResolveWatermark(pages, "evt-missing")).toBe(false);
  });

  it("ignores events older than a missing watermark across pages", async () => {
    const { http, cipher, service, store } = setup();
    store.setWatermark(`chat_events:${GROUP}`, "250");
    http.pages.push(
      {
        data: [{ id: "400", sequence_id: "400", sender_id: "alice-1", encoded_event: "b64-new" }],
        meta: { next_token: "p2" },
      },
      {
        data: [
          { id: "200", sequence_id: "200", sender_id: "alice-1", encoded_event: "b64-old" },
          { id: "100", sequence_id: "100", sender_id: "alice-1", encoded_event: "b64-older" },
        ],
      },
    );
    const pulled = await service.pullNew(GROUP, "250", 1);
    expect(pulled.events.map((event) => event.id)).toEqual(["400"]);
    expect(cipher.texts).toEqual([]);
    expect(pulled.events.map((event) => event.text)).toEqual(["!help"]);
  });

  it("does not replay history when the watermark event was deleted", async () => {
    const { http, cipher, poller, store } = setup();
    store.setWatermark(`chat_events:${GROUP}`, "250");
    http.pages.push({
      data: [
        { id: "300", sequence_id: "300", sender_id: "alice-1", encoded_event: "b64-new" },
        { id: "200", sequence_id: "200", sender_id: "alice-1", encoded_event: "b64-old" },
        { id: "100", sequence_id: "100", sender_id: "alice-1", encoded_event: "b64-older" },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual(["someone CHAT_HELP_OK"]);
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("300");
  });

  it("keeps a delete tombstone from walking into older history", () => {
    const pages: RawChatEventsPage[] = [
      {
        data: [
          { id: "260", sequence_id: "260", encoded_event: "b64-delete" },
          { id: "200", sequence_id: "200", encoded_event: "b64-old" },
          { id: "100", sequence_id: "100", encoded_event: "b64-older" },
        ],
      },
    ];
    expect(rawEventsAfterWatermark(pages, "250").map((event) => event.id)).toEqual(["260"]);
  });

  it("reseeds a missing watermark on startup without processing older events", async () => {
    const { http, cipher, poller, store } = setup();
    store.setWatermark(`chat_events:${GROUP}`, "900");
    http.pages.push({
      data: [
        { id: "300", sequence_id: "300", sender_id: "alice-1", encoded_event: "b64-new" },
        { id: "200", sequence_id: "200", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual([]);
    expect(http.sends).toHaveLength(0);
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("300");
  });
});
