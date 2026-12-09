/**
 * Narrow view of `@xdevplatform/chat-xdk` used by the Chat transport.
 * Tests substitute a fixture cipher; production wraps the WASM engine.
 */

export interface SigningKeyEntry {
  userId: string;
  publicKeyVersion: string;
  publicKey: string;
  identityPublicKey: string;
  identityPublicKeySignature: string;
}

export interface DecryptedEvent {
  type?: string;
  id?: string | null;
  sequenceId?: string | null;
  senderId?: string | null;
  conversationId?: string | null;
  createdAtMsec?: number | null;
  verified?: boolean;
  /**
   * chat-xdk: `"valid"` when the embedded signed original matches the preview.
   * `"invalid"` (or absent) means the preview sender is untrusted.
   * The WASM build uses this camelCase name; `reply_preview_validation` is accepted too.
   */
  replyPreviewValidation?: string;
  reply_preview_validation?: string;
  content?: {
    contentType?: string;
    /** WASM decrypt uses snake_case for this discriminator. */
    content_type?: string;
    text?: string;
    emoji?: string;
    targetMessageId?: string;
    target_message_id?: string;
    /** chat-xdk 0.8.1 reaction and edit target. The sequence id, not the signed message id. */
    targetMessageSequenceId?: string;
    target_message_sequence_id?: string;
    /** chat-xdk types this as `unknown`. Shape is read in normalize.ts. */
    replyingToPreview?: unknown;
    /** WASM decrypt uses snake_case for the preview object. */
    replying_to_preview?: unknown;
    /** Rich-text entities. A url entity may carry a URL the text does not. */
    entities?: unknown;
    /** Message cards. `post` and `url` attachments are links; media is not. */
    attachments?: unknown;
    /** Forwarded message, when decrypt includes one. */
    forwardedMessage?: unknown;
    forwarded_message?: unknown;
  };
  /**
   * chat-xdk also flattens attachments onto the event (`attachmentType`
   * `media` | `url` | `post` | `unifiedCard`). Media is not a link.
   */
  attachments?: unknown;
  /**
   * Conversation key version this message and its media were encrypted under.
   * chat-xdk 0.8.1 names this `conversationKeyVersion`. 0.5.0 used `keyVersion`.
   */
  conversationKeyVersion?: string;
  conversation_key_version?: string;
  keyVersion?: string;
  key_version?: string;
  /** Media hash keys chat-xdk derives from attachments. */
  mediaHashes?: { source?: string; mediaHashKey?: string; media_hash_key?: string }[];
  media_hashes?: unknown;
  /**
   * Documented camelCase. chat-xdk 0.5 WASM leaves the tag as `change_type`
   * on the nested `change` object (`membersRemoved`, `membersAdded`).
   */
  changeType?: string;
  change_type?: string;
  memberIds?: string[];
  /** WASM field name beside `change_type`. Not `current_member_ids`. */
  member_ids?: string[];
  /** chat-xdk 0.8.1 `messageDeleted` targets. */
  sequenceIds?: string[];
  sequence_ids?: string[];
  change?: {
    changeType?: string;
    change_type?: string;
    memberIds?: string[];
    member_ids?: string[];
    [key: string]: unknown;
  };
  groupChange?: {
    changeType?: string;
    change_type?: string;
    memberIds?: string[];
    member_ids?: string[];
    [key: string]: unknown;
  };
}

export interface ConversationKeySet {
  /** version → raw 32-byte conversation key */
  keys: Record<string, Uint8Array>;
  latestVersion: string | null;
}

export interface DecryptEventsResult {
  messages: { event: DecryptedEvent; originalB64?: string }[];
  errors: Record<string, string>;
  /** Keys extracted while decrypting. Also feeds the WASM key cache when caching is on. */
  conversationKeys?: ConversationKeySet;
}

/**
 * Inline Chat media. `mediaType` omitted (or `1`) renders as a photo.
 * chat-xdk `MediaType`: 1 image, 2 gif, 3 video, 4 audio, 5 file, 6 svg.
 * Voice notes use 4. Do not set 5 (file); clients treat that as a download.
 */
export interface ChatMediaAttachment {
  mediaHashKey: string;
  width: number;
  height: number;
  /** Plaintext media size in bytes. */
  filesizeBytes: number;
  filename: string;
  /** Omit for an inline image. `1` image, `2` gif, `3` video, `4` audio. */
  mediaType?: number;
  /** Playback length. chat-xdk forwards this as `duration_millis`. */
  durationMillis?: number;
}

/** `media_type` for an inline Chat video. Images omit this field. */
export const CHAT_MEDIA_TYPE_VIDEO = 3;
/** `media_type` for an inline Chat audio clip (chat-xdk `MediaType::Audio`). */
export const CHAT_MEDIA_TYPE_AUDIO = 4;

/** `[startByte, endByte, entityType]`. `mention` tags an `@handle`. */
export type ChatEntity = [number, number, string];

export interface EncryptMessageOptions {
  conversationKey?: Uint8Array;
  conversationKeyVersion?: string;
  attachments?: ChatMediaAttachment[];
  entities?: ChatEntity[];
}

/** `encryptReply` adds the message this post threads under. */
export interface EncryptReplyOptions extends EncryptMessageOptions {
  /** Base64 raw signed event. The SDK derives the preview from it. */
  replyToEvent?: string;
  replyToSequenceId?: string;
  replyToSenderId?: string;
  replyToText?: string;
  /**
   * Base64 key-change events for a replied-to message under another
   * conversation-key version. chat-xdk 0.8.1 names this `replyToCkces`.
   */
  replyToCkces?: string[];
}

export interface SendPayload {
  messageId: string;
  encryptedContent: string;
  encodedEventSignature: string;
  /**
   * Base64 of the signed event that was just built. chat-xdk 0.8.1 returns
   * this as `eventB64`. File encryption uses it so the file key matches the
   * message, including a v1 message (`contents_encryption_version` 1).
   */
  eventB64?: string;
  /** `"7"` for a v0 send, `"10"` when `contents_encryption_version` is set. */
  signatureVersion?: string;
}

/** Encrypt one attachment after the message that names it has been built. */
export interface ChatMediaSealParams {
  plaintext: Uint8Array;
  eventB64: string;
  mediaHashKey: string;
  conversationKey?: Uint8Array;
  conversationKeyVersion?: string;
}

/** Decrypt one attachment using the message event that carries it. */
export interface ChatMediaOpenParams {
  encrypted: Uint8Array;
  eventB64: string;
  mediaHashKey: string;
  conversationKey?: Uint8Array;
  conversationKeyVersion?: string;
}

export interface ActionSignature {
  messageId: string;
  encodedMessageEventDetail: string;
  signature: string;
  signatureVersion: string;
  publicKeyVersion: string;
  signaturePayload?: string;
}

export interface PreparedKeyChange {
  conversationId: string;
  conversationKeyVersion: string;
  participantKeys: { userId: string; encryptedKey: string; publicKeyVersion: string }[];
  actionSignatures: ActionSignature[];
}

export interface PublicKeyMaterial {
  userId: string;
  publicKey: string;
  keyVersion: string;
}

/** The key this process can decrypt with (file or Juicebox), not "latest on the account". */
export interface LoadedChatIdentity {
  userId: string;
  version: string;
  /** Identity public key as registered, usually SPKI. */
  publicKey: string;
}

export interface ChatCipher {
  /** Set when the cipher was opened from a key file or a Juicebox unlock. */
  identity?: LoadedChatIdentity;
  /** Set when decrypt runs on a worker. Sync ciphers leave this unset. */
  readonly decryptOffThread?: boolean;
  setSigningKeys(keys: SigningKeyEntry[]): void;
  /**
   * `conversationKeys` are versions this process already unwrapped. Encrypt
   * still uses the newest. Decrypt uses whichever version the message names,
   * including versions older than the cipher's single in-memory cache slot.
   */
  decryptEvents(
    eventsB64: string[],
    signingKeys?: SigningKeyEntry[],
    conversationKeys?: ConversationKeySet,
  ): DecryptEventsResult;
  /**
   * True when `identityPublicKeySignature` is a valid binding of `signingPublicKey`
   * over the exact bytes of `identityPublicKey`.
   */
  verifyKeyBinding(
    identityPublicKey: string,
    signingPublicKey: string,
    identityPublicKeySignature: string,
  ): boolean;
  /** True when `publicKey` is the identity loaded in this process (SEC1 or SPKI). */
  matchesRegisteredKey(publicKey: string): boolean;
  loadedIdentity(): LoadedChatIdentity | undefined;
  encryptMessage(conversationId: string, text: string, options?: EncryptMessageOptions): SendPayload;
  /** Encrypt a reply to an existing Chat message. Same payload shape as `encryptMessage`. */
  encryptReply(conversationId: string, text: string, options?: EncryptReplyOptions): SendPayload;
  /** Streaming encrypt for Chat media (`encryptFileWithKey` / secretstream). */
  encryptStream(plaintext: Uint8Array, conversationKey: Uint8Array): Uint8Array;
  /**
   * Streaming decrypt for Chat media sealed under the conversation key.
   * Optional so test ciphers that only encrypt can omit it.
   */
  decryptStream?(encrypted: Uint8Array, conversationKey: Uint8Array): Uint8Array;
  /** Ciphertext length of `plaintextBytes`, before the message exists. */
  encryptedMediaSize?(plaintextBytes: number): number;
  /**
   * Seal a file for the message `eventB64` names. 0.8.1 derives the file
   * key from that message, so a v1 send and a v0 send both open.
   */
  encryptMediaForMessage?(params: ChatMediaSealParams): Uint8Array;
  /** Open a file with the message event. Covers v0 and v1 attachments. */
  decryptMediaForMessage?(params: ChatMediaOpenParams): Uint8Array;
  prepareMessageDelete(
    conversationId: string,
    sequenceIds: string[],
    deleteForAll: boolean,
  ): ActionSignature;
  prepareConversationKeyChange(params: {
    conversationId: string;
    publicKeys: PublicKeyMaterial[];
  }): PreparedKeyChange;
  signingPublicKey(): string;
}

/**
 * What {@link ChatService} accepts. A worker cipher returns promises from the
 * three methods that must not run on the Activity thread. A sync cipher's
 * methods are still assignable here.
 */
export interface RuntimeChatCipher {
  identity?: LoadedChatIdentity;
  readonly decryptOffThread?: boolean;
  setSigningKeys(keys: SigningKeyEntry[]): void | Promise<void>;
  decryptEvents(
    eventsB64: string[],
    signingKeys?: SigningKeyEntry[],
    conversationKeys?: ConversationKeySet,
  ): DecryptEventsResult | Promise<DecryptEventsResult>;
  verifyKeyBinding(
    identityPublicKey: string,
    signingPublicKey: string,
    identityPublicKeySignature: string,
  ): boolean | Promise<boolean>;
  matchesRegisteredKey(publicKey: string): boolean;
  loadedIdentity(): LoadedChatIdentity | undefined;
  encryptMessage(conversationId: string, text: string, options?: EncryptMessageOptions): SendPayload;
  encryptReply(conversationId: string, text: string, options?: EncryptReplyOptions): SendPayload;
  encryptStream(plaintext: Uint8Array, conversationKey: Uint8Array): Uint8Array;
  decryptStream?(encrypted: Uint8Array, conversationKey: Uint8Array): Uint8Array;
  encryptedMediaSize?(plaintextBytes: number): number;
  encryptMediaForMessage?(params: ChatMediaSealParams): Uint8Array;
  decryptMediaForMessage?(params: ChatMediaOpenParams): Uint8Array;
  prepareMessageDelete(
    conversationId: string,
    sequenceIds: string[],
    deleteForAll: boolean,
  ): ActionSignature;
  prepareConversationKeyChange(params: {
    conversationId: string;
    publicKeys: PublicKeyMaterial[];
  }): PreparedKeyChange;
  signingPublicKey(): string;
}
