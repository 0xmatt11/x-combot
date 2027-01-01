import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { parseChatConversationIds } from "../src/chat/ids.js";
import { chatEventToDm, cipherReplayKey } from "../src/chat/normalize.js";
import { ChatActivityIntake } from "../src/chat/activity.js";
import { chatListenPolicy } from "../src/chat/listen.js";
import { ChatPoller } from "../src/chat/poller.js";
import {
  ChatService,
  DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES,
} from "../src/chat/service.js";
import type {
  ChatCipher,
  ChatMediaAttachment,
  DecryptedEvent,
  EncryptMessageOptions,
  EncryptReplyOptions,
  LoadedChatIdentity,
  PublicKeyMaterial,
} from "../src/chat/cipher.js";
import type { ChatHttp, RawChatConversationsPage, RawChatEventsPage } from "../src/chat/http.js";
import {
  memberIdsFromConversation,
  normalizePublicKeys,
  publicKeyRegistrationBody,
  sendMessageBody,
} from "../src/chat/wire.js";
import { nextPollDelayMs } from "../src/poller.js";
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
  readonly replies: { conversationId: string; text: string; options?: EncryptReplyOptions }[] = [];
  readonly deleted: string[][] = [];
  readonly batches: string[][] = [];
  readonly wrapped: PublicKeyMaterial[] = [];
  readonly events = new Map<string, DecryptedEvent>();
  conversationKeys: { keys: Record<string, Uint8Array>; latestVersion: string | null } | undefined;
  identity: LoadedChatIdentity | undefined;
  signingKeySets = 0;

  setSigningKeys(): void {
    this.signingKeySets += 1;
  }

  verifyKeyBinding(): boolean {
    return true;
  }

  matchesRegisteredKey(publicKey: string): boolean {
    return publicKey === this.identity?.publicKey;
  }

  loadedIdentity(): LoadedChatIdentity | undefined {
    return this.identity;
  }

  decryptEvents(eventsB64: string[]) {
    this.batches.push([...eventsB64]);
    const messages = [];
    const errors: Record<string, string> = {};
    for (const b64 of eventsB64) {
      const event = this.events.get(b64);
      if (event) messages.push({ event, originalB64: b64 });
      else errors[b64] = "Conversation key version 1790176607769 is not in available versions";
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
    this.replies.push({ conversationId, text, options });
    return this.encryptMessage(conversationId, text, options);
  }

  encryptStream(plaintext: Uint8Array, _conversationKey: Uint8Array) {
    return plaintext;
  }

  prepareMessageDelete(_conversationId: string, sequenceIds: string[]) {
    this.deleted.push(sequenceIds);
    return {
      messageId: "del-1",
      encodedMessageEventDetail: "detail",
      signature: "sig",
      signatureVersion: "7",
      publicKeyVersion: "1",
      signaturePayload: "payload",
    };
  }

  prepareConversationKeyChange(params: { conversationId: string; publicKeys: PublicKeyMaterial[] }) {
    this.wrapped.push(...params.publicKeys);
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
  inboxPages: RawChatConversationsPage[] = [];
  inboxCalls = 0;
  inboxError: unknown;
  sends: Record<string, string>[] = [];
  deletes: Record<string, unknown>[] = [];
  failNext: unknown;
  gets = 0;
  keyGets: string[] = [];
  keyError: unknown;
  keysByUser = new Map<string, ReturnType<FakeHttp["defaultKeys"]>>();
  postedKeys: unknown[] = [];
  memberIds = ["alice-1"];

  async listConversations(): Promise<RawChatConversationsPage> {
    this.inboxCalls += 1;
    if (this.inboxError) {
      const error = this.inboxError;
      this.inboxError = undefined;
      throw error;
    }
    return this.inboxPages.shift() ?? { data: [] };
  }

  async getConversationEvents(): Promise<RawChatEventsPage> {
    this.gets += 1;
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    return this.pages.shift() ?? { data: [] };
  }

  async getMemberIds(): Promise<string[]> {
    return this.memberIds;
  }

  defaultKeys(userId: string) {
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

  async getUserPublicKeys(userId: string) {
    this.keyGets.push(userId);
    if (this.keyError) {
      const error = this.keyError;
      this.keyError = undefined;
      throw error;
    }
    return this.keysByUser.get(userId) ?? this.defaultKeys(userId);
  }

  async sendChatMessage(_conversationId: string, body: Record<string, string>) {
    this.sends.push(body);
    return { messageId: body.message_id ?? "" };
  }

  async deleteChatMessages(_conversationId: string, body: Record<string, unknown>) {
    this.deletes.push(body);
    return { deleted: true };
  }

  async addConversationKeys(_conversationId: string, body: Record<string, unknown>): Promise<void> {
    this.postedKeys.push(body);
  }

  async addUserPublicKey(): Promise<{ version?: string }> {
    return { version: "1" };
  }

  async uploadChatMedia(_conversationId: string, ciphertext: Uint8Array) {
    return `media-hash-${ciphertext.byteLength}`;
  }
}

describe("Chat ids and wire shapes", () => {
  it("accepts g… ids and rejects classic group snowflakes", () => {
    expect(parseChatConversationIds(undefined)).toEqual([]);
    expect(parseChatConversationIds(` ${GROUP}, g1 `)).toEqual([GROUP, "g1"]);
    expect(() => parseChatConversationIds("1578398451921985538")).toThrow(/g plus digits/);
  });

  it("normalizes snake_case public keys and registration bodies", () => {
    const keys = normalizePublicKeys(
      {
        data: [
          {
            public_key: "ID",
            signing_public_key: "SIGN",
            identity_public_key_signature: "BIND",
            public_key_version: 7,
            juicebox_config: { token_map: [] },
          },
        ],
      },
      "bot",
    );
    expect(keys[0]).toMatchObject({
      userId: "bot",
      publicKey: "ID",
      signingPublicKey: "SIGN",
      publicKeyVersion: "7",
    });
    const body = publicKeyRegistrationBody({
      publicKey: {
        publicKey: "ID",
        signingPublicKey: "SIGN",
        identityPublicKeySignature: "BIND",
        registrationMethod: "custom",
      },
      version: 9,
      generateVersion: true,
    });
    expect(body.version).toBe("9");
    expect(body.public_key.public_key).toBe("ID");
    expect(body.generate_version).toBe(true);
  });

  it("accepts a version field and a nested public_key object", () => {
    const keys = normalizePublicKeys(
      {
        data: [
          {
            version: "1790180984855",
            public_key: {
              public_key: "ID",
              signing_public_key: "SIGN",
              identity_public_key_signature: "BIND",
            },
          },
        ],
      },
      "bot",
    );
    expect(keys[0]?.publicKeyVersion).toBe("1790180984855");
    expect(keys[0]?.publicKey).toBe("ID");
    expect(keys[0]?.signingPublicKey).toBe("SIGN");
  });

  it("reads member ids from a conversation payload", () => {
    expect(
      memberIdsFromConversation({
        data: { member_ids: ["1", "2"], admin_ids: ["2"] },
      }),
    ).toEqual(["1", "2"]);
  });

  it("prefers the events-list sequence id over the decrypted payload sequence", () => {
    const message = chatEventToDm(
      GROUP,
      { id: "evt-env", sender_id: "alice-1", sequence_id: "4242" },
      {
        type: "message",
        sequenceId: "payload-seq",
        content: { contentType: "text", text: "hello" },
      },
    );
    expect(message?.sequenceId).toBe("4242");
    expect(message?.rawSequenceId).toBe("4242");
    expect(message?.aliasIds).toContain("payload-seq");
  });

  it("maps decrypted text and member adds onto the DM event shape", () => {
    const message = chatEventToDm(
      GROUP,
      { id: "evt-9", sender_id: "alice-1", encoded_event: "b64" },
      {
        type: "message",
        sequenceId: "55",
        content: { contentType: "text", text: "!help @miladybot" },
      },
    );
    expect(message).toMatchObject({
      id: "evt-9",
      eventType: "MessageCreate",
      text: "!help @miladybot",
      sequenceId: "55",
      conversationId: GROUP,
      mentions: [{ username: "miladybot" }],
      encodedEvent: "b64",
    });

    const join = chatEventToDm(
      GROUP,
      { id: "evt-join" },
      { type: "groupChange", changeType: "membersAdded", memberIds: ["new-1"] },
    );
    expect(join?.eventType).toBe("ParticipantsJoin");
    expect(join?.participantIds).toEqual(["new-1"]);

    const left = chatEventToDm(
      GROUP,
      { id: "evt-left", sequence_id: "77" },
      {
        type: "groupChange",
        changeType: "membersRemoved",
        memberIds: ["alice-1", "bob-2"],
        sequenceId: "77",
        senderId: "owner-1",
      },
    );
    expect(left).toMatchObject({
      id: "evt-left",
      eventType: "ParticipantsLeave",
      participantIds: ["alice-1", "bob-2"],
      sequenceId: "77",
      senderId: "owner-1",
    });

    const wasmLeft = chatEventToDm(
      GROUP,
      { id: "evt-wasm-left", sequence_id: "78" },
      {
        type: "groupChange",
        sequenceId: "78",
        senderId: "owner-1",
        change: {
          change_type: "membersRemoved",
          member_ids: ["alice-1"],
          current_member_ids: ["owner-1"],
        },
      },
    );
    expect(wasmLeft).toMatchObject({
      id: "evt-wasm-left",
      eventType: "ParticipantsLeave",
      participantIds: ["alice-1"],
      sequenceId: "78",
      senderId: "owner-1",
    });

    const wasmJoin = chatEventToDm(
      GROUP,
      { id: "evt-wasm-join" },
      {
        type: "groupChange",
        change: {
          change_type: "membersAdded",
          member_ids: ["new-1"],
          current_member_ids: ["new-1", "alice-1"],
        },
      },
    );
    expect(wasmJoin?.eventType).toBe("ParticipantsJoin");
    expect(wasmJoin?.participantIds).toEqual(["new-1"]);

    expect(
      chatEventToDm(
        GROUP,
        { id: "evt-wasm-admin" },
        {
          type: "groupChange",
          change: { change_type: "adminsRemoved", admin_ids: ["alice-1"], member_ids: ["alice-1"] },
        },
      ),
    ).toBeUndefined();

    const aliased = chatEventToDm(
      GROUP,
      { id: "activity-uuid", encoded_event: "b64-help", sender_id: "alice-1" },
      {
        type: "message",
        id: "msg-help",
        sequenceId: "55",
        content: { contentType: "text", text: "!help" },
      },
    );
    expect(aliased?.id).toBe("activity-uuid");
    expect(aliased?.aliasIds).toEqual(["msg-help", cipherReplayKey("b64-help")]);

    expect(
      chatEventToDm(
        GROUP,
        { id: "evt-admin" },
        { type: "groupChange", changeType: "adminsRemoved", memberIds: ["alice-1"] },
      ),
    ).toBeUndefined();
    expect(
      chatEventToDm(GROUP, { id: "evt-k" }, { type: "keyChange" }),
    ).toBeUndefined();
    expect(
      chatEventToDm(GROUP, { id: "evt-acct" }, { type: "memberDeleted", memberIds: ["alice-1"] }),
    ).toBeUndefined();
  });

  it("reads a validated reply sender and drops an untrusted preview", () => {
    const valid = chatEventToDm(
      GROUP,
      { id: "evt-reply", sender_id: "admin-1" },
      {
        type: "message",
        senderId: "admin-1",
        replyPreviewValidation: "valid",
        content: {
          contentType: "text",
          text: "/warn",
          replyingToPreview: { senderId: "u-bob" },
        },
      },
    );
    expect(valid?.replyToSenderId).toBe("u-bob");
    expect(valid?.senderId).toBe("admin-1");
    expect(valid?.replyTo).toEqual({
      senderId: "u-bob",
      sequenceId: undefined,
      eventId: undefined,
      verified: true,
    });

    const wasmShape = chatEventToDm(
      GROUP,
      { id: "evt-wasm" },
      {
        type: "message",
        replyPreviewValidation: "Valid",
        content: {
          content_type: "text",
          text: "!kick",
          replying_to_preview: { sender_id: "u-carol" },
        },
      },
    );
    expect(wasmShape?.replyToSenderId).toBe("u-carol");
    expect(wasmShape?.replyTo?.verified).toBe(true);
    expect(wasmShape?.replyTo?.senderId).toBe("u-carol");

    const forged = chatEventToDm(
      GROUP,
      { id: "evt-forged" },
      {
        type: "message",
        replyPreviewValidation: "invalid",
        content: {
          contentType: "text",
          text: "/warn",
          replyingToPreview: { senderId: "u-bob" },
        },
      },
    );
    expect(forged?.text).toBe("/warn");
    expect(forged?.replyToSenderId).toBeUndefined();
    expect(forged?.replyTo?.verified).toBe(false);
    expect(forged?.replyTo?.senderId).toBe("u-bob");

    const unsigned = chatEventToDm(
      GROUP,
      { id: "evt-unsigned" },
      {
        type: "message",
        content: {
          contentType: "text",
          text: "/kick",
          replyingToPreview: { senderId: "u-bob" },
        },
      },
    );
    expect(unsigned?.replyToSenderId).toBeUndefined();
    expect(unsigned?.replyTo?.verified).toBe(false);

    const numeric = chatEventToDm(
      GROUP,
      { id: "evt-num" },
      {
        type: "message",
        replyPreviewValidation: "valid",
        content: {
          contentType: "text",
          text: "/warn",
          replyingToPreview: { senderId: 1578398451921985538 as unknown as string },
        },
      },
    );
    expect(numeric?.replyToSenderId).toBeUndefined();
    expect(numeric?.replyTo).toBeUndefined();

    const reply = chatEventToDm(
      GROUP,
      { id: "evt-plus", sender_id: "alice-1" },
      {
        type: "message",
        sequenceId: "56",
        replyPreviewValidation: "valid",
        content: {
          contentType: "text",
          text: "+",
          replyingToPreview: {
            senderId: "bob-1",
            replyingToMessageSequenceId: "55",
            replyingToMessageId: "evt-9",
          },
        },
      },
    );
    expect(reply?.replyToSenderId).toBe("bob-1");
    expect(reply?.replyTo).toEqual({
      senderId: "bob-1",
      sequenceId: "55",
      eventId: "evt-9",
      verified: true,
    });

    const spoof = chatEventToDm(
      GROUP,
      { id: "evt-spoof" },
      {
        type: "message",
        replyPreviewValidation: "invalid",
        content: {
          contentType: "text",
          text: "+",
          replying_to_preview: {
            sender_id: "victim",
            replying_to_message_sequence_id: "9",
          },
        },
      },
    );
    expect(spoof?.replyToSenderId).toBeUndefined();
    expect(spoof?.replyTo?.verified).toBe(false);
    expect(spoof?.replyTo?.senderId).toBe("victim");
    expect(spoof?.replyTo?.sequenceId).toBe("9");
  });

  it("maps a reaction add for XP and does not treat it as a command", () => {
    const reaction = chatEventToDm(
      GROUP,
      { id: "evt-react", sender_id: "alice-1" },
      {
        type: "message",
        sequenceId: "70",
        content: {
          contentType: "reaction",
          emoji: "🔥",
          targetMessageId: "55",
        },
      },
    );
    expect(reaction).toMatchObject({
      eventType: "ReactionAdd",
      senderId: "alice-1",
      reactionTargetSequenceId: "55",
      text: "🔥",
    });

    const disguised = chatEventToDm(GROUP, { id: "evt-react-cmd" }, {
      type: "message",
      content: { content_type: "reaction", text: "!warn" },
    });
    expect(disguised?.eventType).toBe("ReactionAdd");
    expect(disguised?.text).toBeUndefined();

    expect(
      chatEventToDm(
        GROUP,
        { id: "evt-unreact" },
        {
          type: "message",
          content: { contentType: "reactionRemoved", targetMessageId: "55", emoji: "🔥" },
        },
      ),
    ).toBeUndefined();
  });
});

describe("Chat transport into the moderation engine", () => {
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
    cipher.events.set("b64-old", {
      type: "message",
      sequenceId: "10",
      senderId: "alice-1",
      content: { contentType: "text", text: "history" },
    });
    cipher.events.set("b64-help", {
      type: "message",
      sequenceId: "55",
      senderId: "alice-1",
      content: { contentType: "text", text: "!help" },
    });
    const service = new ChatService(http, cipher, store);
    const dm = new MockXClient({ id: "bot-1", username: "miladybot" });
    const routed = new RoutedXClient(dm, service);
    const engine = new ModerationEngine(store, routed, runtime());
    const poller = new ChatPoller(service, store, engine, 12_000, [GROUP], 50);
    return { store, http, cipher, service, dm, poller };
  }

  it("reports decryptIncomplete when one events-list ciphertext fails", async () => {
    const { http, service } = setup();
    http.pages.push({
      data: [
        { id: "evt-ok", sender_id: "alice-1", encoded_event: "b64-old" },
        { id: "evt-locked", sender_id: "alice-1", encoded_event: "b64-missing" },
      ],
    });
    const incomplete = await service.listHistory({ conversationId: GROUP });
    expect(incomplete.decryptIncomplete).toBe(true);
    expect(incomplete.events.map((event) => event.id)).toContain("evt-ok");
    expect(incomplete.events.map((event) => event.id)).not.toContain("evt-locked");

    http.pages.push({
      data: [{ id: "evt-ok", sender_id: "alice-1", encoded_event: "b64-old" }],
    });
    const complete = await service.listHistory({ conversationId: GROUP });
    expect(complete.decryptIncomplete).toBeUndefined();
    expect(complete.events.map((event) => event.id)).toEqual(["evt-ok"]);
  });

  it("seeds a watermark without replaying, then answers !help through Chat send", async () => {
    const { http, cipher, dm, poller } = setup();
    http.pages.push({
      data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }],
    });
    await poller.pollOnce();
    expect(http.sends).toHaveLength(0);
    expect(dm.sent).toHaveLength(0);

    http.pages.push({
      data: [
        {
          id: "evt-2",
          sender_id: "alice-1",
          encoded_event: "b64-help",
          conversation_token: "tok",
        },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
      meta: { conversation_key_events: ["key-change"] },
    });
    await poller.pollOnce();

    expect(cipher.texts).toEqual(["someone CHAT_HELP_OK"]);
    expect(http.sends).toHaveLength(1);
    expect(http.sends[0]).toMatchObject({
      encoded_message_create_event: "enc:someone CHAT_HELP_OK",
      encoded_message_event_signature: "sig",
      conversation_token: "tok",
    });
    expect(dm.sent).toHaveLength(0);
    expect(sendMessageBody({
      messageId: "mid-1",
      encryptedContent: "enc:CHAT_HELP_OK",
      encodedEventSignature: "sig",
    }, "tok").conversation_token).toBe("tok");
    const helpBatch = cipher.batches.at(-1) ?? [];
    expect(helpBatch).toContain("b64-help");
    expect(helpBatch).not.toContain("b64-old");
  });

  it("posts one leave line when Activity and the poll both deliver membersRemoved", async () => {
    const { http, cipher, dm, poller, service, store } = setup();
    dm.addUser({ id: "alice-1", username: "alice", name: "Alice" });
    cipher.events.set("b64-left", {
      type: "groupChange",
      changeType: "membersRemoved",
      memberIds: ["alice-1"],
      sequenceId: "77",
      id: "msg-leave",
      senderId: "owner-1",
    });
    http.pages.push({ data: [] });
    await poller.pollOnce();

    const engine = new ModerationEngine(store, new RoutedXClient(dm, service), runtime());
    const intake = new ChatActivityIntake(service, engine, chatListenPolicy({ allowIds: [GROUP] }));
    await intake.handle({
      data: {
        event_type: "chat.received",
        event_uuid: "activity-1",
        payload: {
          id: "activity-1",
          sender_id: "owner-1",
          conversation_id: GROUP,
          encoded_event: "b64-left",
          sequence_id: "77",
        },
      },
    });
    expect(cipher.texts).toEqual(["@alice has left"]);
    expect(dm.sent).toHaveLength(0);

    http.pages.push({
      data: [
        {
          id: "msg-leave",
          sender_id: "owner-1",
          encoded_event: "b64-left",
          sequence_id: "77",
          conversation_id: GROUP,
        },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual(["@alice has left"]);
  });

  it("announces a WASM membersRemoved once and skips the bot", async () => {
    const { http, cipher, dm, poller, service, store } = setup();
    dm.addUser({ id: "alice-1", username: "alice", name: "Alice" });
    cipher.events.set("b64-wasm-left", {
      type: "groupChange",
      sequenceId: "90",
      senderId: "owner-1",
      id: "msg-wasm-left",
      change: {
        change_type: "membersRemoved",
        member_ids: ["alice-1", "bot-1"],
      },
    });
    http.pages.push({ data: [] });
    await poller.pollOnce();

    const engine = new ModerationEngine(store, new RoutedXClient(dm, service), runtime());
    const intake = new ChatActivityIntake(service, engine, chatListenPolicy({ allowIds: [GROUP] }));
    await intake.handle({
      data: {
        event_type: "chat.received",
        event_uuid: "activity-wasm-left",
        payload: {
          id: "activity-wasm-left",
          sender_id: "owner-1",
          conversation_id: GROUP,
          encoded_event: "b64-wasm-left",
          sequence_id: "90",
        },
      },
    });
    expect(cipher.texts).toEqual(["@alice has left"]);
    expect(dm.sent).toHaveLength(0);

    http.pages.push({
      data: [
        {
          id: "msg-wasm-left",
          sender_id: "owner-1",
          encoded_event: "b64-wasm-left",
          sequence_id: "90",
          conversation_id: GROUP,
        },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual(["@alice has left"]);
  });

  it("runs !dice once when Activity and the catch-up poll use different ids", async () => {
    const { http, cipher, poller, service, store, dm } = setup();
    cipher.events.set("b64-dice", {
      type: "message",
      id: "msg-dice",
      sequenceId: "88",
      senderId: "alice-1",
      content: { contentType: "text", text: "!dice" },
    });
    http.pages.push({ data: [] });
    await poller.pollOnce();

    const engine = new ModerationEngine(store, new RoutedXClient(dm, service), runtime());
    const intake = new ChatActivityIntake(service, engine, chatListenPolicy({ allowIds: [GROUP] }));
    await intake.handle({
      data: {
        event_type: "chat.received",
        event_uuid: "activity-dice",
        payload: {
          id: "activity-dice",
          sender_id: "alice-1",
          conversation_id: GROUP,
          encoded_event: "b64-dice",
          sequence_id: "88",
        },
      },
    });
    expect(cipher.texts).toHaveLength(1);
    expect(cipher.texts[0]).toMatch(/rolled/);
    const rolled = cipher.texts[0];

    http.pages.push({
      data: [
        {
          id: "msg-dice",
          sender_id: "alice-1",
          encoded_event: "b64-dice",
          sequence_id: "88",
          conversation_id: GROUP,
        },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual([rolled]);

    cipher.events.set("b64-help-2", {
      type: "message",
      id: "msg-help-2",
      sequenceId: "89",
      senderId: "alice-1",
      content: { contentType: "text", text: "!help" },
    });
    http.pages.push({
      data: [
        {
          id: "msg-help-2",
          sender_id: "alice-1",
          encoded_event: "b64-help-2",
          sequence_id: "89",
          conversation_id: GROUP,
        },
        {
          id: "msg-dice",
          sender_id: "alice-1",
          encoded_event: "b64-dice",
          sequence_id: "88",
          conversation_id: GROUP,
        },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual([rolled, "someone CHAT_HELP_OK"]);
  });

  it("does not rerun a command already indexed under another id for that sequence", async () => {
    const { http, cipher, poller, store } = setup();
    http.pages.push({
      data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }],
    });
    await poller.pollOnce();
    store.markProcessed("activity-help");
    store.rememberChatMessage("activity-help", GROUP, "55");

    http.pages.push({
      data: [
        {
          id: "evt-2",
          sender_id: "alice-1",
          encoded_event: "b64-help",
          conversation_id: GROUP,
        },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual([]);
  });

  it("does not advance the watermark when decrypt fails", async () => {
    const { http, cipher, poller, store } = setup();
    http.pages.push({
      data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }],
      meta: { conversation_key_events: ["key-old"] },
    });
    await poller.pollOnce();
    expect(cipher.batches).toEqual([]);
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("evt-1");

    http.pages.push({
      data: [
        { id: "evt-dead", sender_id: "alice-1", encoded_event: "b64-dead" },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
      meta: { conversation_key_events: ["key-old"] },
    });
    await poller.pollOnce();
    expect(cipher.batches[0]).toEqual(["key-old", "b64-dead"]);
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("evt-1");
    expect(cipher.texts).toEqual([]);

    http.pages.push({
      data: [
        { id: "evt-2", sender_id: "alice-1", encoded_event: "b64-help" },
        { id: "evt-dead", sender_id: "alice-1", encoded_event: "b64-dead" },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
    });
    await poller.pollOnce();
    expect(cipher.batches[1]).toEqual(["b64-help", "b64-dead"]);
    expect(cipher.texts).toEqual(["someone CHAT_HELP_OK"]);
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("evt-1");

    cipher.events.set("b64-dead", {
      type: "message",
      sequenceId: "40",
      senderId: "alice-1",
      content: { contentType: "text", text: "now-open" },
    });
    cipher.events.set("key-old", { type: "keyChange" });
    http.pages.push({
      data: [
        { id: "evt-2", sender_id: "alice-1", encoded_event: "b64-help" },
        { id: "evt-dead", sender_id: "alice-1", encoded_event: "b64-dead" },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
      meta: { conversation_key_events: ["key-old"] },
    });
    await poller.pollOnce();
    expect(cipher.batches[2]?.[0]).toBe("key-old");
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("evt-2");
  });

  it("advances a watermark that has fallen off the latest pages", async () => {
    const { http, cipher, poller, store } = setup();
    store.setWatermark(`chat_events:${GROUP}`, "evt-ancient");
    http.pages.push({
      data: [{ id: "evt-9", sender_id: "alice-1", encoded_event: "b64-help" }],
    });
    await poller.pollOnce();
    expect(store.getWatermark(`chat_events:${GROUP}`)).toBe("evt-9");
    expect(cipher.texts).toEqual([]);
    expect(http.sends).toHaveLength(0);
    expect(http.pages).toHaveLength(0);

    http.pages.push({
      data: [{ id: "evt-9", sender_id: "alice-1", encoded_event: "b64-help" }],
    });
    await poller.pollOnce();
    expect(http.pages).toHaveLength(0);
  });

  it("deletes with the decrypted sequence id", async () => {
    const { http, service, poller } = setup();
    http.pages.push({
      data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }],
    });
    await poller.pollOnce();
    http.pages.push({
      data: [
        { id: "evt-2", sender_id: "alice-1", encoded_event: "b64-help" },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
    });
    await poller.pollOnce();

    const result = await service.deleteEvent("evt-2", { conversationId: GROUP });
    expect(result.deleted).toBe(true);
    expect(http.deletes[0]).toMatchObject({
      sequence_ids: ["55"],
      delete_message_action: "delete_for_all",
    });
  });

  it("backs off the Chat poll on 429 the same way as the DM poller", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { http, poller } = setup();
    const error = Object.assign(new Error("Rate limited; retry after 60000ms"), {
      status: 429,
      retryAfterMs: 60_000,
    });
    http.failNext = error;
    await poller.tick();
    expect(nextPollDelayMs(12_000, error)).toBe(60_000);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(http.pages).toHaveLength(0);
    http.pages.push({ data: [] });
    await vi.advanceTimersByTimeAsync(48_000);
    expect(http.failNext).toBeUndefined();
    poller.stop();
    vi.useRealTimers();
  });

  it("stretches idle Chat polls and returns to the base interval after a new event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    const http = new FakeHttp();
    const cipher = new FakeCipher();
    cipher.events.set("b64-help", {
      type: "message",
      sequenceId: "55",
      senderId: "alice-1",
      content: { contentType: "text", text: "!help" },
    });
    const service = new ChatService(http, cipher, store);
    const engine = new ModerationEngine(
      store,
      new RoutedXClient(new MockXClient({ id: "bot-1", username: "miladybot" }), service),
      runtime(),
    );
    const poller = new ChatPoller(service, store, engine, 12_000, [GROUP], 50, 48_000);

    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await poller.tick();
    expect(http.gets).toBe(1);

    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(http.gets).toBe(2);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(http.gets).toBe(2);
    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(http.gets).toBe(3);

    http.pages.push({
      data: [
        { id: "evt-2", sender_id: "alice-1", encoded_event: "b64-help" },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
    });
    await vi.advanceTimersByTimeAsync(48_000);
    expect(http.gets).toBe(4);
    expect(cipher.texts).toEqual(["someone CHAT_HELP_OK"]);

    http.pages.push({ data: [] });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(http.gets).toBe(5);
    poller.stop();
    vi.useRealTimers();
  });

  it("does not cache an empty signing-key list when public_keys returns 429", async () => {
    const { http, cipher, service } = setup();
    http.keyError = Object.assign(new Error("Rate limited"), { status: 429, retryAfterMs: 40 });
    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await expect(service.pullNew(GROUP, "empty", 10)).rejects.toThrow(/Rate limited/);
    expect(cipher.signingKeySets).toBe(0);
    expect(http.keyGets).toEqual(["alice-1"]);
    const blocked = service.publicKeyHealth();
    expect(blocked.cachedUsers).toBe(0);
    expect(blocked.signingKeys).toBe(0);
    expect(blocked.backoffMs).toBeGreaterThan(0);
    expect(blocked.backoffMs).toBeLessThanOrEqual(40);

    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await expect(service.pullNew(GROUP, "empty", 10)).rejects.toThrow(/backoff/);
    expect(http.keyGets).toEqual(["alice-1"]);

    await new Promise((resolve) => setTimeout(resolve, 50));
    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await service.pullNew(GROUP, "empty", 10);
    expect(cipher.signingKeySets).toBe(1);
    expect(http.keyGets).toEqual(["alice-1", "alice-1"]);
    const ready = service.publicKeyHealth();
    expect(ready.backoffMs).toBe(0);
    expect(ready.cachedUsers).toBe(1);
    expect(ready.signingKeys).toBeGreaterThan(0);
  });

  it("wraps the loaded identity and refuses a newer account key without --force", async () => {
    const { http, cipher, service } = setup();
    cipher.identity = { userId: "bot-1", version: "1790180984855", publicKey: "FILE_SPKI" };
    http.memberIds = ["bot-1", "alice-1"];
    http.keysByUser.set("bot-1", [
      {
        userId: "bot-1",
        publicKeyVersion: "1790180984855",
        publicKey: "FILE_SPKI",
        signingPublicKey: "file-sign",
        identityPublicKeySignature: "bind-file",
      },
      {
        userId: "bot-1",
        publicKeyVersion: "1790182715573",
        publicKey: "BROWSER_SPKI",
        signingPublicKey: "browser-sign",
        identityPublicKeySignature: "bind-browser",
      },
    ]);
    http.keysByUser.set("alice-1", [
      {
        userId: "alice-1",
        publicKeyVersion: "7",
        publicKey: "ALICE",
        signingPublicKey: "alice-sign",
        identityPublicKeySignature: "bind-alice",
      },
    ]);

    await expect(service.rotateConversationKey(GROUP)).rejects.toThrow(/1790180984855/);
    expect(http.postedKeys).toHaveLength(0);
    expect(cipher.wrapped).toHaveLength(0);

    await service.rotateConversationKey(GROUP, { force: true });
    expect(cipher.wrapped.map((key) => `${key.userId}:${key.keyVersion}`)).toEqual([
      "bot-1:1790180984855",
      "alice-1:7",
    ]);
    expect(cipher.wrapped.some((key) => key.keyVersion === "1790182715573")).toBe(false);
    expect(http.postedKeys).toHaveLength(1);
  });
});

describe("ChatService.sendImage", () => {
  function page(encoded: string): RawChatEventsPage {
    return { data: [{ id: encoded, encoded_event: encoded, sender_id: "alice-1" }] };
  }

  it("encrypts bytes, uploads chat media, and omits media_type on the inline attachment", async () => {
    const cipher = new FakeCipher();
    const key = new Uint8Array(32).fill(7);
    cipher.events.set("blob-99", { type: "message", id: "e1", content: { text: "hi" } });
    cipher.conversationKeys = { keys: { "99": key }, latestVersion: "99" };
    const http = new FakeHttp();
    http.pages.push(page("blob-99"));
    const uploads: Uint8Array[] = [];
    http.uploadChatMedia = async (_id, ciphertext) => {
      uploads.push(Uint8Array.from(ciphertext));
      return "hash-inline";
    };
    const encrypted: { conversationId: string; text: string; options?: EncryptMessageOptions }[] = [];
    const streamed: Uint8Array[] = [];
    cipher.encryptStream = (plaintext, conversationKey) => {
      streamed.push(Uint8Array.from(conversationKey));
      return plaintext;
    };
    cipher.encryptMessage = (conversationId, text, options) => {
      encrypted.push({ conversationId, text, options });
      return {
        messageId: "mid-img",
        encryptedContent: "enc:",
        encodedEventSignature: "sig",
      };
    };
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    await service.listHistory({ conversationId: "g1" });

    const bytes = Uint8Array.from([1, 2, 3, 4]);
    const result = await service.sendImage("g1", {
      url: "https://cdn.example/a.jpg",
      bytes,
      mimeType: "image/png",
    });
    store.close();

    expect(uploads).toHaveLength(1);
    expect(Array.from(uploads[0]!)).toEqual(Array.from(bytes));
    expect(Array.from(streamed[0]!)).toEqual(Array.from(key));
    expect(encrypted).toHaveLength(1);
    expect(encrypted[0]).toMatchObject({ conversationId: "g1", text: "" });
    expect(encrypted[0]?.text).not.toMatch(/18\+/);
    const attachment = encrypted[0]?.options?.attachments?.[0] as ChatMediaAttachment;
    expect(attachment.mediaHashKey).toBe("hash-inline");
    expect(attachment.filename).toBe("image.png");
    expect(attachment.filesizeBytes).toBe(4);
    expect(attachment.width).toBe(1024);
    expect(attachment.height).toBe(1024);
    expect(attachment.mediaType).toBeUndefined();
    expect(encrypted[0]?.options?.conversationKeyVersion).toBe("99");
    expect(http.sends).toHaveLength(1);
    expect(http.sends[0]?.encoded_message_create_event).toBe("enc:");
    expect(result).toEqual({ dmEventId: "mid-img", dmConversationId: "g1" });
    expect(JSON.stringify(encrypted[0]?.options?.attachments)).not.toContain("media_type");
    expect(JSON.stringify(encrypted[0]?.options?.attachments)).not.toContain("mediaType");
  });

  it("replies to the command and mentions the requester on an adult photo", async () => {
    const cipher = new FakeCipher();
    const key = new Uint8Array(32).fill(7);
    cipher.events.set("blob-99", { type: "message", id: "e1", content: { text: "!boobs" } });
    cipher.conversationKeys = { keys: { "99": key }, latestVersion: "99" };
    const http = new FakeHttp();
    http.pages.push(page("blob-99"));
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    await service.listHistory({ conversationId: "g1" });
    await service.sendImage("g1", {
      url: "https://cdn.example/a.jpg",
      bytes: Uint8Array.from([1, 2, 3, 4]),
      mimeType: "image/jpeg",
      caption: {
        text: "@alice",
        mention: { username: "alice", start: 0, end: 6 },
        replyTo: {
          sequenceId: "55",
          senderId: "alice-1",
          previewText: "!boobs",
          rawEvent: "blob-cmd",
        },
      },
    });
    store.close();
    expect(cipher.replies).toHaveLength(1);
    expect(cipher.replies[0]).toMatchObject({
      conversationId: "g1",
      text: "@alice",
      options: {
        entities: [[0, 6, "mention"]],
        replyToSequenceId: "55",
        replyToSenderId: "alice-1",
        replyToText: "!boobs",
        replyToEvent: "blob-cmd",
      },
    });
    expect(cipher.replies[0]?.text).not.toMatch(/18\+/);
    expect(JSON.stringify(cipher.replies[0]?.options?.attachments)).not.toContain("media_type");
  });

  it("does not replace a newer conversation key with an older decrypt", async () => {
    const cipher = new FakeCipher();
    cipher.events.set("new", { type: "message", id: "new" });
    cipher.events.set("old", { type: "message", id: "old" });
    const older = new Uint8Array(32).fill(1);
    const newer = new Uint8Array(32).fill(2);
    const http = new FakeHttp();
    http.pages.push(page("new"), page("old"));
    const versions: string[] = [];
    cipher.encryptMessage = (_conversationId, _text, options) => {
      versions.push(options?.conversationKeyVersion ?? "");
      return { messageId: "m", encryptedContent: "e", encodedEventSignature: "s" };
    };
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    cipher.conversationKeys = { keys: { "2": newer }, latestVersion: "2" };
    await service.listHistory({ conversationId: "g1" });
    cipher.conversationKeys = { keys: { "1": older }, latestVersion: "1" };
    await service.listHistory({ conversationId: "g1" });
    await service.sendImage("g1", {
      url: "https://cdn.example/a.jpg",
      bytes: Uint8Array.from([9]),
      mimeType: "image/jpeg",
    });
    store.close();
    expect(versions).toEqual(["2"]);
  });

  it("throws before upload when no conversation key is cached", async () => {
    const cipher = new FakeCipher();
    const http = new FakeHttp();
    let uploads = 0;
    http.uploadChatMedia = async () => {
      uploads += 1;
      return "should-not-upload";
    };
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    await expect(
      service.sendImage("g1", {
        url: "https://cdn.example/a.jpg",
        bytes: Uint8Array.from([1]),
        mimeType: "image/jpeg",
      }),
    ).rejects.toThrow(/conversation key/);
    store.close();
    expect(uploads).toBe(0);
    expect(http.sends).toHaveLength(0);
  });

  it("uploads an mp4 with media_type 3 on the same Chat media path", async () => {
    const cipher = new FakeCipher();
    const key = new Uint8Array(32).fill(7);
    cipher.events.set("blob-99", { type: "message", id: "e1", content: { text: "hi" } });
    cipher.conversationKeys = { keys: { "99": key }, latestVersion: "99" };
    const http = new FakeHttp();
    http.pages.push(page("blob-99"));
    const uploads: Uint8Array[] = [];
    http.uploadChatMedia = async (_id, ciphertext) => {
      uploads.push(Uint8Array.from(ciphertext));
      return "hash-video";
    };
    const encrypted: { conversationId: string; text: string; options?: EncryptMessageOptions }[] = [];
    cipher.encryptStream = (plaintext) => plaintext;
    cipher.encryptMessage = (conversationId, text, options) => {
      encrypted.push({ conversationId, text, options });
      return {
        messageId: "mid-vid",
        encryptedContent: "enc:",
        encodedEventSignature: "sig",
      };
    };
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    await service.listHistory({ conversationId: "g1" });
    const bytes = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
    const result = await service.sendVideo("g1", {
      url: "https://vidgen.x.ai/clip.mp4",
      bytes,
      mimeType: "video/mp4",
      width: 1280,
      height: 720,
    });
    store.close();

    expect(uploads).toHaveLength(1);
    expect(Array.from(uploads[0]!)).toEqual(Array.from(bytes));
    expect(encrypted[0]).toMatchObject({ conversationId: "g1", text: "" });
    const attachment = encrypted[0]?.options?.attachments?.[0] as ChatMediaAttachment;
    expect(attachment.mediaHashKey).toBe("hash-video");
    expect(attachment.filename).toBe("video.mp4");
    expect(attachment.filesizeBytes).toBe(bytes.byteLength);
    expect(attachment.width).toBe(1280);
    expect(attachment.height).toBe(720);
    expect(attachment.mediaType).toBe(3);
    expect(result).toEqual({ dmEventId: "mid-vid", dmConversationId: "g1" });
  });

  it("uploads an mp3 with media_type 4 and duration_millis on the same Chat media path", async () => {
    const cipher = new FakeCipher();
    const key = new Uint8Array(32).fill(7);
    cipher.events.set("blob-99", { type: "message", id: "e1", content: { text: "hi" } });
    cipher.conversationKeys = { keys: { "99": key }, latestVersion: "99" };
    const http = new FakeHttp();
    http.pages.push(page("blob-99"));
    const uploads: Uint8Array[] = [];
    http.uploadChatMedia = async (_id, ciphertext) => {
      uploads.push(Uint8Array.from(ciphertext));
      return "hash-audio";
    };
    const encrypted: { conversationId: string; text: string; options?: EncryptMessageOptions }[] = [];
    cipher.encryptStream = (plaintext) => plaintext;
    cipher.encryptMessage = (conversationId, text, options) => {
      encrypted.push({ conversationId, text, options });
      return {
        messageId: "mid-aud",
        encryptedContent: "enc:",
        encodedEventSignature: "sig",
      };
    };
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    await service.listHistory({ conversationId: "g1" });
    const bytes = Uint8Array.from([0x49, 0x44, 0x33, 4]);
    const result = await service.sendAudio("g1", {
      bytes,
      mimeType: "audio/mpeg",
      durationMillis: 1250,
      voiceId: "eve",
    });
    store.close();

    expect(uploads).toHaveLength(1);
    expect(Array.from(uploads[0]!)).toEqual(Array.from(bytes));
    expect(encrypted[0]).toMatchObject({ conversationId: "g1", text: "" });
    const attachment = encrypted[0]?.options?.attachments?.[0] as ChatMediaAttachment;
    expect(attachment.mediaHashKey).toBe("hash-audio");
    expect(attachment.filename).toBe("voice.mp3");
    expect(attachment.filesizeBytes).toBe(bytes.byteLength);
    expect(attachment.mediaType).toBe(4);
    expect(attachment.durationMillis).toBe(1250);
    expect(attachment.width).toBe(1);
    expect(attachment.height).toBe(1);
    expect(result).toEqual({ dmEventId: "mid-aud", dmConversationId: "g1" });
  });
});

describe("Chat reply quote size", () => {
  const stores: Store[] = [];
  const tooLarge = (id: string) =>
    new Error(
      `X API POST /2/chat/conversations/${id}/messages -> 400: {"errors":[{"message":"Message is too large"}]}`,
    );

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CHAT_REPLY_EVENT_MAX_BYTES;
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function open() {
    const cipher = new FakeCipher();
    const http = new FakeHttp();
    const store = new Store(":memory:");
    stores.push(store);
    const service = new ChatService(http, cipher, store);
    return { cipher, http, service };
  }

  function quoteCaption(rawEvent: string) {
    return {
      text: "@alice",
      mention: { username: "alice" as const, start: 0, end: 6 },
      replyTo: {
        sequenceId: "55",
        senderId: "alice-1",
        previewText: "!blackjack stand",
        rawEvent,
      },
    };
  }

  it("keeps the default above the chat-xdk fixture message and its reply", () => {
    const vectors = JSON.parse(
      readFileSync(new URL("./fixtures/sdk_vectors.json", import.meta.url), "utf8"),
    ) as { event_message_b64: string; event_reply_valid_b64: string };
    expect(vectors.event_message_b64.length).toBe(428);
    expect(vectors.event_reply_valid_b64.length).toBe(980);
    expect(vectors.event_reply_valid_b64.length).toBeLessThan(DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES);
  });

  it("embeds a short raw event and drops one past the threshold, keeping the mention", async () => {
    const { cipher, service } = open();
    const hand = "FULL-HAND-RESULT";
    await service.sendText(GROUP, hand, quoteCaption("blob-stand"));
    expect(cipher.replies[0]).toMatchObject({
      text: hand,
      options: {
        entities: [[0, 6, "mention"]],
        replyToEvent: "blob-stand",
        replyToSequenceId: "55",
        replyToSenderId: "alice-1",
        replyToText: "!blackjack stand",
      },
    });

    cipher.replies.length = 0;
    const huge = "x".repeat(DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES + 1);
    await service.sendText(GROUP, hand, quoteCaption(huge));
    expect(cipher.replies[0]?.options?.replyToEvent).toBeUndefined();
    expect(cipher.replies[0]).toMatchObject({
      text: hand,
      options: {
        entities: [[0, 6, "mention"]],
        replyToSequenceId: "55",
        replyToSenderId: "alice-1",
        replyToText: "!blackjack stand",
      },
    });
  });

  it("honors CHAT_REPLY_EVENT_MAX_BYTES and ignores a non-integer", async () => {
    const { cipher, service } = open();
    process.env.CHAT_REPLY_EVENT_MAX_BYTES = "8";
    await service.sendText(GROUP, "hand", quoteCaption("123456789"));
    expect(cipher.replies[0]?.options?.replyToEvent).toBeUndefined();
    expect(cipher.replies[0]?.options?.replyToSequenceId).toBe("55");

    cipher.replies.length = 0;
    process.env.CHAT_REPLY_EVENT_MAX_BYTES = "nope";
    await service.sendText(GROUP, "hand", quoteCaption("123456789"));
    expect(cipher.replies[0]?.options?.replyToEvent).toBe("123456789");
  });

  it("retries a too-large reply with the sequence and preview, then as a plain message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { cipher, http, service } = open();
    const hand = "FULL-HAND-RESULT";
    let failures = 2;
    http.sendChatMessage = async (id, body) => {
      http.sends.push(body);
      if (failures > 0) {
        failures -= 1;
        throw tooLarge(id);
      }
      return { messageId: body.message_id ?? "ok" };
    };

    const sent = await service.sendText(GROUP, hand, quoteCaption("blob-stand"));
    expect(sent.dmConversationId).toBe(GROUP);
    expect(cipher.replies).toHaveLength(2);
    expect(cipher.texts).toEqual([hand, hand, hand]);
    expect(cipher.replies[0]?.options?.replyToEvent).toBe("blob-stand");
    expect(cipher.replies[1]?.options).toMatchObject({
      replyToSequenceId: "55",
      replyToText: "!blackjack stand",
      entities: [[0, 6, "mention"]],
    });
    expect(cipher.replies[1]?.options?.replyToEvent).toBeUndefined();
    expect(cipher.replies[1]?.options?.replyToSenderId).toBeUndefined();
    expect(cipher.replies).toHaveLength(2);
    expect(http.sends).toHaveLength(3);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line.includes("without the embedded quote"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(hand);
    expect(lines.join("\n")).not.toContain("blob-stand");
  });

  it("does not retry a too-large send that was not a reply", async () => {
    const { http, service } = open();
    let calls = 0;
    http.sendChatMessage = async (id) => {
      calls += 1;
      throw tooLarge(id);
    };
    await expect(service.sendText(GROUP, "FULL-HAND-RESULT")).rejects.toThrow(/Message is too large/);
    expect(calls).toBe(1);
  });

  it("retries a too-large media caption on the same upload", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cipher = new FakeCipher();
    const key = new Uint8Array(32).fill(7);
    cipher.events.set("blob-99", { type: "message", id: "e1", content: { text: "hi" } });
    cipher.conversationKeys = { keys: { "99": key }, latestVersion: "99" };
    const http = new FakeHttp();
    http.pages.push({ data: [{ id: "blob-99", encoded_event: "blob-99", sender_id: "alice-1" }] });
    let uploads = 0;
    http.uploadChatMedia = async () => {
      uploads += 1;
      return "hash-inline";
    };
    let failures = 1;
    http.sendChatMessage = async (id, body) => {
      http.sends.push(body);
      if (failures > 0) {
        failures -= 1;
        throw tooLarge(id);
      }
      return { messageId: "mid-img" };
    };
    const store = new Store(":memory:");
    stores.push(store);
    const service = new ChatService(http, cipher, store);
    await service.listHistory({ conversationId: GROUP });
    await service.sendImage(GROUP, {
      url: "https://cdn.example/a.jpg",
      bytes: Uint8Array.from([1, 2, 3, 4]),
      mimeType: "image/jpeg",
      caption: quoteCaption("blob-cmd"),
    });
    expect(uploads).toBe(1);
    expect(cipher.replies).toHaveLength(2);
    expect(cipher.replies[0]?.text).toBe("@alice");
    expect(cipher.replies[0]?.options?.replyToEvent).toBe("blob-cmd");
    expect(cipher.replies[1]?.options?.replyToEvent).toBeUndefined();
    expect(cipher.replies[1]?.options?.replyToSequenceId).toBe("55");
    expect(cipher.replies[1]?.options?.replyToText).toBe("!blackjack stand");
    expect(cipher.replies[1]?.options?.entities).toEqual([[0, 6, "mention"]]);
    expect(cipher.replies[1]?.options?.attachments?.[0]?.mediaHashKey).toBe("hash-inline");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("@alice");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("blob-cmd");
  });

  it("delivers a settled blackjack stand when the first reply send is too large", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cipher = new FakeCipher();
    const http = new FakeHttp();
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(GROUP);
    const service = new ChatService(http, cipher, store);
    const client = new MockXClient({ id: "bot-1", username: "miladybot", name: "Bot" });
    const alice = { id: "u-alice", username: "alice", name: "Alice" };
    client.addUser(alice);
    const engine = new ModerationEngine(
      store,
      new RoutedXClient(client, service),
      runtime(),
    );
    let failNext = false;
    const send = http.sendChatMessage.bind(http);
    http.sendChatMessage = async (id, body) => {
      if (failNext) {
        failNext = false;
        throw tooLarge(id);
      }
      return send(id, body);
    };
    const base = {
      eventType: "MessageCreate" as const,
      conversationId: GROUP,
      senderId: alice.id,
      sender: alice,
      participantIds: [] as string[],
      participants: [],
      mentions: [],
    };
    await engine.processEvent({ ...base, id: "deal", text: "!blackjack" });
    failNext = true;
    const stood = await engine.processEvent({
      ...base,
      id: "stand",
      text: "!blackjack stand",
      sequenceId: "77",
      encodedEvent: "blob-stand",
    });
    const delivered = stood.replies[0] ?? "";
    expect(delivered).toMatch(/Dealer|wins|Push|bust/i);
    expect(delivered).toContain("@alice");
    expect(cipher.texts.filter((text) => text === delivered)).toHaveLength(2);
    const standReplies = cipher.replies.filter((row) => row.text === delivered);
    expect(standReplies[0]?.options?.replyToEvent).toBe("blob-stand");
    expect(standReplies[1]?.options?.replyToEvent).toBeUndefined();
    expect(standReplies[1]?.options?.replyToSenderId).toBeUndefined();
    expect(standReplies[1]?.options?.replyToSequenceId).toBe("77");
    expect(standReplies[1]?.options?.replyToText).toBe("!blackjack stand");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(delivered);
    const again = await engine.processEvent({ ...base, id: "later", text: "!hit" });
    expect(again.replies[0]).toMatch(/No blackjack hand/);
  });
});

describe("Chat group discovery", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(
    policy = chatListenPolicy({ mode: "all" }),
    remembered: string[] = [],
    options: { maxPollsPerTick?: number; discoveryIntervalMs?: number } = {},
  ) {
    const store = new Store(":memory:");
    stores.push(store);
    const http = new FakeHttp();
    const cipher = new FakeCipher();
    cipher.events.set("b64-old", {
      type: "message",
      sequenceId: "10",
      senderId: "alice-1",
      content: { contentType: "text", text: "history" },
    });
    cipher.events.set("b64-help", {
      type: "message",
      sequenceId: "55",
      senderId: "alice-1",
      content: { contentType: "text", text: "!help" },
    });
    const service = new ChatService(http, cipher, store);
    const engine = new ModerationEngine(
      store,
      new RoutedXClient(new MockXClient({ id: "bot-1", username: "miladybot" }), service),
      runtime(),
    );
    const poller = new ChatPoller(service, store, engine, 12_000, remembered, 50, 12_000, {
      policy,
      maxPollsPerTick: options.maxPollsPerTick,
      discoveryIntervalMs: options.discoveryIntervalMs ?? 60_000,
    });
    return { store, http, cipher, service, engine, poller };
  }

  it("discovers g… groups from the inbox, drops 1:1, and seeds without replaying", async () => {
    const { http, cipher, poller, store } = setup();
    http.inboxPages.push({
      data: [
        { id: "g111", type: "group" },
        { id: "111-222", type: "one_to_one" },
        { id: "1578398451921985538", type: "GROUP" },
        { id: "xchat:g222" },
      ],
    });
    http.pages.push(
      { data: [{ id: "evt-old", sender_id: "alice-1", encoded_event: "b64-old" }] },
      { data: [{ id: "evt-old-2", sender_id: "alice-1", encoded_event: "b64-old" }] },
    );
    await poller.pollOnce();
    expect(http.inboxCalls).toBe(1);
    expect(http.gets).toBe(2);
    expect(cipher.texts).toEqual([]);
    expect(store.getWatermark("chat_events:g111")).toBe("evt-old");
    expect(store.getWatermark("chat_events:g222")).toBe("evt-old-2");
    expect([...poller.conversationIds].sort()).toEqual(["g111", "g222"]);

    http.pages.push(
      { data: [{ id: "evt-old", sender_id: "alice-1", encoded_event: "b64-old" }] },
      { data: [{ id: "evt-old-2", sender_id: "alice-1", encoded_event: "b64-old" }] },
    );
    await poller.pollOnce();
    expect(http.inboxCalls).toBe(1);
    expect(cipher.texts).toEqual([]);
  });

  it("does not list or poll groups outside an allowlist", async () => {
    const { http, poller } = setup(chatListenPolicy({ allowIds: [GROUP] }));
    http.inboxPages.push({ data: [{ id: "g999", type: "group" }] });
    http.pages.push({ data: [] });
    await poller.pollOnce();
    expect(http.inboxCalls).toBe(0);
    expect(http.gets).toBe(1);
    expect(poller.conversationIds).toEqual([GROUP]);
  });

  it("does not poll a denied group discovered from the inbox", async () => {
    const { http, poller } = setup(chatListenPolicy({ mode: "all", denyIds: ["g111"] }));
    http.inboxPages.push({
      data: [
        { id: "g111", type: "group" },
        { id: "g222", type: "group" },
      ],
    });
    http.pages.push({ data: [{ id: "evt-2", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await poller.pollOnce();
    expect(poller.conversationIds).toEqual(["g222"]);
    expect(http.gets).toBe(1);
  });

  it("polls a few new groups per tick so a large inbox is not read at once", async () => {
    const ids = ["g1", "g2", "g3", "g4", "g5"];
    const { http, poller } = setup(chatListenPolicy({ mode: "all" }), ["g1"], {
      maxPollsPerTick: 2,
    });
    http.inboxPages.push({ data: ids.map((id) => ({ id, type: "group" })) });
    await poller.pollOnce();
    expect(http.inboxCalls).toBe(1);
    expect(http.gets).toBe(2);
    await poller.pollOnce();
    expect(http.gets).toBe(4);
    expect(http.inboxCalls).toBe(1);
    expect([...poller.conversationIds].sort()).toEqual(ids);
  });

  it("does not read event pages in the same tick when inbox discovery is rate limited", async () => {
    const { http, poller } = setup(chatListenPolicy({ mode: "all" }), ["g111"]);
    http.inboxError = Object.assign(new Error("rate"), { status: 429, retryAfterMs: 60_000 });
    http.pages.push({ data: [] });
    await expect(poller.pollOnce()).rejects.toMatchObject({ status: 429 });
    expect(http.gets).toBe(0);
    expect(http.inboxCalls).toBe(1);
  });

  it("still polls known groups when the inbox list fails with a non-rate error", async () => {
    const { http, poller } = setup(chatListenPolicy({ mode: "all" }), ["g111"]);
    http.inboxError = Object.assign(new Error("unavailable"), { status: 500 });
    http.pages.push({ data: [{ id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" }] });
    await poller.pollOnce();
    expect(http.gets).toBe(1);
    await poller.pollOnce();
    expect(http.inboxCalls).toBe(1);
  });

  it("stops inbox discovery when the list endpoint is missing", async () => {
    const { http, poller } = setup();
    http.inboxError = Object.assign(new Error("missing"), { status: 404 });
    await poller.pollOnce();
    await poller.pollOnce();
    expect(http.inboxCalls).toBe(1);
    expect(http.gets).toBe(0);
  });

  it("seeds an Activity watermark and does not replay that message on the catch-up poll", async () => {
    const { http, cipher, service, store, engine, poller } = setup();
    const intake = new ChatActivityIntake(
      service,
      engine,
      chatListenPolicy({ mode: "all" }),
      (id, eventId) => poller.observeFromActivity(id, eventId),
    );
    store.authorizeChat("g999");
    await intake.handle({
      data: {
        event_type: "chat.received",
        payload: {
          id: "evt-2",
          sender_id: "alice-1",
          conversation_id: "g999",
          encoded_event: "b64-help",
        },
      },
    });
    expect(cipher.texts).toEqual(["someone CHAT_HELP_OK"]);
    expect(store.getWatermark("chat_events:g999")).toBe("evt-2");

    http.inboxPages.push({ data: [] });
    http.pages.push({
      data: [
        { id: "evt-2", sender_id: "alice-1", encoded_event: "b64-help" },
        { id: "evt-1", sender_id: "alice-1", encoded_event: "b64-old" },
      ],
    });
    await poller.pollOnce();
    expect(cipher.texts).toEqual(["someone CHAT_HELP_OK"]);
    expect(store.getWatermark("chat_events:g999")).toBe("evt-2");
  });

  it("keeps walking older Chat pages when the watermark is past the first catch-up window", async () => {
    const { http, service, store } = setup();
    store.setWatermark("chat_events:g999", "old");
    const page = (id: string, next?: string): RawChatEventsPage => ({
      data: [{ id, sender_id: "alice-1", encoded_event: "b64-help" }],
      meta: next ? { next_token: next } : {},
    });
    http.pages.push(page("n1", "t1"), page("n2", "t2"), page("n3", "t3"), page("n4", "t4"), page("old"));
    const first = await service.pullNew("g999", "old", 1);
    expect(first.events).toEqual([]);
    expect(http.gets).toBe(4);
    http.pages.push(page("old"));
    const second = await service.pullNew("g999", "old", 1);
    expect(second.events.map((event) => event.id)).toEqual(["n4", "n3", "n2", "n1"]);
    expect(http.gets).toBe(5);
  });
});

describe("ChatService.sendImages", () => {
  function readyService(): {
    service: ChatService;
    http: FakeHttp;
    encrypted: { text: string; options?: EncryptMessageOptions }[];
    store: Store;
    uploadCount: () => number;
  } {
    const cipher = new FakeCipher();
    const key = new Uint8Array(32).fill(7);
    cipher.events.set("blob-99", { type: "message", id: "e1", content: { text: "hi" } });
    cipher.conversationKeys = { keys: { "99": key }, latestVersion: "99" };
    const http = new FakeHttp();
    http.pages.push({ data: [{ id: "blob-99", encoded_event: "blob-99", sender_id: "alice-1" }] });
    const encrypted: { text: string; options?: EncryptMessageOptions }[] = [];
    cipher.encryptMessage = (_conversationId, text, options) => {
      encrypted.push({ text, options });
      return {
        messageId: `mid-${encrypted.length}`,
        encryptedContent: "enc:",
        encodedEventSignature: "sig",
      };
    };
    let uploads = 0;
    http.uploadChatMedia = async () => {
      uploads += 1;
      return `hash-${uploads}`;
    };
    const store = new Store(":memory:");
    const service = new ChatService(http, cipher, store);
    return { service, http, encrypted, store, uploadCount: () => uploads };
  }

  const images = [1, 2, 3].map((n) => ({
    url: `https://cdn.example/${n}.png`,
    bytes: Uint8Array.from([n, 2, 3, 4]),
    mimeType: "image/png",
  }));

  it("lists every image on one encryptMessage with distinct filenames", async () => {
    const rig = readyService();
    await rig.service.listHistory({ conversationId: "g1" });
    const result = await rig.service.sendImages("g1", images);
    rig.store.close();
    expect(result.messages).toHaveLength(1);
    expect(result.attached).toBe(3);
    expect(result.rateLimited).toBeUndefined();
    expect(rig.encrypted).toHaveLength(1);
    expect(rig.encrypted[0]?.text).toBe("");
    const attachments = rig.encrypted[0]?.options?.attachments;
    expect(attachments?.map((item) => item.filename)).toEqual(["image-1.png", "image-2.png", "image-3.png"]);
    expect(attachments?.map((item) => item.mediaHashKey)).toEqual(["hash-1", "hash-2", "hash-3"]);
    expect(JSON.stringify(attachments)).not.toContain("media_type");
    expect(JSON.stringify(attachments)).not.toContain("cdn.example");
  });

  it("splits a message X says is too large", async () => {
    const rig = readyService();
    await rig.service.listHistory({ conversationId: "g1" });
    let sends = 0;
    rig.http.sendChatMessage = async (_id, body) => {
      sends += 1;
      rig.http.sends.push(body);
      if (sends === 1) {
        const error = new Error(
          'X API POST /2/chat/conversations/g1/messages -> 400: {"errors":[{"message":"Message is too large"}]}',
        ) as Error & { status?: number };
        error.status = 400;
        throw error;
      }
      return { messageId: `mid-${sends}` };
    };
    const result = await rig.service.sendImages("g1", images);
    rig.store.close();
    expect(result.messages).toHaveLength(2);
    expect(result.attached).toBe(3);
    expect(rig.encrypted.map((row) => row.options?.attachments?.length)).toEqual([3, 2, 1]);
  });

  it("skips a failed upload and stops the rest on 429", async () => {
    const skipped = readyService();
    await skipped.service.listHistory({ conversationId: "g1" });
    let uploads = 0;
    skipped.http.uploadChatMedia = async () => {
      uploads += 1;
      if (uploads === 2) throw new Error("upload broke");
      return `hash-${uploads}`;
    };
    const partial = await skipped.service.sendImages("g1", images);
    skipped.store.close();
    expect(uploads).toBe(3);
    expect(partial.attached).toBe(2);
    expect(partial.messages).toHaveLength(1);
    expect(partial.rateLimited).toBeUndefined();

    const limited = readyService();
    await limited.service.listHistory({ conversationId: "g1" });
    let limitedUploads = 0;
    limited.http.uploadChatMedia = async () => {
      limitedUploads += 1;
      if (limitedUploads === 2) {
        const error = new Error("Rate limited; retry after 2000ms") as Error & {
          status?: number;
          retryAfterMs?: number;
        };
        error.status = 429;
        error.retryAfterMs = 2000;
        throw error;
      }
      return `hash-${limitedUploads}`;
    };
    const stopped = await limited.service.sendImages("g1", images);
    limited.store.close();
    expect(limitedUploads).toBe(2);
    expect(stopped.attached).toBe(1);
    expect(stopped.messages).toHaveLength(1);
    expect(stopped.rateLimited).toEqual({ retryAfterMs: 2000 });
  });
});
