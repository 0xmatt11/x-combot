import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { encryptedFileSize } from "@xdevplatform/chat-xdk-server";
import type {
  ActionSignature,
  ChatCipher,
  ChatEntity,
  ChatMediaAttachment,
  ChatMediaOpenParams,
  ChatMediaSealParams,
  ConversationKeySet,
  DecryptEventsResult,
  DecryptedEvent,
  EncryptMessageOptions,
  EncryptReplyOptions,
  LoadedChatIdentity,
  PreparedKeyChange,
  PublicKeyMaterial,
  SendPayload,
  SigningKeyEntry,
} from "./cipher.js";
import { mergeConversationKeySets, missingConversationKeyVersion } from "./conversation-keys.js";

/**
 * Crypto methods the bot calls. `@xdevplatform/chat-xdk` 0.8.1's public
 * `createChat()` keeps private keys in Juicebox and does not expose
 * `importKeys` / `exportKeys`. `@xdevplatform/chat-xdk-server` is the
 * supported Node entry: the same engine, and `importKeys({ keys,
 * signingKeyVersion })` loads `data/chat-keys.json` with no PIN.
 * This facade keeps the positional calls the rest of the bot already makes.
 */
export interface XdkLike {
  setIdentity(userId: string, signingKeyVersion: string): void;
  setCacheKeys(enabled: boolean): void;
  setSigningKeys(keys: SigningKeyEntry[]): void;
  getPublicKeys(): { identity: string; signing: string };
  verifyKeyBinding(
    identityPublicKeyB64: string,
    signingPublicKeyB64: string,
    identityPublicKeySignatureB64: string,
  ): boolean;
  matchesRegisteredKey(publicKeyB64: string): boolean;
  decryptEvents(events: string[], signingKeys?: SigningKeyEntry[]): DecryptEventsResult;
  /**
   * `conversationKeys` is a plain version → key map (the `.keys` field), not
   * the whole `{ keys, latestVersion }` result. Omitting it uses the cache,
   * which keeps only the highest version per conversation.
   */
  decryptEvent?(
    eventB64: string,
    conversationKeys?: Record<string, Uint8Array> | null,
    signingKeys?: SigningKeyEntry[],
  ): DecryptedEvent;
  encryptMessage(params: {
    conversationId: string;
    text: string;
    conversationKey?: Uint8Array;
    conversationKeyVersion?: string;
    entities?: ChatEntity[];
    attachments?: ChatAttachmentWire[];
  }): SendPayload & {
    encodedEventSignature?: string;
  };
  encryptReply(params: {
    conversationId: string;
    text: string;
    conversationKey?: Uint8Array;
    conversationKeyVersion?: string;
    entities?: ChatEntity[];
    attachments?: ChatAttachmentWire[];
    replyToEvent?: string;
    replyToSequenceId?: string;
    replyToSenderId?: string;
    replyToText?: string;
    replyToCkces?: string[];
  }): SendPayload & {
    encodedEventSignature?: string;
    eventB64?: string;
  };
  encryptStream(plaintext: Uint8Array, conversationKey: Uint8Array): Uint8Array;
  /** Conversation-key file decrypt. Absent only on a test double. */
  decryptStream?(encrypted: Uint8Array, conversationKey: Uint8Array): Uint8Array;
  encryptedMediaSize?(plaintextBytes: number): number;
  encryptMediaForMessage?(params: ChatMediaSealParams): Uint8Array;
  decryptMediaForMessage?(params: ChatMediaOpenParams): Uint8Array;
  prepareMessageDelete(params: {
    conversationId: string;
    sequenceIds: string[];
    deleteForAll: boolean;
  }): ActionSignature;
  prepareConversationKeyChange(params: {
    conversationId: string;
    publicKeys: PublicKeyMaterial[];
  }): PreparedKeyChange;
  importKeys?(keys: Uint8Array, version?: string | null): void;
  exportKeys?(): Uint8Array;
  lock?(): void;
  generateKeypairs?(): {
    publicKey: {
      publicKey: string;
      signingPublicKey: string;
      identityPublicKeySignature: string;
      signingPublicKeySignature?: string;
      registrationMethod?: string;
    };
    version?: string | number;
    generateVersion?: boolean;
  };
}

let wasmReady: Promise<XdkModule> | undefined;

interface XdkModule {
  Chat: new () => XdkLike;
  default: (options: { module_or_path: Buffer }) => Promise<unknown>;
  detectImageDimensions(bytes: Uint8Array): { width: number; height: number } | null;
  detectMimeType(bytes: Uint8Array): string | undefined;
}

export function packageRoot(): string {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve("@xdevplatform/chat-xdk"));
}

export async function loadWasmModule(): Promise<XdkModule> {
  if (!wasmReady) {
    wasmReady = (async () => {
      if (typeof globalThis.crypto === "undefined") {
        const { webcrypto } = await import("node:crypto");
        globalThis.crypto = webcrypto as Crypto;
      }
      const root = packageRoot();
      const jsUrl = pathToFileURL(join(root, "pkg/chat_xdk_wasm.js")).href;
      const wasmModule = (await import(jsUrl)) as XdkModule;
      const wasmBytes = readFileSync(join(root, "pkg/chat_xdk_wasm_bg.wasm"));
      await wasmModule.default({ module_or_path: wasmBytes });
      return wasmModule;
    })().catch((error) => {
      wasmReady = undefined;
      throw error;
    });
  }
  return wasmReady;
}

export async function createWasmChat(): Promise<XdkLike> {
  const { createChat } = await import("@xdevplatform/chat-xdk-server");
  const chat = await createChat();
  return adaptServerChat(chat as unknown as ServerChatLike);
}

export function wrapCipher(inner: XdkLike, identity?: LoadedChatIdentity): ChatCipher {
  let signing = "";
  const refreshSigning = () => {
    signing = inner.getPublicKeys().signing;
  };
  /**
   * Every version this process has unwrapped. The WASM cache keeps only the
   * highest version per conversation, so older messages are retried through
   * `decryptEvent` with this map.
   */
  const rememberedKeys: Record<string, Uint8Array> = {};
  const remember = (set: ConversationKeySet | undefined) => {
    if (!set?.keys) return;
    for (const [version, key] of Object.entries(set.keys)) {
      if (!version || !(key instanceof Uint8Array) || key.byteLength === 0) continue;
      if (!rememberedKeys[version]) rememberedKeys[version] = key;
    }
  };
  return {
    identity,
    setSigningKeys(keys) {
      inner.setSigningKeys(keys);
    },
    /**
     * chat-xdk 0.8.1 still checks each signing key it is given. `setCacheKeys`
     * caches conversation keys, not that identity-binding work. The worker
     * passes a per-call subset and retries with the full list after a key
     * mismatch.
     */
    decryptEvents(eventsB64, signingKeys, priorKeys) {
      const signing = signingKeys && signingKeys.length > 0 ? signingKeys : undefined;
      remember(priorKeys);
      const result = inner.decryptEvents(eventsB64, signing);
      const extracted = normalizeConversationKeys(result.conversationKeys ?? result);
      remember(extracted);
      const known = mergeConversationKeySets(priorKeys, extracted, {
        keys: rememberedKeys,
        latestVersion: null,
      });
      const errors: Record<string, string> = { ...(result.errors ?? {}) };
      const messages = [...(result.messages ?? [])];
      const done = new Set(
        messages.map((message) => message.originalB64).filter((blob): blob is string => Boolean(blob)),
      );
      if (known && inner.decryptEvent) {
        for (let index = 0; index < eventsB64.length; index += 1) {
          const blob = eventsB64[index];
          if (!blob || done.has(blob)) continue;
          const errorKey = decryptErrorKey(errors, index, blob);
          if (errorKey === undefined) continue;
          const version = missingConversationKeyVersion(errors[errorKey] ?? "");
          if (!version || !known.keys[version]) continue;
          try {
            const event = inner.decryptEvent(blob, known.keys, signing);
            delete errors[errorKey];
            messages.push({ event, originalB64: blob });
            done.add(blob);
          } catch {
            // Keep the decryptEvents error. The key was present but this blob still failed.
          }
        }
      }
      return {
        messages,
        errors,
        // Caller-scoped keys only. `rememberedKeys` can hold other conversations.
        conversationKeys: mergeConversationKeySets(priorKeys, extracted),
      };
    },
    verifyKeyBinding(identityPublicKey, signingPublicKey, identityPublicKeySignature) {
      return inner.verifyKeyBinding(
        identityPublicKey,
        signingPublicKey,
        identityPublicKeySignature,
      );
    },
    matchesRegisteredKey(publicKey) {
      return inner.matchesRegisteredKey(publicKey);
    },
    loadedIdentity() {
      return identity;
    },
    encryptMessage(conversationId, text, options?: EncryptMessageOptions) {
      const payload = inner.encryptMessage({
        conversationId,
        text,
        ...encryptFields(options),
      });
      return readSendPayload(payload);
    },
    encryptReply(conversationId, text, options?: EncryptReplyOptions) {
      const payload = inner.encryptReply({
        conversationId,
        text,
        ...encryptFields(options),
        ...(options?.replyToEvent ? { replyToEvent: options.replyToEvent } : {}),
        ...(options?.replyToSequenceId ? { replyToSequenceId: options.replyToSequenceId } : {}),
        ...(options?.replyToSenderId ? { replyToSenderId: options.replyToSenderId } : {}),
        ...(options?.replyToText ? { replyToText: options.replyToText } : {}),
        ...(options?.replyToCkces && options.replyToCkces.length > 0
          ? { replyToCkces: options.replyToCkces }
          : {}),
      });
      return readSendPayload(payload);
    },
    encryptStream(plaintext, conversationKey) {
      return inner.encryptStream(plaintext, conversationKey);
    },
    decryptStream(encrypted, conversationKey) {
      if (!inner.decryptStream) {
        throw new Error("This chat-xdk build cannot decrypt media.");
      }
      return inner.decryptStream(encrypted, conversationKey);
    },
    encryptedMediaSize(plaintextBytes) {
      if (!inner.encryptedMediaSize) {
        throw new Error("This chat-xdk build cannot size media ciphertext.");
      }
      return inner.encryptedMediaSize(plaintextBytes);
    },
    encryptMediaForMessage(params) {
      if (!inner.encryptMediaForMessage) {
        throw new Error("This chat-xdk build cannot seal media for a message.");
      }
      return inner.encryptMediaForMessage(params);
    },
    decryptMediaForMessage(params) {
      if (!inner.decryptMediaForMessage) {
        throw new Error("This chat-xdk build cannot open media for a message.");
      }
      return inner.decryptMediaForMessage(params);
    },
    prepareMessageDelete(conversationId, sequenceIds, deleteForAll) {
      return inner.prepareMessageDelete({ conversationId, sequenceIds, deleteForAll });
    },
    prepareConversationKeyChange(params) {
      return inner.prepareConversationKeyChange(params);
    },
    signingPublicKey() {
      if (!signing) refreshSigning();
      return signing;
    },
  };
}

export function importIdentity(chat: XdkLike, privateKeysB64: string, version: string): void {
  if (!chat.importKeys) {
    throw new Error("This chat-xdk build does not expose importKeys.");
  }
  const bytes = Buffer.from(privateKeysB64, "base64");
  try {
    if (bytes.length === 0) {
      throw new Error("Chat identity file has an empty private key.");
    }
    // 0.8.1 takes `{ keys, signingKeyVersion }`. The facade also accepts the
    // 0.5 positional form so a test double can keep `importKeys(bytes, version)`.
    chat.importKeys(bytes, version);
  } finally {
    bytes.fill(0);
  }
}

function decryptErrorKey(
  errors: Record<string, string>,
  index: number,
  blob: string,
): string | undefined {
  const indexKey = String(index);
  if (errors[indexKey] !== undefined) return indexKey;
  if (errors[blob] !== undefined) return blob;
  return undefined;
}

function normalizeConversationKeys(raw: unknown): DecryptEventsResult["conversationKeys"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const nested = record.conversationKeys;
  const source = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;
  const keysRaw = source.keys;
  const entries =
    keysRaw instanceof Map
      ? [...keysRaw.entries()]
      : keysRaw && typeof keysRaw === "object"
        ? Object.entries(keysRaw as Record<string, unknown>)
        : [];
  const keys: Record<string, Uint8Array> = {};
  for (const [version, value] of entries) {
    if (typeof version !== "string" || !version) continue;
    if (value instanceof Uint8Array) keys[version] = value;
    else if (Array.isArray(value) && value.every((byte) => typeof byte === "number")) {
      keys[version] = Uint8Array.from(value);
    }
  }
  if (Object.keys(keys).length === 0) return undefined;
  const latestRaw = source.latestVersion ?? source.latest_version;
  const latestVersion =
    typeof latestRaw === "string" && latestRaw
      ? latestRaw
      : typeof latestRaw === "number" && Number.isFinite(latestRaw)
        ? String(latestRaw)
        : null;
  return { keys, latestVersion };
}

interface ChatAttachmentWire {
  attachment_type: "media";
  media_hash_key: string;
  width: number;
  height: number;
  filesize_bytes: number;
  filename: string;
  media_type?: number;
  duration_millis?: number;
}

function wireAttachments(items: ChatMediaAttachment[] | undefined): ChatAttachmentWire[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => {
    const descriptor: ChatAttachmentWire = {
      attachment_type: "media",
      media_hash_key: item.mediaHashKey,
      width: item.width,
      height: item.height,
      filesize_bytes: item.filesizeBytes,
      filename: item.filename,
    };
    // Omitted media_type defaults to image (inline photo, not a file).
    if (item.mediaType !== undefined) descriptor.media_type = item.mediaType;
    if (item.durationMillis !== undefined) descriptor.duration_millis = item.durationMillis;
    return descriptor;
  });
}

function encryptFields(options?: EncryptMessageOptions): {
  conversationKey?: Uint8Array;
  conversationKeyVersion?: string;
  entities?: ChatEntity[];
  attachments?: ChatAttachmentWire[];
} {
  const attachments = wireAttachments(options?.attachments);
  return {
    ...(options?.conversationKey ? { conversationKey: options.conversationKey } : {}),
    ...(options?.conversationKeyVersion
      ? { conversationKeyVersion: options.conversationKeyVersion }
      : {}),
    ...(options?.entities && options.entities.length > 0 ? { entities: options.entities } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

function readSendPayload(
  payload: SendPayload & {
    encoded_event_signature?: string;
    encodedMessageCreateEvent?: string;
    encodedMessageEventSignature?: string;
  },
): SendPayload {
  const eventB64 = payload.eventB64;
  return {
    messageId: payload.messageId,
    encryptedContent: payload.encryptedContent || payload.encodedMessageCreateEvent || "",
    encodedEventSignature:
      payload.encodedEventSignature ??
      payload.encodedMessageEventSignature ??
      payload.encoded_event_signature ??
      "",
    ...(eventB64 ? { eventB64 } : {}),
    ...(payload.signatureVersion ? { signatureVersion: payload.signatureVersion } : {}),
  };
}

export function exportIdentity(chat: XdkLike): string {
  if (!chat.exportKeys) {
    throw new Error("This chat-xdk build does not expose exportKeys.");
  }
  const bytes = chat.exportKeys();
  const copy = Buffer.from(bytes);
  bytes.fill(0);
  try {
    return copy.toString("base64");
  } finally {
    copy.fill(0);
  }
}

/**
 * `@xdevplatform/chat-xdk-server` `ServerChat`. Params objects and camelCase
 * results stay inside this adapter. Callers keep the positional facade.
 */
interface ServerChatLike {
  importKeys(params: { keys: Uint8Array; signingKeyVersion?: string | null }): void;
  exportKeys(): Uint8Array;
  setIdentity(params: { userId: string; signingKeyVersion: string }): void;
  setCacheKeys(enabled: boolean): void;
  setSigningKeys(keys: SigningKeyEntry[]): void;
  getPublicKeys(): { identity: string; signing: string };
  verifyKeyBinding(
    identityPublicKeyB64: string,
    signingPublicKeyB64: string,
    identityPublicKeySignatureB64: string,
  ): boolean;
  matchesRegisteredKey(publicKeyB64: string): boolean;
  decryptEvents(params: {
    events: string[];
    signingKeys?: SigningKeyEntry[] | null;
  }): {
    events?: { event: DecryptedEvent; originalB64?: string }[];
    errors?: Record<string, string>;
    conversationKeys?: {
      keys?: Record<string, Uint8Array> | Map<string, Uint8Array>;
      latestVersion?: string | null;
    };
  };
  decryptEvent(params: {
    eventB64: string;
    conversationKeys?: Record<string, Uint8Array> | null;
    signingKeys?: SigningKeyEntry[] | null;
  }): DecryptedEvent;
  encryptMessage(params: Record<string, unknown>): ServerSendPayload;
  encryptReply(params: Record<string, unknown>): ServerSendPayload;
  encryptFileWithKey(params: { file: Uint8Array; key: Uint8Array }): Uint8Array;
  decryptFileWithKey(params: { encrypted: Uint8Array; key: Uint8Array }): Uint8Array;
  encryptFile(params: {
    file: Uint8Array;
    eventB64: string;
    mediaHashKey: string;
    conversationKey?: Uint8Array | null;
    conversationKeyVersion?: string | null;
  }): Uint8Array;
  decryptFile(params: {
    encrypted: Uint8Array;
    eventB64: string;
    mediaHashKey: string;
    conversationKeys?: Record<string, Uint8Array> | null;
  }): Uint8Array;
  prepareMessageDelete(params: {
    conversationId: string;
    sequenceIds: string[];
    deleteForAll: boolean;
  }): ServerPreparedAction;
  prepareConversationKeyChange(params: {
    conversationId: string;
    publicKeys: { userId: string; identityPublicKey: string; publicKeyVersion: string }[];
  }): ServerPreparedChange;
  generateKeypairs(): {
    publicKey: {
      publicKey: string;
      signingPublicKey: string;
      identityPublicKeySignature: string;
      signingPublicKeySignature?: string;
      registrationMethod?: string;
    };
    version?: string | number;
    generateVersion?: boolean;
  };
  lock(): void;
}

interface ServerSendPayload {
  messageId: string;
  encodedMessageCreateEvent?: string;
  encodedMessageEventSignature?: string;
  eventB64?: string;
  encryptedContent?: string;
  encodedEventSignature?: string;
  signatureInfo?: { signatureVersion?: string; publicKeyVersion?: string };
}

interface ServerActionEntry {
  messageId: string;
  encodedMessageEventDetail: string;
  messageEventSignature?: {
    signature?: string;
    signatureVersion?: string;
    publicKeyVersion?: string;
  };
  signature?: string;
  signatureVersion?: string;
  publicKeyVersion?: string;
}

interface ServerPreparedAction {
  actionSignatures?: ServerActionEntry[];
}

interface ServerPreparedChange {
  conversationId: string;
  conversationKeyVersion: string;
  conversationKey?: Uint8Array;
  conversationParticipantKeys?: {
    userId: string;
    encryptedConversationKey: string;
    publicKeyVersion: string;
  }[];
  participantKeys?: { userId: string; encryptedKey: string; publicKeyVersion: string }[];
  actionSignatures?: ServerActionEntry[];
}

function adaptServerChat(chat: ServerChatLike): XdkLike {
  return {
    setIdentity(userId, signingKeyVersion) {
      chat.setIdentity({ userId, signingKeyVersion });
    },
    setCacheKeys(enabled) {
      chat.setCacheKeys(enabled);
    },
    setSigningKeys(keys) {
      chat.setSigningKeys(keys);
    },
    getPublicKeys() {
      return chat.getPublicKeys();
    },
    verifyKeyBinding(identityPublicKey, signingPublicKey, identityPublicKeySignature) {
      return chat.verifyKeyBinding(identityPublicKey, signingPublicKey, identityPublicKeySignature);
    },
    matchesRegisteredKey(publicKey) {
      return chat.matchesRegisteredKey(publicKey);
    },
    decryptEvents(events, signingKeys) {
      const result = chat.decryptEvents({
        events,
        ...(signingKeys && signingKeys.length > 0 ? { signingKeys } : {}),
      });
      const extracted = copyConversationKeys(result.conversationKeys);
      return {
        messages: result.events ?? [],
        errors: { ...(result.errors ?? {}) },
        ...(extracted ? { conversationKeys: extracted } : {}),
      };
    },
    decryptEvent(eventB64, conversationKeys, signingKeys) {
      return chat.decryptEvent({
        eventB64,
        ...(conversationKeys ? { conversationKeys } : {}),
        ...(signingKeys && signingKeys.length > 0 ? { signingKeys } : {}),
      });
    },
    encryptMessage(params) {
      return readServerSend(chat.encryptMessage(params as Record<string, unknown>));
    },
    encryptReply(params) {
      return readServerSend(chat.encryptReply(params as Record<string, unknown>));
    },
    encryptStream(plaintext, conversationKey) {
      return chat.encryptFileWithKey({ file: plaintext, key: conversationKey });
    },
    decryptStream(encrypted, conversationKey) {
      return chat.decryptFileWithKey({ encrypted, key: conversationKey });
    },
    encryptedMediaSize(plaintextBytes) {
      return encryptedFileSize(plaintextBytes);
    },
    encryptMediaForMessage(params) {
      return chat.encryptFile({
        file: params.plaintext,
        eventB64: params.eventB64,
        mediaHashKey: params.mediaHashKey,
        ...(params.conversationKey ? { conversationKey: params.conversationKey } : {}),
        ...(params.conversationKeyVersion
          ? { conversationKeyVersion: params.conversationKeyVersion }
          : {}),
      });
    },
    decryptMediaForMessage(params) {
      const version = params.conversationKeyVersion;
      const key = params.conversationKey;
      return chat.decryptFile({
        encrypted: params.encrypted,
        eventB64: params.eventB64,
        mediaHashKey: params.mediaHashKey,
        ...(version && key ? { conversationKeys: { [version]: key } } : {}),
      });
    },
    prepareMessageDelete(params) {
      const prepared = chat.prepareMessageDelete(params);
      const entry = prepared.actionSignatures?.[0];
      if (!entry) throw new Error("prepareMessageDelete returned no action signature.");
      return flattenAction(entry);
    },
    prepareConversationKeyChange(params) {
      const prepared = chat.prepareConversationKeyChange({
        conversationId: params.conversationId,
        publicKeys: params.publicKeys.map((key) => ({
          userId: key.userId,
          identityPublicKey: key.publicKey,
          publicKeyVersion: key.keyVersion,
        })),
      });
      const participants =
        prepared.conversationParticipantKeys?.map((key) => ({
          userId: key.userId,
          encryptedKey: key.encryptedConversationKey,
          publicKeyVersion: key.publicKeyVersion,
        })) ??
        prepared.participantKeys ??
        [];
      const change: PreparedKeyChange & { conversationKey?: Uint8Array } = {
        conversationId: prepared.conversationId,
        conversationKeyVersion: prepared.conversationKeyVersion,
        participantKeys: participants,
        actionSignatures: (prepared.actionSignatures ?? []).map(flattenAction),
      };
      if (prepared.conversationKey) change.conversationKey = prepared.conversationKey;
      return change;
    },
    importKeys(keys, version) {
      chat.importKeys({
        keys,
        ...(version ? { signingKeyVersion: version } : {}),
      });
    },
    exportKeys() {
      return chat.exportKeys();
    },
    lock() {
      chat.lock();
    },
    generateKeypairs() {
      return chat.generateKeypairs();
    },
  };
}

function readServerSend(payload: ServerSendPayload): SendPayload & { encodedEventSignature?: string } {
  return {
    messageId: payload.messageId,
    encryptedContent: payload.encodedMessageCreateEvent ?? payload.encryptedContent ?? "",
    encodedEventSignature: payload.encodedMessageEventSignature ?? payload.encodedEventSignature ?? "",
    ...(payload.eventB64 ? { eventB64: payload.eventB64 } : {}),
    ...(payload.signatureInfo?.signatureVersion
      ? { signatureVersion: payload.signatureInfo.signatureVersion }
      : {}),
  };
}

function flattenAction(entry: ServerActionEntry): ActionSignature {
  const nested = entry.messageEventSignature;
  return {
    messageId: entry.messageId,
    encodedMessageEventDetail: entry.encodedMessageEventDetail,
    signature: nested?.signature ?? entry.signature ?? "",
    signatureVersion: nested?.signatureVersion ?? entry.signatureVersion ?? "",
    publicKeyVersion: nested?.publicKeyVersion ?? entry.publicKeyVersion ?? "",
  };
}

function copyConversationKeys(
  raw: {
    keys?: Record<string, Uint8Array> | Map<string, Uint8Array>;
    latestVersion?: string | null;
  } | undefined,
): ConversationKeySet | undefined {
  if (!raw?.keys) return undefined;
  const entries = raw.keys instanceof Map ? [...raw.keys.entries()] : Object.entries(raw.keys);
  const keys: Record<string, Uint8Array> = {};
  for (const [version, value] of entries) {
    if (!version || !(value instanceof Uint8Array) || value.byteLength === 0) continue;
    keys[version] = new Uint8Array(value);
  }
  if (Object.keys(keys).length === 0) return undefined;
  const latestVersion = typeof raw.latestVersion === "string" && raw.latestVersion ? raw.latestVersion : null;
  return { keys, latestVersion };
}
