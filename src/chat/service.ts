import {
  CHAT_IMAGES_PER_MESSAGE,
  deliverImageBatches,
  imageBatchShouldSplit,
  readImageSendRateLimit,
  uploadImageSlot,
  type SendImagesOptions,
  type SendImagesResult,
} from "../x/image-attachments.js";
import { createChatHistory } from "../bot/chat-history.js";
import { log } from "../log.js";
import {
  archiveCursorPassIds,
  DEFAULT_ARCHIVE_DECRYPT_RETRY_MINUTES,
  DEFAULT_ARCHIVE_DECRYPT_RETRY_POLLS,
  isKeyRotationGroupChange,
  UNDECRYPTABLE_TEXT,
} from "./archive-cursor.js";
import {
  ChatMediaKeyMissingError,
  chatMediaKindFromType,
  type LocalChatMedia,
} from "./media-backup.js";
import {
  CHAT_INACCESSIBLE_BACKOFF_MS,
  CHAT_INACCESSIBLE_RECHECK_MS,
  ChatConversationInaccessibleError,
  isConversationInaccessibleError,
  isNotAMemberError,
} from "./inaccessible.js";
import type { Store } from "../store.js";
import {
  CHAT_DELETE_BATCH_LIMIT,
  deleteErrorStatus,
  deleteRetryAfterMs,
  emptyDeleteBatch,
  formatDeleteOkLog,
  isDeletePermissionError,
} from "./delete-batch.js";
import type {
  DeleteBatchResult,
  DeleteHint,
  DeleteResult,
  DeleteTarget,
  DmEvent,
  MediaCaption,
  OutboundAudio,
  OutboundImage,
  OutboundVideo,
  SendMessageResult,
} from "../types.js";
import {
  DECRYPT_SIGNING_KEY_WARN_INTERVAL_MS,
  isMissingSigningKeyError,
  logCollapsedWarning,
  logDecryptErrors,
} from "./decrypt-log.js";
import {
  MISSING_KEY_VERSION_ATTEMPTS,
  isMissingConversationKeyError,
  latestKeyVersion,
  mergeConversationKeySets,
  missingConversationKeyVersion,
  missingKeyFetchCooldownMs,
} from "./conversation-keys.js";
import { isChatGroupId, watermarkKey } from "./ids.js";
import { groupIdsFromInboxPage } from "./listen.js";
import {
  CHAT_MEDIA_TYPE_AUDIO,
  CHAT_MEDIA_TYPE_VIDEO,
  type ChatCipher,
  type RuntimeChatCipher,
  type ChatMediaAttachment,
  type ConversationKeySet,
  type DecryptEventsResult,
  type EncryptMessageOptions,
  type EncryptReplyOptions,
  type SendPayload,
  type SigningKeyEntry,
} from "./cipher.js";
import { loadWasmModule } from "./wasm-engine.js";
import type { ChatHttp, RawChatEvent, RawChatEventsPage } from "./http.js";
import { chatEventToDm, cipherReplayKey } from "./normalize.js";
import {
  newestRawId,
  newerOnNewestPage,
  nextWatermarkId,
  normalizeChatPage,
  rawEventsAfterWatermark,
} from "./raw.js";
import {
  DECRYPT_KEY_REFRESH_MIN_MS,
  EMPTY_REMOTE_PUBLIC_KEY_TTL_MS,
  REMOTE_PUBLIC_KEY_TTL_MS,
  formatPublicKeyFetchedAt,
  loadRemoteKeyCache,
  saveRemoteKeyCache,
  type CachedConversationKey,
  type CachedRemoteUser,
  type MissingKeyFetchRecord,
} from "./remote-key-cache.js";
import { boundSigningEntries, boundSigningEntriesAsync } from "./signing-keys.js";
import { DecryptNegativeCache, negativeDecryptKeys } from "./decrypt-negative.js";
import { selectSigningKeys, signingKeyFingerprint } from "./signing-subset.js";
import {
  addConversationKeysBody,
  deleteMessagesBody,
  latestPublicKey,
  sendMessageBody,
  type RemotePublicKey,
} from "./wire.js";

const MAX_CATCHUP_PAGES = 4;
/** One INFO summary of public_keys fetches. Not one line per user. */
export const DEFAULT_PUBLIC_KEY_SUMMARY_INTERVAL_MS = 60 * 60 * 1000;
const MIN_PUBLIC_KEY_SUMMARY_INTERVAL_MS = 60 * 1000;
/** setInterval delays above this are treated as 1ms by Node. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Key-change blobs kept for a later decrypt. This is not an HTTP retry loop. */
const MAX_PENDING_KEY_BLOBS = 80;
/** Activity `created_at` and the events-list copy of the same message can differ by this much. */
const MUTED_SNOWFLAKE_WINDOW_MS = 5_000;
/** One events-list page when an Activity UUID has to be matched to a snowflake. */
const MUTED_LOOKUP_MAX_RESULTS = 50;
const SNOWFLAKE_ID = /^\d+$/;

/**
 * Max length of the base64 raw event passed as `replyToEvent`.
 *
 * chat-xdk embeds that signed event in the reply so recipients can validate
 * the preview. A message that is already a reply contains its parent, so
 * each hop of a reply-to-reply chain grows by about the parent length.
 * Fixture sizes in `tests/fixtures/sdk_vectors.json`: a text message is 428
 * bytes and a reply to it is 980. Encrypting a reply copies the parent into
 * the ciphertext and adds about 380 bytes (428 → 808, 980 → 1360). X then
 * rejects the POST with 400 "Message is too large". A live blackjack chain
 * (`!blackjack`, then `hit`, then `stand`) dies on that third reply.
 *
 * 4096 stays above the fixture message, the fixture reply, and a normal
 * command quote, and stops embedding once a nested raw event has pushed the
 * parent past a few kilobytes. The sequence id, sender, and preview text
 * still thread the reply. Override with `CHAT_REPLY_EVENT_MAX_BYTES`
 * (a non-negative integer). Anything else uses this default.
 */
export const DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES = 4096;

/** `CHAT_REPLY_EVENT_MAX_BYTES`, or {@link DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES}. */
export function chatReplyEventMaxBytes(): number {
  const raw = process.env.CHAT_REPLY_EVENT_MAX_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return DEFAULT_CHAT_REPLY_EVENT_MAX_BYTES;
  return parsed;
}

/** How much of the parent quote `encryptReply` should carry. */
type ReplyQuote = "bounded" | "preview" | "none";

/**
 * X's 400 `{"errors":[{"message":"Message is too large"}]}` on
 * `POST /2/chat/conversations/:id/messages`. Other 400s are not this.
 */
export function isChatMessageTooLarge(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!/message is too large/i.test(message)) return false;
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 400) return true;
    if (typeof status === "number") return false;
  }
  return /\b400\b/.test(message);
}

export interface ChatServiceOptions {
  /**
   * Disk cache for member public keys and recovered conversation keys.
   * Unset keeps this process memory-only (unit tests). Not the identity file.
   */
  remoteKeyCachePath?: string;
  now?: () => number;
  /** Test hook. Production waits with setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  remoteKeyTtlMs?: number;
  emptyRemoteKeyTtlMs?: number;
  decryptRefreshMinMs?: number;
  /**
   * Polls that may hold the cursor for one missing conversation-key version.
   * Default is {@link MISSING_KEY_VERSION_ATTEMPTS}.
   */
  missingKeyAttempts?: number;
  /**
   * How often to log one public_keys summary. Default is 60 minutes.
   * The timer is unref'd so a short script is not held open.
   */
  publicKeySummaryIntervalMs?: number;
  /**
   * `BOT_OWNER_ID`. Together with `globalAdminIds` and per-group admins,
   * this sender is not mute-deleted when their ciphertext will not decrypt.
   */
  ownerId?: string;
  /** `ADMIN_IDS`. Per-group admins are read from the store. */
  globalAdminIds?: readonly string[];
  /**
   * Plaintext the bot just attached. Called after X accepts the send.
   * Must not throw; media backup records the file without a download.
   */
  onLocalMedia?: (media: LocalChatMedia) => void;
  /**
   * Archive-only. Permanent decrypt failures do not pin the live cursor, and
   * the live read does not page backward once the watermark is on the newest page.
   */
  archiveCursor?: boolean;
  /** Transient failures hold the cursor for this many polls. Archive-only. Default 8. */
  archiveDecryptRetryPolls?: number;
  /** Transient failures hold the cursor for this many milliseconds. Archive-only. Default 10 minutes. */
  archiveDecryptRetryMs?: number;
}

interface DecryptBatch {
  events: DmEvent[];
  errors: Record<string, string>;
  errorsByBlob: Map<string, string>;
  raws: RawChatEvent[];
  /** Group changes that decrypted as key rotation and are not messages. */
  keyRotationIds: string[];
}

export interface ChatPull {
  newestId?: string;
  /**
   * Set when the cursor should move. Absent when every new ciphertext failed
   * to decrypt — the poller must not skip those events.
   */
  watermarkId?: string;
  events: DmEvent[];
}

export class ChatService {
  private readonly signingByUser = new Map<string, SigningKeyEntry[]>();
  /**
   * Member signing keys for one conversation. Invalidated when any user's
   * keys change. Page senders are appended per call and are not cached.
   */
  private readonly memberKeyCache = new Map<string, { stamp: string; keys: SigningKeyEntry[] }>();
  /** Verification failures skipped until that sender's signing keys change. */
  private readonly negativeDecrypt = new DecryptNegativeCache();
  /** Worker-side key binding. Decrypt waits so it sees the keys just stored. */
  private keysReady: Promise<void> = Promise.resolve();
  private readonly remoteByUser = new Map<string, RemotePublicKey[]>();
  /** When each user's public_keys list was last fetched successfully. */
  private readonly remoteFetchedAt = new Map<string, number>();
  /** Earliest time a decrypt failure may refresh this user's keys. */
  private readonly forceRefreshAfter = new Map<string, number>();
  /**
   * Last time an ECDSA / signature-verification failure refreshed this sender.
   * The next refresh waits {@link decryptRefreshMinMs}.
   */
  private readonly signatureRefreshedAt = new Map<string, number>();
  /** Archive-only. Permanent decrypt failures do not pin the live cursor. */
  private readonly archiveCursor: boolean;
  private readonly archiveDecryptRetryPolls: number;
  private readonly archiveDecryptRetryMs: number;
  /** Transient decrypt failures, keyed by conversation and event id. */
  private readonly archiveHolds = new Map<string, { polls: number; sinceMs: number }>();
  /** Successful public_keys writes. A cache hit does not increment this. */
  private readonly remoteFetchGeneration = new Map<string, number>();
  private readonly ownerId: string;
  private readonly globalAdminIds: readonly string[];
  /**
   * `fetchedAt` of a refresh that already ran because decrypt failed.
   * Further decrypt errors wait until the TTL replaces that fetch.
   */
  private readonly decryptRefreshedAt = new Map<string, number>();
  private readonly membersLoaded = new Set<string>();
  private readonly membersByConversation = new Map<string, string[]>();
  /** After a 404 not-a-participant / conversation-not-found, skip until this time. */
  private readonly inaccessibleUntil = new Map<string, number>();
  /**
   * Earliest `now()` an Activity sighting may call X again after a recheck
   * confirmed this conversation is still inaccessible. A poll 404 does not
   * set this, so the next push rechecks at once.
   */
  private readonly sightingNotBefore = new Map<string, number>();
  /** In-flight Activity membership rechecks. A burst of pushes shares one GET. */
  private readonly sightingRecheck = new Map<string, Promise<boolean>>();
  private readonly bindingWarned = new Set<string>();
  private readonly tokens = new Map<string, string>();
  /** Key-change blobs whose decrypt did not report an error. Failures are retried. */
  private readonly seenKeyEvents = new Set<string>();
  /**
   * Key-change events this process has unwrapped, per conversation.
   * `encryptReply` passes them as `replyToCkces` when the quoted message
   * was sealed under another conversation-key version.
   */
  private readonly keyChangeBlobs = new Map<string, string[]>();
  /**
   * Every conversation-key version this process has unwrapped.
   * Outbound encrypt uses the newest. Decrypt uses the version the message names.
   */
  private readonly conversationKeys = new Map<string, Map<string, Uint8Array>>();
  /** Polls spent trying to fetch one conversation-id + key-version pair. */
  private readonly missingKeyAttempts = new Map<string, number>();
  private readonly gaveUpKeyVersions = new Set<string>();
  private readonly skippedDecryptLogged = new Set<string>();
  /**
   * Older-page cursor for a missing KeyChange. At most one extra GET per
   * conversation per poll, and only for versions whose fetch cooldown has
   * expired. `fetched` is set once an older page has actually been read.
   */
  private readonly keyHunt = new Map<string, { nextToken?: string; exhausted: boolean; fetched: boolean }>();
  /** Key-change blobs from older pages that have not unwrapped yet. */
  private readonly pendingKeyBlobs = new Map<string, string[]>();
  /**
   * Persisted outcome of a missing-key events fetch, keyed by conversation
   * then key version. While `retryAt` is in the future that pair is not fetched.
   */
  private readonly missingKeyFetches = new Map<string, Map<string, MissingKeyFetchRecord>>();
  /** After public_keys 429/402, skip further fetches until this time. */
  private publicKeyBlockedUntil = 0;
  /** After a delete 429/402, skip further delete calls until this time. */
  private deleteBlockedUntil = 0;
  /** After an events-list 429/402 while resolving a muted snowflake. */
  private mutedLookupBlockedUntil = 0;
  /**
   * Sequence ids handed to the engine for a muted decrypt fallback.
   * A later sight of the same id is not posted to X again.
   */
  private readonly muteDeleteIds = new Set<string>();
  /** Mute sequence ids X already accepted. A second delete is a no-op. */
  private readonly muteDeletedIds = new Set<string>();
  /**
   * Last successful public_keys GET. Seeded from the newest cached `fetched_at`
   * so a restart does not look like the route has been idle.
   */
  private lastPublicKeySuccessAt?: number;
  /** Successful public_keys GETs since this process started. Cache hits are not included. */
  private publicKeyFetchesOk = 0;
  /** Failed public_keys GETs since this process started. A backoff skip is not a fetch. */
  private publicKeyFetchesFailed = 0;
  /** Fetches since the last summary. Reset when that line is logged. */
  private publicKeyWindowOk = 0;
  private publicKeyWindowFailed = 0;
  /** Earliest `now()` that may log the next summary. */
  private nextPublicKeySummaryAt = 0;
  private readonly publicKeySummaryIntervalMs: number;
  private readonly remoteKeyCachePath?: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly remoteKeyTtlMs: number;
  private readonly emptyRemoteKeyTtlMs: number;
  private readonly decryptRefreshMinMs: number;
  private readonly missingKeyAttemptLimit: number;
  private localMedia?: (media: LocalChatMedia) => void;

  /**
   * In-memory public_keys / decrypt cache. Does not fetch and does not read disk.
   * Startup loads the disk cache into these maps before any public_keys request.
   * `backoffMs` is how long new signing-key loads stay blocked after a 429/402.
   */
  publicKeyHealth(nowMs = Date.now()): {
    cachedUsers: number;
    signingKeys: number;
    conversationKeys: number;
    backoffMs: number;
    lastSuccessAtMs?: number;
    fetchesOk: number;
    fetchesFailed: number;
  } {
    let signingKeys = 0;
    for (const entries of this.signingByUser.values()) signingKeys += entries.length;
    let conversationKeys = 0;
    for (const ring of this.conversationKeys.values()) conversationKeys += ring.size;
    return {
      cachedUsers: this.remoteByUser.size,
      signingKeys,
      conversationKeys,
      backoffMs: Math.max(0, this.publicKeyBlockedUntil - nowMs),
      lastSuccessAtMs: this.lastPublicKeySuccessAt,
      fetchesOk: this.publicKeyFetchesOk,
      fetchesFailed: this.publicKeyFetchesFailed,
    };
  }

  /** Replace the outbound-media hook. Production sets this once the backup exists. */
  setLocalMediaHandler(handler: ((media: LocalChatMedia) => void) | undefined): void {
    this.localMedia = handler;
  }

  /**
   * True when this process can decrypt media for the conversation.
   * A named version must be that version. An omitted version means any cached key.
   */
  hasMediaKey(conversationId: string, keyVersion?: string): boolean {
    const ring = this.conversationKeys.get(conversationId);
    if (!ring || ring.size === 0) return false;
    const version = keyVersion?.trim();
    if (!version) return true;
    return ring.has(version);
  }

  /**
   * Decrypt one downloaded Chat attachment.
   * A message event opens a v1 file (`contents_encryption_version`) and a v0
   * file. `decryptStream` is the conversation-key fallback for a file sealed
   * before that event was kept.
   */
  decryptChatMedia(
    conversationId: string,
    keyVersion: string | undefined,
    ciphertext: Uint8Array,
    context?: { encodedEvent?: string; mediaHashKey?: string },
  ): Uint8Array {
    const ring = this.conversationKeys.get(conversationId);
    const version = keyVersion?.trim();
    const key = version ? ring?.get(version) : this.latestConversationKey(conversationId)?.key;
    if (!key || key.byteLength === 0) throw new ChatMediaKeyMissingError();
    const encoded = context?.encodedEvent?.trim();
    const hash = context?.mediaHashKey?.trim();
    const open = this.cipher.decryptMediaForMessage;
    let opened: unknown;
    if (encoded && hash && open) {
      try {
        return open.call(this.cipher, {
          encrypted: ciphertext,
          eventB64: encoded,
          mediaHashKey: hash,
          conversationKey: key,
          ...(version ? { conversationKeyVersion: version } : {}),
        });
      } catch (error) {
        opened = error;
      }
    }
    const decrypt = this.cipher.decryptStream;
    if (!decrypt) {
      if (opened instanceof Error) throw opened;
      throw new Error("Chat cipher cannot decrypt media.");
    }
    try {
      return decrypt.call(this.cipher, ciphertext, key);
    } catch (error) {
      if (opened instanceof Error) throw opened;
      throw error;
    }
  }

  /** How long delete calls stay blocked after a 429/402. Zero when X can be called. */
  deleteBackoffMs(nowMs = this.now()): number {
    return Math.max(0, this.deleteBlockedUntil - nowMs);
  }

  /**
   * True while a 404 established that this account is not a participant.
   * Expired entries are dropped so the next poll can retry.
   */
  isConversationInaccessible(conversationId: string, nowMs = this.now()): boolean {
    const until = this.inaccessibleUntil.get(conversationId);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.inaccessibleUntil.delete(conversationId);
      return false;
    }
    return true;
  }

  /** Inbox discovery or a non-ciphertext Activity signal saw this group again. */
  clearConversationInaccessible(conversationId: string): void {
    this.inaccessibleUntil.delete(conversationId);
    this.sightingNotBefore.delete(conversationId);
  }

  /**
   * Activity named this conversation.
   * A group with no skip marker is unchanged.
   * A skipped group gets one member read when the recheck window has elapsed.
   * True means the caller should decrypt this event. False means X still says
   * this account is not a participant, or a recent check failed and its backoff
   * has not elapsed. No further Chat call is made in that case.
   */
  async considerConversationSighting(conversationId: string): Promise<boolean> {
    if (!this.isConversationInaccessible(conversationId)) return true;
    const notBefore = this.sightingNotBefore.get(conversationId) ?? 0;
    if (this.now() < notBefore) return false;
    const existing = this.sightingRecheck.get(conversationId);
    if (existing) return existing;
    const pending = this.runSightingRecheck(conversationId);
    this.sightingRecheck.set(conversationId, pending);
    try {
      return await pending;
    } finally {
      if (this.sightingRecheck.get(conversationId) === pending) {
        this.sightingRecheck.delete(conversationId);
      }
    }
  }

  private async runSightingRecheck(conversationId: string): Promise<boolean> {
    try {
      const ids = await this.http.getMemberIds(conversationId);
      this.membersByConversation.set(conversationId, ids);
      this.membersLoaded.delete(conversationId);
      this.clearConversationInaccessible(conversationId);
      log.info(
        `Chat group ${conversationId} is reachable again; an Activity event cleared the not-a-participant skip.`,
      );
      return true;
    } catch (error) {
      const wait = rateLimitWaitMs(error);
      if (wait !== undefined) {
        this.sightingNotBefore.set(conversationId, this.now() + wait);
        log.warn(
          `Activity access check for ${conversationId} was rate limited; next check in ${wait}ms.`,
        );
        return false;
      }
      if (this.noteInaccessible(conversationId, error)) {
        this.sightingNotBefore.set(conversationId, this.now() + CHAT_INACCESSIBLE_RECHECK_MS);
        const seconds = Math.max(1, Math.round(CHAT_INACCESSIBLE_RECHECK_MS / 1000));
        log.info(
          `Activity rechecked Chat group ${conversationId}; this account is still not a participant. Next access check in ${seconds}s.`,
        );
        return false;
      }
      this.sightingNotBefore.set(conversationId, this.now() + CHAT_INACCESSIBLE_RECHECK_MS);
      log.warn(`Activity access check failed for ${conversationId}`, error);
      return false;
    }
  }

  private noteInaccessible(conversationId: string, error: unknown): boolean {
    if (!isConversationInaccessibleError(error)) return false;
    const already = this.isConversationInaccessible(conversationId);
    this.inaccessibleUntil.set(conversationId, this.now() + CHAT_INACCESSIBLE_BACKOFF_MS);
    if (!already) {
      const hours = Math.max(1, Math.round(CHAT_INACCESSIBLE_BACKOFF_MS / 3_600_000));
      log.warn(
        `Skipping Chat group ${conversationId}; this account is not a participant or the conversation was not found. Retrying in ${hours}h, or sooner when Activity delivers an event.`,
      );
    }
    return true;
  }


  constructor(
    private readonly http: ChatHttp,
    private readonly cipher: RuntimeChatCipher,
    private readonly store: Store,
    options?: ChatServiceOptions,
  ) {
    this.remoteKeyCachePath = options?.remoteKeyCachePath;
    this.now = options?.now ?? Date.now;
    this.sleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.remoteKeyTtlMs = options?.remoteKeyTtlMs ?? REMOTE_PUBLIC_KEY_TTL_MS;
    this.emptyRemoteKeyTtlMs = options?.emptyRemoteKeyTtlMs ?? EMPTY_REMOTE_PUBLIC_KEY_TTL_MS;
    this.decryptRefreshMinMs = options?.decryptRefreshMinMs ?? DECRYPT_KEY_REFRESH_MIN_MS;
    const attempts = options?.missingKeyAttempts;
    this.missingKeyAttemptLimit =
      typeof attempts === "number" && Number.isFinite(attempts) && attempts >= 1
        ? Math.floor(attempts)
        : MISSING_KEY_VERSION_ATTEMPTS;
    this.publicKeySummaryIntervalMs = resolvePublicKeySummaryIntervalMs(options?.publicKeySummaryIntervalMs);
    this.ownerId = options?.ownerId?.trim() ?? "";
    this.globalAdminIds = options?.globalAdminIds ?? [];
    this.localMedia = options?.onLocalMedia;
    this.archiveCursor = options?.archiveCursor === true;
    const retryPolls = options?.archiveDecryptRetryPolls;
    this.archiveDecryptRetryPolls =
      typeof retryPolls === "number" && Number.isFinite(retryPolls) && retryPolls >= 1
        ? Math.floor(retryPolls)
        : DEFAULT_ARCHIVE_DECRYPT_RETRY_POLLS;
    const retryMs = options?.archiveDecryptRetryMs;
    this.archiveDecryptRetryMs =
      typeof retryMs === "number" && Number.isFinite(retryMs) && retryMs >= 1
        ? Math.floor(retryMs)
        : DEFAULT_ARCHIVE_DECRYPT_RETRY_MINUTES * 60_000;
    this.nextPublicKeySummaryAt = this.now() + this.publicKeySummaryIntervalMs;
    if (this.remoteKeyCachePath) this.hydrateRemoteKeyCache();
    this.armPublicKeySummary();
  }

  /**
   * Fetch the newest page (and older pages until the watermark is found).
   * Ciphertext at or before the watermark is not decrypted again. Ciphertext
   * newer than the watermark that fails to decrypt is retried next poll — the
   * cursor does not move past it. A muted non-admin is the exception: when the
   * envelope has a sender id and a deletable sequence id (the envelope
   * `sequence_id`, a numeric event id, or a snowflake resolved from the events
   * list), that message is returned so the engine can delete it, and the cursor
   * moves past it. A failure that names a conversation-key
   * version this process does not hold triggers at most one older-page fetch
   * for this conversation on this poll. Each version is fetched once, then
   * waits out the cooldown stored beside the remote keys. After that version
   * is given up, the cursor moves past the ciphertext.
   * Returns moderation events strictly newer than `watermarkId`, oldest first.
   */
  async pullNew(
    conversationId: string,
    watermarkId: string | undefined,
    maxResults: number,
  ): Promise<ChatPull> {
    if (this.isConversationInaccessible(conversationId)) {
      return { events: [] };
    }
    let pages: RawChatEventsPage[];
    try {
      pages = await this.loadPages(conversationId, watermarkId, maxResults);
    } catch (error) {
      if (this.noteInaccessible(conversationId, error)) {
        throw new ChatConversationInaccessibleError(conversationId, error);
      }
      throw error;
    }
    const newestId = newestRawId(pages[0]);
    const newer = rawEventsAfterWatermark(pages, watermarkId);
    const onlyEncoded = new Set<string>();
    for (const raw of newer) {
      if (raw.encoded_event) onlyEncoded.add(raw.encoded_event);
    }
    // First sight of a conversation seeds the watermark in the poller and does not replay.
    // Check membership so a group this account left is skipped, but do not fetch
    // public keys: nothing on this page is decrypted.
    if (watermarkId === undefined) {
      try {
        await this.http.getMemberIds(conversationId);
      } catch (error) {
        if (rateLimitWaitMs(error) !== undefined) throw error;
        if (this.noteInaccessible(conversationId, error)) {
          throw new ChatConversationInaccessibleError(conversationId, error);
        }
      }
      return { newestId, events: [], watermarkId: newestId ?? "empty" };
    }
    if (this.catchupWalk.get(conversationId)?.watermark === watermarkId) {
      return { newestId, events: [] };
    }

    let batch = await this.decryptPageBatch(conversationId, pages, {
      onlyEncoded,
      logErrors: false,
      recoverMuted: true,
      eventsList: true,
    });
    const openMissing = () =>
      missingVersionsOn(newer, batch.errorsByBlob).filter(
        (version) => !this.gaveUpKeyVersions.has(missingKeyAttemptId(conversationId, version)),
      );
    const newestIds = (pages[0]?.data ?? [])
      .map((event) => event.id)
      .filter((id): id is string => Boolean(id));
    const watermarkOnNewest =
      watermarkId === "empty" || newestIds.includes(watermarkId);
    let open = openMissing();
    // Archive mode does not walk older pages once the live cursor is already
    // on the newest page. A member with no signing key must not trigger that.
    if (this.archiveCursor && watermarkOnNewest) {
      open = [];
    }
    if (open.length > 0) {
      const sought = open.filter((version) => !this.missingKeyFetchCoolingDown(conversationId, version));
      const versionsBefore = this.conversationKeys.get(conversationId)?.size ?? 0;
      let forced: string[] = [];
      let didFetch = false;
      if (sought.length > 0 && !this.publicKeyBackoffActive()) {
        try {
          const hunted = await this.huntMissingConversationKeys(conversationId, pages, maxResults);
          forced = hunted.blobs;
          didFetch = hunted.didFetch;
        } catch (error) {
          if (rateLimitWaitMs(error) !== undefined) {
            const wait = rateLimitWaitMs(error) ?? 15_000;
            this.publicKeyBlockedUntil = Math.max(this.publicKeyBlockedUntil, this.now() + wait);
            throw error;
          }
          this.noteMissingKeyFetches(conversationId, sought, "failed");
          throw error;
        }
      } else {
        forced = this.pendingKeyBlobs.get(conversationId) ?? [];
      }
      const learned = (this.conversationKeys.get(conversationId)?.size ?? 0) > versionsBefore;
      if (learned || forced.length > 0) {
        batch = await this.decryptPageBatch(conversationId, pages, {
          onlyEncoded,
          logErrors: false,
          forceKeyEvents: forced,
          recoverMuted: true,
          eventsList: true,
        });
      }
      if (didFetch) this.noteMissingKeyFetches(conversationId, sought, "not_found");
      open = openMissing();
      const blocked = this.publicKeyBackoffActive();
      for (const version of open) {
        if (blocked && !this.missingKeyFetchCoolingDown(conversationId, version)) continue;
        this.noteMissingKeyAttempt(conversationId, version);
      }
    }
    if (openMissing().length === 0) {
      this.keyHunt.delete(conversationId);
      this.pendingKeyBlobs.delete(conversationId);
    }
    this.reportDecryptErrors(conversationId, batch);

    const newIds = new Set(newer.map((raw) => raw.id).filter((id): id is string => Boolean(id)));
    const fresh = batch.events.filter((event) => newIds.has(event.id));
    const decryptedIds = new Set(fresh.map((event) => event.id));
    for (const raw of newer) {
      if (!raw.id || !raw.encoded_event || decryptedIds.has(raw.id)) continue;
      const message = batch.errorsByBlob.get(raw.encoded_event);
      const version = message ? missingConversationKeyVersion(message) : undefined;
      if (!version) continue;
      if (!this.gaveUpKeyVersions.has(missingKeyAttemptId(conversationId, version))) continue;
      this.warnSkippedCiphertext(conversationId, raw, version);
      decryptedIds.add(raw.id);
    }
    const tip = newerOnNewestPage(pages[0], watermarkId);
    let passIds = decryptedIds;
    if (this.archiveCursor) {
      const decided = archiveCursorPassIds({
        raws: tip,
        decryptedIds,
        errorsByEncoded: batch.errorsByBlob,
        keyRotationIds: new Set(batch.keyRotationIds),
        holds: this.archiveHolds,
        holdKey: (eventId) => `${conversationId}\0${eventId}`,
        nowMs: this.now(),
        limits: { polls: this.archiveDecryptRetryPolls, maxMs: this.archiveDecryptRetryMs },
      });
      passIds = decided.passIds;
      this.noteArchiveUndecryptable(conversationId, tip, decided.finalizedIds);
      if (decided.hold) {
        log.debug(
          `Archive cursor held at ${decided.hold.eventId} in ${conversationId}: ${decided.hold.reason}`,
        );
      }
    }
    // Only the newest page may hold the live cursor. A decrypt failure on an
    // older page fetched to find the watermark must not pin it, or every later
    // poll re-walks that gap and never follows the tip. Archive mode steps
    // past every non-transient outcome on that newest page and stops only
    // for a transient decrypt error that is still inside its retry window.
    return {
      newestId,
      events: fresh.reverse(),
      watermarkId: nextWatermarkId(tip, passIds, watermarkId),
    };
  }

  /** One placeholder row per event the archive cursor will not retry. */
  private noteArchiveUndecryptable(
    conversationId: string,
    raws: readonly { id?: string; sender_id?: string; created_at?: string }[],
    eventIds: readonly string[],
  ): void {
    if (eventIds.length === 0) return;
    const byId = new Map(raws.map((raw) => [raw.id, raw]));
    try {
      const history = createChatHistory(this.store.db);
      for (const eventId of eventIds) {
        const raw = byId.get(eventId);
        history.observe({
          id: eventId,
          eventType: "MessageCreate",
          conversationId,
          ...(raw?.created_at ? { createdAt: raw.created_at } : {}),
          ...(raw?.sender_id ? { senderId: raw.sender_id } : {}),
          participantIds: [],
          participants: [],
          text: UNDECRYPTABLE_TEXT,
          mentions: [],
        });
      }
      log.info(
        `Archive cursor skipped ${eventIds.length} undecryptable event(s) in ${conversationId}.`,
      );
    } catch (error) {
      log.warn(`Archive cursor could not record an undecryptable event in ${conversationId}`, error);
    }
  }

  /**
   * One Activity push (`chat.received`). Same decrypt path as a poll page:
   * key-change blobs first, then `encoded_event`.
   */
  async ingestActivity(input: {
    conversationId: string;
    raw: RawChatEvent;
    keyEvents: string[];
  }): Promise<DmEvent[]> {
    const page: RawChatEventsPage = {
      data: [input.raw],
      meta: { conversation_key_events: input.keyEvents },
    };
    return this.decryptPages(input.conversationId, [normalizeChatPage(page)], { recoverMuted: true });
  }

  /**
   * One page of `GET /2/chat/conversations`, reduced to encrypted group ids.
   * `supported` is false when this HTTP client has no inbox call.
   */
  async listInboxGroupIds(params: {
    maxResults?: number;
    paginationToken?: string;
  }): Promise<{ ids: string[]; nextToken?: string; supported: boolean }> {
    if (!this.http.listConversations) return { ids: [], supported: false };
    const page = await this.http.listConversations(params);
    const parsed = groupIdsFromInboxPage(page);
    return { ...parsed, supported: true };
  }

  async listHistory(params: {
    conversationId: string;
    maxResults?: number;
    paginationToken?: string;
  }): Promise<{ events: DmEvent[]; nextToken?: string; decryptIncomplete?: boolean }> {
    const page = await this.http.getConversationEvents(params.conversationId, {
      maxResults: params.maxResults,
      paginationToken: params.paginationToken,
    });
    const batch = await this.decryptPageBatch(params.conversationId, [page]);
    const decryptIncomplete = batch.raws.some(
      (raw) => Boolean(raw.encoded_event && batch.errorsByBlob.has(raw.encoded_event)),
    );
    return {
      events: batch.events,
      nextToken: page.meta?.next_token,
      ...(decryptIncomplete ? { decryptIncomplete: true } : {}),
    };
  }

  async sendText(
    conversationId: string,
    text: string,
    caption?: MediaCaption,
  ): Promise<SendMessageResult> {
    return this.postOutbound(conversationId, text, caption, undefined, (error) => {
      const message = error instanceof Error ? error.message : String(error);
      return new Error(
        `Cannot encrypt a Chat reply in ${conversationId}: ${message}. The bot needs a verified KeyChange (meta.conversation_key_events) wrapped to its registered public key. If this account was added before \`npm run chat:register\`, run \`npm run chat:rotate -- ${conversationId} --confirm\` so a new key is wrapped for every current member.`,
      );
    });
  }

  /**
   * Send an inline Chat photo (conversation bubble, not a file/document).
   * Mirrors xdevplatform/xchat-agent-skeleton: encryptStream, then
   * POST /2/chat/media/upload/*, then encryptMessage with attachment_type
   * "media" and media_type omitted so clients treat it as an image.
   * Throws on failure so the caller can post the https URL as text.
   * Does not use classic DM `dm_image`.
   *
   * `encryptMessage` requires a text argument. chat-xdk accepts `""`
   * (`build_message_content` still emits a payload). A caption, when set,
   * is that text (an `@handle` for adult posts) and is not an 18+ label.
   */
  async sendImage(conversationId: string, image: OutboundImage): Promise<SendMessageResult> {
    const bytes = image.bytes;
    if (!bytes || bytes.byteLength === 0) {
      throw new Error("No image bytes to attach to Chat.");
    }
    const inspected = await inspectChatImage(bytes, image.mimeType);
    return this.sendChatMedia(
      conversationId,
      bytes,
      {
        width: inspected.width,
        height: inspected.height,
        filename: inspected.filename,
      },
      image.caption,
    );
  }

  /**
   * Several inline photos on as few Chat messages as X will take.
   * Each file is encrypted and uploaded on its own. One `encryptMessage`
   * lists up to `CHAT_IMAGES_PER_MESSAGE` attachments. Filenames are
   * numbered when there is more than one image, because clients cache
   * decrypted media by filename. A 429 or 402 stops the rest. A 400
   * `Message is too large` splits the message in half.
   */
  async sendImages(
    conversationId: string,
    images: readonly OutboundImage[],
    options?: SendImagesOptions,
  ): Promise<SendImagesResult> {
    const latest = this.latestConversationKey(conversationId);
    if (!latest) {
      throw new Error(
        `No conversation key cached for ${conversationId}. The bot must decrypt a KeyChange before sending Chat media.`,
      );
    }
    const prepared: {
      attachment: ChatMediaAttachment;
      bytes: Uint8Array;
      source?: OutboundImage;
    }[] = [];
    let skippedSealed = 0;
    let uploadLimited: SendImagesResult["rateLimited"];
    let index = 0;
    const numberNames = images.length > 1;
    for (const image of images) {
      const slot = await uploadImageSlot(
        image,
        async (current) => {
          const bytes = current.bytes;
          if (!bytes || bytes.byteLength === 0) return undefined;
          index += 1;
          const inspected = await inspectChatImage(bytes, current.mimeType);
          if (this.sealsMediaWithMessage()) {
            const size = this.cipher.encryptedMediaSize!(bytes.byteLength);
            return {
              bytes,
              source: current,
              attachment: {
                mediaHashKey: "",
                width: inspected.width,
                height: inspected.height,
                filesizeBytes: size,
                filename: numberNames ? numberedChatFilename(inspected.filename, index) : inspected.filename,
              },
            };
          }
          const ciphertext = this.cipher.encryptStream(bytes, latest.key);
          if (ciphertext.byteLength === 0) {
            throw new Error("Chat media encryption produced empty ciphertext.");
          }
          const mediaHashKey = await this.http.uploadChatMedia(conversationId, ciphertext);
          return {
            bytes,
            attachment: {
              mediaHashKey,
              width: inspected.width,
              height: inspected.height,
              filesizeBytes: bytes.byteLength,
              filename: numberNames ? numberedChatFilename(inspected.filename, index) : inspected.filename,
            },
          };
        },
        options?.substitute,
      );
      if (slot.rateLimited) {
        uploadLimited = slot.rateLimited;
        break;
      }
      if (slot.value) prepared.push(slot.value);
    }
    const caption = images.find((image) => image.caption)?.caption;
    const delivered = await deliverImageBatches({
      items: prepared,
      perMessage: CHAT_IMAGES_PER_MESSAGE,
      splitOn: imageBatchShouldSplit,
      send: async (batch) => {
        if (this.sealsMediaWithMessage()) {
          const sealed = await this.sendSealedAlbum(
            conversationId,
            caption,
            latest,
            batch,
            options?.substitute,
          );
          skippedSealed += sealed.skipped;
          const sent = sealed.sent;
          this.emitLocalMedia({
            conversationId,
            messageId: sent.dmEventId,
            files: batch.map((item) => ({
              bytes: item.bytes,
              kind: "image",
              filename: item.attachment.filename,
              mediaHashKey: item.attachment.mediaHashKey,
            })),
          });
          return sent;
        }
        const sent = await this.postOutbound(
          conversationId,
          caption?.text ?? "",
          caption,
          {
            conversationKey: latest.key,
            conversationKeyVersion: latest.version,
            attachments: batch.map((item) => item.attachment),
          },
          (error) => {
            const message = error instanceof Error ? error.message : String(error);
            return new Error(`Cannot encrypt a Chat image in ${conversationId}: ${message}`);
          },
        );
        this.emitLocalMedia({
          conversationId,
          messageId: sent.dmEventId,
          files: batch.map((item) => ({
            bytes: item.bytes,
            kind: "image",
            filename: item.attachment.filename,
            mediaHashKey: item.attachment.mediaHashKey,
          })),
        });
        return sent;
      },
    });
    if (uploadLimited && !delivered.rateLimited) delivered.rateLimited = uploadLimited;
    if (skippedSealed > 0) delivered.attached = Math.max(0, delivered.attached - skippedSealed);
    return delivered;
  }

  /**
   * Inline Chat video. Same encrypt-and-upload path as `sendImage`, with
   * `media_type` 3 so clients play an mp4 instead of treating the bytes as a photo.
   * Throws on failure so the caller can post the temporary https URL.
   */
  async sendVideo(conversationId: string, video: OutboundVideo): Promise<SendMessageResult> {
    const bytes = video.bytes;
    if (!bytes || bytes.byteLength === 0) {
      throw new Error("No video bytes to attach to Chat.");
    }
    const width = positiveEven(video.width) ?? 1280;
    const height = positiveEven(video.height) ?? 720;
    return this.sendChatMedia(
      conversationId,
      bytes,
      {
        width,
        height,
        filename: "video.mp4",
        mediaType: CHAT_MEDIA_TYPE_VIDEO,
      },
      video.caption,
    );
  }

  /**
   * Inline Chat audio. Same encrypt-and-upload path as `sendVideo`, with
   * `media_type` 4 so clients treat the mp3 as audio (chat-xdk `MediaType::Audio`).
   * Width and height are required by the attachment descriptor; audio has no frame,
   * so they are 1. `duration_millis` is an estimate from the default 128 kbps MP3.
   * Throws on failure. There is no temporary URL to post instead.
   */
  async sendAudio(conversationId: string, audio: OutboundAudio): Promise<SendMessageResult> {
    const bytes = audio.bytes;
    if (!bytes || bytes.byteLength === 0) {
      throw new Error("No audio bytes to attach to Chat.");
    }
    const duration = positiveDuration(audio.durationMillis) ?? 1;
    return this.sendChatMedia(
      conversationId,
      bytes,
      {
        width: 1,
        height: 1,
        filename: "voice.mp3",
        mediaType: CHAT_MEDIA_TYPE_AUDIO,
        durationMillis: duration,
      },
      audio.caption,
    );
  }

  /**
   * Encrypt and POST one Chat message.
   * A reply that X rejects as too large is retried once with the sequence id
   * and preview text only, then once as a normal message carrying the same
   * text. One warning is logged for that fallback. The warning has no message
   * text and no raw event.
   */
  private async postOutbound(
    conversationId: string,
    text: string,
    caption: MediaCaption | undefined,
    extra: EncryptMessageOptions | undefined,
    encryptFailed: (error: unknown) => Error,
  ): Promise<SendMessageResult> {
    const reply = caption?.replyTo;
    const quoting = Boolean(reply && (reply.rawEvent || reply.sequenceId));
    let quote: ReplyQuote = quoting ? "bounded" : "none";
    let warned = false;
    for (;;) {
      if (quote === "preview" && !reply?.sequenceId) quote = "none";
      let payload: ReturnType<ChatCipher["encryptMessage"]>;
      try {
        payload = this.encryptOutbound(conversationId, text, caption, extra, quote);
      } catch (error) {
        if (quote === "bounded" && replyNeedsKeyChange(error) && reply?.sequenceId) {
          quote = "preview";
          continue;
        }
        throw encryptFailed(error);
      }
      const body = sendMessageBody(payload, this.tokens.get(conversationId));
      try {
        const sent = await this.http.sendChatMessage(conversationId, body);
        const dmEventId = sent.messageId || payload.messageId;
        const sequenceId =
          sent.sequenceId?.trim() ||
          (await this.sequenceIdFromEncodedEvent(conversationId, sent.encodedMessageEvent));
        if (sequenceId) {
          this.store.rememberChatMessage(dmEventId, conversationId, sequenceId);
        }
        return {
          dmEventId,
          dmConversationId: conversationId,
          ...(sequenceId ? { sequenceId } : {}),
        };
      } catch (error) {
        const lighter: ReplyQuote | undefined =
          quoting && isChatMessageTooLarge(error) ? nextReplyQuote(quote) : undefined;
        if (!lighter) throw error;
        if (!warned) {
          warned = true;
          log.warn(
            `Chat reply was too large for X; resending without the embedded quote. conversation=${conversationId}`,
          );
        }
        quote = lighter;
      }
    }
  }

  /**
   * `encryptReply` when the caption names a Chat message. Otherwise
   * `encryptMessage`. A mention entity is the `@handle` byte range.
   * `bounded` omits `replyToEvent` once the raw event exceeds
   * {@link chatReplyEventMaxBytes}. `preview` keeps the sequence id and
   * preview text only. `none` is a normal message.
   */
  private encryptOutbound(
    conversationId: string,
    text: string,
    caption?: MediaCaption,
    extra?: EncryptMessageOptions,
    quote: ReplyQuote = "bounded",
  ): ReturnType<ChatCipher["encryptMessage"]> {
    const mention = caption?.mention;
    const entities = mention
      ? ([[mention.start, mention.end, "mention"]] as EncryptReplyOptions["entities"])
      : undefined;
    const saved = this.savedOutboundKey(conversationId, extra);
    const options: EncryptReplyOptions = {
      ...saved,
      ...extra,
      ...(entities ? { entities } : {}),
    };
    const reply = quote === "none" ? undefined : caption?.replyTo;
    if (reply && (reply.rawEvent || reply.sequenceId)) {
      if (quote === "preview") {
        if (reply.sequenceId) {
          return this.cipher.encryptReply(conversationId, text, {
            ...options,
            replyToSequenceId: reply.sequenceId,
            ...(reply.previewText ? { replyToText: reply.previewText } : {}),
          });
        }
      } else {
        const rawEvent =
          reply.rawEvent && reply.rawEvent.length <= chatReplyEventMaxBytes()
            ? reply.rawEvent
            : undefined;
        if (rawEvent || reply.sequenceId) {
          const ckces = rawEvent ? this.replyKeyChanges(conversationId) : [];
          return this.cipher.encryptReply(conversationId, text, {
            ...options,
            ...(rawEvent ? { replyToEvent: rawEvent } : {}),
            ...(reply.sequenceId ? { replyToSequenceId: reply.sequenceId } : {}),
            ...(reply.senderId ? { replyToSenderId: reply.senderId } : {}),
            ...(reply.previewText ? { replyToText: reply.previewText } : {}),
            ...(ckces.length > 0 ? { replyToCkces: ckces } : {}),
          });
        }
      }
    }
    const hasOptions = Boolean(extra || entities || saved.conversationKey);
    return this.cipher.encryptMessage(conversationId, text, hasOptions ? options : undefined);
  }

  /**
   * encryptStream, upload the ciphertext, then send an inline media attachment.
   * `mediaType` omitted means an image. Video passes `CHAT_MEDIA_TYPE_VIDEO`.
   * Audio passes `CHAT_MEDIA_TYPE_AUDIO`.
   */
  private async sendChatMedia(
    conversationId: string,
    bytes: Uint8Array,
    attachment: Pick<
      ChatMediaAttachment,
      "width" | "height" | "filename" | "mediaType" | "durationMillis"
    >,
    caption?: MediaCaption,
  ): Promise<SendMessageResult> {
    const latest = this.latestConversationKey(conversationId);
    if (!latest) {
      throw new Error(
        `No conversation key cached for ${conversationId}. The bot must decrypt a KeyChange before sending Chat media.`,
      );
    }
    if (this.sealsMediaWithMessage()) {
      return this.sendSealedChatMedia(conversationId, bytes, attachment, caption, latest);
    }
    const ciphertext = this.cipher.encryptStream(bytes, latest.key);
    if (ciphertext.byteLength === 0) {
      throw new Error("Chat media encryption produced empty ciphertext.");
    }
    const mediaHashKey = await this.http.uploadChatMedia(conversationId, ciphertext);
    const label = mediaLabel(attachment.mediaType);
    const sent = await this.postOutbound(
      conversationId,
      caption?.text ?? "",
      caption,
      {
        conversationKey: latest.key,
        conversationKeyVersion: latest.version,
        attachments: [
          {
            mediaHashKey,
            width: attachment.width,
            height: attachment.height,
            filesizeBytes: bytes.byteLength,
            filename: attachment.filename,
            ...(attachment.mediaType !== undefined ? { mediaType: attachment.mediaType } : {}),
            ...(attachment.durationMillis !== undefined ? { durationMillis: attachment.durationMillis } : {}),
          },
        ],
      },
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        return new Error(`Cannot encrypt a Chat ${label} in ${conversationId}: ${message}`);
      },
    );
    this.emitLocalMedia({
      conversationId,
      messageId: sent.dmEventId,
      files: [
        {
          bytes,
          kind: chatMediaKindFromType(attachment.mediaType),
          filename: attachment.filename,
          mediaHashKey,
        },
      ],
    });
    return sent;
  }

  /** True when this process can seal a file from the message that names it. */
  private sealsMediaWithMessage(): boolean {
    return (
      typeof this.cipher.encryptedMediaSize === "function" &&
      typeof this.cipher.encryptMediaForMessage === "function" &&
      typeof this.http.beginChatMediaUpload === "function" &&
      typeof this.http.finishChatMediaUpload === "function"
    );
  }

  /**
   * Build the message first, seal the file from that event, then upload.
   * chat-xdk 0.8.1 derives a v1 file key from the message
   * (`contents_encryption_version` 1, signature version 10). Sealing under
   * the conversation key alone does not open on a v1 send.
   */
  private async sendSealedChatMedia(
    conversationId: string,
    bytes: Uint8Array,
    attachment: Pick<
      ChatMediaAttachment,
      "width" | "height" | "filename" | "mediaType" | "durationMillis"
    >,
    caption: MediaCaption | undefined,
    latest: { key: Uint8Array; version: string },
  ): Promise<SendMessageResult> {
    const reply = caption?.replyTo;
    const quoting = Boolean(reply && (reply.rawEvent || reply.sequenceId));
    let quote: ReplyQuote = quoting ? "bounded" : "none";
    let warned = false;
    const label = mediaLabel(attachment.mediaType);
    const size = this.cipher.encryptedMediaSize!(bytes.byteLength);
    for (;;) {
      if (quote === "preview" && !reply?.sequenceId) quote = "none";
      const started = await this.http.beginChatMediaUpload!(conversationId, size);
      let payload: SendPayload;
      try {
        payload = this.encryptOutbound(
          conversationId,
          caption?.text ?? "",
          caption,
          {
            conversationKey: latest.key,
            conversationKeyVersion: latest.version,
            attachments: [
              {
                mediaHashKey: started.mediaHashKey,
                width: attachment.width,
                height: attachment.height,
                filesizeBytes: size,
                filename: attachment.filename,
                ...(attachment.mediaType !== undefined ? { mediaType: attachment.mediaType } : {}),
                ...(attachment.durationMillis !== undefined
                  ? { durationMillis: attachment.durationMillis }
                  : {}),
              },
            ],
          },
          quote,
        );
      } catch (error) {
        if (quote === "bounded" && replyNeedsKeyChange(error) && reply?.sequenceId) {
          quote = "preview";
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot encrypt a Chat ${label} in ${conversationId}: ${message}`);
      }
      const eventB64 = payload.eventB64;
      if (!eventB64) {
        throw new Error(`Cannot encrypt a Chat ${label} in ${conversationId}: the message event was not returned.`);
      }
      const ciphertext = this.cipher.encryptMediaForMessage!({
        plaintext: bytes,
        eventB64,
        mediaHashKey: started.mediaHashKey,
        conversationKey: latest.key,
        conversationKeyVersion: latest.version,
      });
      if (ciphertext.byteLength === 0) {
        throw new Error("Chat media encryption produced empty ciphertext.");
      }
      await this.http.finishChatMediaUpload!(
        conversationId,
        started.sessionId,
        started.mediaHashKey,
        ciphertext,
      );
      try {
        const sent = await this.postBuiltPayload(conversationId, payload);
        this.emitLocalMedia({
          conversationId,
          messageId: sent.dmEventId,
          files: [
            {
              bytes,
              kind: chatMediaKindFromType(attachment.mediaType),
              filename: attachment.filename,
              mediaHashKey: started.mediaHashKey,
            },
          ],
        });
        return sent;
      } catch (error) {
        const lighter: ReplyQuote | undefined =
          quoting && isChatMessageTooLarge(error) ? nextReplyQuote(quote) : undefined;
        if (!lighter) throw error;
        if (!warned) {
          warned = true;
          log.warn(
            `Chat reply was too large for X; resending without the embedded quote. conversation=${conversationId}`,
          );
        }
        quote = lighter;
      }
    }
  }

  /**
   * Seal one album. A non-rate-limit failure on one image drops or replaces
   * that image and the message is built again for whoever is left.
   */
  private async sendSealedAlbum(
    conversationId: string,
    caption: MediaCaption | undefined,
    latest: { key: Uint8Array; version: string },
    batch: readonly { attachment: ChatMediaAttachment; bytes: Uint8Array; source?: OutboundImage }[],
    substitute?: (image: OutboundImage) => Promise<OutboundImage | undefined>,
  ): Promise<{ sent: SendMessageResult; skipped: number }> {
    let working = batch.map((item) => ({ ...item, attachment: { ...item.attachment } }));
    let skipped = 0;
    const tried = new WeakSet<OutboundImage>();
    while (working.length > 0) {
      try {
        const sent = await this.postSealedImages(conversationId, caption, latest, working);
        return { sent, skipped };
      } catch (error) {
        if (readImageSendRateLimit(error) || isChatMessageTooLarge(error)) throw error;
        if (!(error instanceof SealedUploadError) || error.index >= working.length) throw error;
        const failed = working[error.index];
        working = working.filter((_, index) => index !== error.index);
        const source = failed?.source;
        let replaced = false;
        if (substitute && source && !tried.has(source)) {
          tried.add(source);
          try {
            const next = await substitute(source);
            if (next?.bytes && next.bytes.byteLength > 0) {
              const inspected = await inspectChatImage(next.bytes, next.mimeType);
              const size = this.cipher.encryptedMediaSize!(next.bytes.byteLength);
              working.push({
                bytes: next.bytes,
                source: next,
                attachment: {
                  mediaHashKey: "",
                  width: inspected.width,
                  height: inspected.height,
                  filesizeBytes: size,
                  filename: failed?.attachment.filename || inspected.filename,
                },
              });
              replaced = true;
            }
          } catch (substituteError) {
            if (readImageSendRateLimit(substituteError)) throw substituteError;
            log.warn(
              `Image fallback failed (${substituteError instanceof Error ? substituteError.message : String(substituteError)})`,
            );
          }
        }
        if (!replaced) {
          skipped += 1;
          log.warn(
            `Image upload failed; skipping that image (${error instanceof Error ? error.message : String(error)})`,
          );
        }
        if (working.length === 0) throw error;
      }
    }
    throw new Error(`Cannot encrypt a Chat image in ${conversationId}.`);
  }

  private async postSealedImages(
    conversationId: string,
    caption: MediaCaption | undefined,
    latest: { key: Uint8Array; version: string },
    batch: readonly { attachment: ChatMediaAttachment; bytes: Uint8Array }[],
  ): Promise<SendMessageResult> {
    const reply = caption?.replyTo;
    const quoting = Boolean(reply && (reply.rawEvent || reply.sequenceId));
    let quote: ReplyQuote = quoting ? "bounded" : "none";
    let warned = false;
    for (;;) {
      if (quote === "preview" && !reply?.sequenceId) quote = "none";
      const started: {
        item: { attachment: ChatMediaAttachment; bytes: Uint8Array };
        sessionId: string;
        mediaHashKey: string;
      }[] = [];
      for (let index = 0; index < batch.length; index += 1) {
        const item = batch[index]!;
        const size = item.attachment.filesizeBytes;
        let session: { sessionId: string; mediaHashKey: string };
        try {
          session = await this.http.beginChatMediaUpload!(conversationId, size);
        } catch (error) {
          if (readImageSendRateLimit(error)) throw error;
          throw new SealedUploadError(index, error);
        }
        item.attachment.mediaHashKey = session.mediaHashKey;
        item.attachment.filesizeBytes = size;
        started.push({ item, sessionId: session.sessionId, mediaHashKey: session.mediaHashKey });
      }
      let payload: SendPayload;
      try {
        payload = this.encryptOutbound(
          conversationId,
          caption?.text ?? "",
          caption,
          {
            conversationKey: latest.key,
            conversationKeyVersion: latest.version,
            attachments: batch.map((item) => item.attachment),
          },
          quote,
        );
      } catch (error) {
        if (quote === "bounded" && replyNeedsKeyChange(error) && reply?.sequenceId) {
          quote = "preview";
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot encrypt a Chat image in ${conversationId}: ${message}`);
      }
      const eventB64 = payload.eventB64;
      if (!eventB64) {
        throw new Error(`Cannot encrypt a Chat image in ${conversationId}: the message event was not returned.`);
      }
      for (let index = 0; index < started.length; index += 1) {
        const row = started[index]!;
        let ciphertext: Uint8Array;
        try {
          ciphertext = this.cipher.encryptMediaForMessage!({
            plaintext: row.item.bytes,
            eventB64,
            mediaHashKey: row.mediaHashKey,
            conversationKey: latest.key,
            conversationKeyVersion: latest.version,
          });
        } catch (error) {
          throw new SealedUploadError(index, error);
        }
        if (ciphertext.byteLength === 0) {
          throw new SealedUploadError(index, new Error("Chat media encryption produced empty ciphertext."));
        }
        try {
          await this.http.finishChatMediaUpload!(
            conversationId,
            row.sessionId,
            row.mediaHashKey,
            ciphertext,
          );
        } catch (error) {
          if (readImageSendRateLimit(error)) throw error;
          throw new SealedUploadError(index, error);
        }
      }
      try {
        return await this.postBuiltPayload(conversationId, payload);
      } catch (error) {
        const lighter: ReplyQuote | undefined =
          quoting && isChatMessageTooLarge(error) ? nextReplyQuote(quote) : undefined;
        if (!lighter) throw error;
        if (!warned) {
          warned = true;
          log.warn(
            `Chat reply was too large for X; resending without the embedded quote. conversation=${conversationId}`,
          );
        }
        quote = lighter;
      }
    }
  }

  private async postBuiltPayload(conversationId: string, payload: SendPayload): Promise<SendMessageResult> {
    const body = sendMessageBody(payload, this.tokens.get(conversationId));
    const sent = await this.http.sendChatMessage(conversationId, body);
    const dmEventId = sent.messageId || payload.messageId;
    const sequenceId =
      sent.sequenceId?.trim() ||
      (await this.sequenceIdFromEncodedEvent(conversationId, sent.encodedMessageEvent));
    if (sequenceId) {
      this.store.rememberChatMessage(dmEventId, conversationId, sequenceId);
    }
    return {
      dmEventId,
      dmConversationId: conversationId,
      ...(sequenceId ? { sequenceId } : {}),
    };
  }

  private rememberKeyChangeBlob(conversationId: string, blob: string): void {
    const trimmed = blob.trim();
    if (!conversationId || !trimmed) return;
    const existing = this.keyChangeBlobs.get(conversationId) ?? [];
    if (existing.includes(trimmed)) return;
    existing.push(trimmed);
    this.keyChangeBlobs.set(conversationId, existing.slice(-MAX_REPLY_KEY_CHANGES));
  }

  private replyKeyChanges(conversationId: string): string[] {
    return this.keyChangeBlobs.get(conversationId) ?? [];
  }

  /** Hand plaintext the bot already has to the backup. Never fails the send. */
  private emitLocalMedia(media: LocalChatMedia): void {
    const handler = this.localMedia;
    if (!handler || !media.messageId.trim() || media.files.length === 0) return;
    try {
      handler(media);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`Chat media backup could not store an outbound file (${message.slice(0, 180)})`);
    }
  }

  async deleteEvent(eventId: string, hint?: DeleteHint): Promise<DeleteResult> {
    const indexed = this.store.lookupChatMessage(eventId);
    const conversationId = hint?.conversationId || indexed?.conversationId;
    if (!conversationId || !isChatGroupId(conversationId)) {
      return {
        deleted: false,
        error: "Not an encrypted Chat message this process has indexed.",
      };
    }
    const sequenceId = hint?.sequenceId?.trim() || indexed?.sequenceId?.trim();
    const rawSequenceId = hint?.rawSequenceId?.trim() || indexed?.rawSequenceId?.trim();
    const batch = await this.deleteMessages(conversationId, [
      {
        eventId,
        ...(sequenceId ? { sequenceId } : {}),
        ...(rawSequenceId ? { rawSequenceId } : {}),
      },
    ]);
    return deleteResultFromBatch(eventId, batch);
  }

  /**
   * Delete every target that has a sequence id, in as few requests as possible.
   * One action signature covers each chunk of {@link CHAT_DELETE_BATCH_LIMIT}.
   * A 429 or 402 stops the rest of the list and arms {@link deleteBackoffMs}.
   * A later call inside that window does not hit X.
   * Any other 4xx (and a 200 that reports `deleted: false`) splits the chunk
   * in half down to one id, so one undeletable message does not sink the rest.
   * A 429 at any split level stops immediately.
   */
  async deleteMessages(
    conversationId: string,
    targets: readonly DeleteTarget[],
  ): Promise<DeleteBatchResult> {
    const result = emptyDeleteBatch();
    const ready: { eventId: string; sequenceId: string }[] = [];
    for (const target of targets) {
      const eventId = target.eventId?.trim();
      if (!eventId) continue;
      const indexed = this.store.lookupChatMessage(eventId);
      const sequenceId = target.sequenceId?.trim() || indexed?.sequenceId?.trim();
      const rawSequenceId = target.rawSequenceId?.trim() || indexed?.rawSequenceId?.trim();
      if (!sequenceId && !rawSequenceId) {
        result.missingSequenceIds.push(eventId);
        continue;
      }
      const postedId = sequenceId || rawSequenceId!;
      if (this.muteDeletedIds.has(postedId)) {
        result.deletedIds.push(eventId);
        this.logMutedDeleteReplay(conversationId, eventId, postedId);
        continue;
      }
      ready.push({
        eventId,
        sequenceId: postedId,
        ...(rawSequenceId ? { rawSequenceId } : {}),
      });
    }
    if (ready.length === 0) return result;

    const blockedFor = this.deleteBlockedUntil - this.now();
    if (blockedFor > 0) {
      result.blocked = { retryAfterMs: blockedFor };
      result.rateLimited = {
        retryAfterMs: blockedFor,
        skippedIds: ready.map((target) => target.eventId),
      };
      log.info(
        `Chat delete skipped in ${conversationId}; backoff has ${blockedFor}ms left`,
      );
      return result;
    }

    for (let offset = 0; offset < ready.length; offset += CHAT_DELETE_BATCH_LIMIT) {
      const chunk = ready.slice(offset, offset + CHAT_DELETE_BATCH_LIMIT);
      const outcome = await this.deleteChunk(conversationId, chunk, result);
      if (outcome === "stop") {
        const rest = ready.slice(offset + chunk.length);
        this.addSkipped(result, rest);
        break;
      }
    }
    return result;
  }

  /**
   * Sequence id from a send, when X put one on the JSON or inside
   * `encoded_message_event`. The documented send body only requires
   * `encoded_message_event` and does not include `sequence_id`. Decrypt
   * yields a sequence only when that blob actually carries one.
   */
  private async sequenceIdFromEncodedEvent(
    conversationId: string,
    encoded: string | undefined,
  ): Promise<string | undefined> {
    const blob = encoded?.trim();
    if (!blob) return undefined;
    try {
      await this.keysReady;
      const signingKeys = this.signingKeysFor(conversationId, []);
      const decrypted = await this.cipher.decryptEvents(
        [blob],
        signingKeys.length > 0 ? signingKeys : undefined,
        this.conversationKeySet(conversationId),
      );
      const sequence = decrypted.messages[0]?.event.sequenceId;
      return typeof sequence === "string" && sequence.trim() ? sequence.trim() : undefined;
    } catch (error) {
      log.warn("Chat send response could not be decrypted for a sequence id", error);
      return undefined;
    }
  }

  private async deleteChunk(
    conversationId: string,
    targets: readonly { eventId: string; sequenceId: string; rawSequenceId?: string }[],
    result: DeleteBatchResult,
    options?: { allowRawRetry?: boolean; attempt?: number },
  ): Promise<"ok" | "stop"> {
    if (targets.length === 0) return "ok";
    const blockedFor = this.deleteBlockedUntil - this.now();
    if (blockedFor > 0) {
      this.addSkipped(result, targets, blockedFor);
      if (!result.blocked) result.blocked = { retryAfterMs: blockedFor };
      return "stop";
    }
    // One array is signed and posted. chat-xdk signs this list; the body must
    // carry the same ids in the same order, not a copy taken before a mutation.
    const sequenceIds = targets.map((target) => target.sequenceId);
    let postedIds = sequenceIds;
    let deleteAction = "delete_for_all";
    try {
      const signature = this.cipher.prepareMessageDelete(conversationId, sequenceIds, true);
      const signingKey = this.cipher.signingPublicKey();
      const body = deleteMessagesBody(signature, signingKey, sequenceIds, true);
      postedIds = Array.isArray(body.sequence_ids) ? body.sequence_ids.map(String) : [...sequenceIds];
      deleteAction = typeof body.delete_message_action === "string" ? body.delete_message_action : deleteAction;
      const response = await this.http.deleteChatMessages(conversationId, body);
      if (!response.deleted) {
        return this.failChunk(conversationId, targets, result, {
          message: "X did not delete those messages.",
          splittable: true,
        });
      }
      for (const target of targets) {
        result.deletedIds.push(target.eventId);
        if (this.muteDeleteIds.has(target.sequenceId)) this.muteDeletedIds.add(target.sequenceId);
        const raw = target.rawSequenceId?.trim();
        if (raw && this.muteDeleteIds.has(raw)) this.muteDeletedIds.add(raw);
      }
      log.info(
        formatDeleteOkLog(
          "Chat delete ok",
          conversationId,
          targets.map((target) => target.sequenceId),
        ),
      );
      return "ok";
    } catch (error) {
      const wait = deleteRetryAfterMs(error);
      if (wait !== undefined) {
        this.deleteBlockedUntil = this.now() + wait;
        this.addSkipped(result, targets, wait);
        log.warn(
          `Chat delete rate limited in ${conversationId}; retry after ${wait}ms (${targets.length} sequence id(s) not retried)`,
        );
        return "stop";
      }
      const status = deleteErrorStatus(error);
      const message = error instanceof Error ? error.message : String(error);
      const attempt = options?.attempt ?? 1;
      if (status !== undefined && status >= 500 && status < 600 && attempt < 3) {
        const delay = 200 * 2 ** (attempt - 1);
        log.warn(
          `Chat delete HTTP ${status} in ${conversationId}; retry ${attempt} after ${delay}ms (${targets.length} id(s))`,
        );
        await this.sleep(delay);
        return this.deleteChunk(conversationId, targets, result, {
          ...options,
          attempt: attempt + 1,
        });
      }
      if (status === 400) {
        // Sequence ids and the action only. Never the signature, token, or key.
        log.warn(
          `Chat delete HTTP 400 in ${conversationId} sequence_ids=${JSON.stringify(postedIds)} delete_message_action=${deleteAction}: ${message}`,
        );
      }
      const sole = targets.length === 1 ? targets[0] : undefined;
      const raw = sole?.rawSequenceId?.trim();
      // "not a member" is the same 400 whether the id is already gone or the
      // bot left the group. Retrying the events-list id does not fix either.
      if (
        status === 400 &&
        !isNotAMemberError(message) &&
        options?.allowRawRetry !== false &&
        sole &&
        raw &&
        raw !== sole.sequenceId
      ) {
        log.warn(
          `Chat delete retrying ${sole.eventId} in ${conversationId} with events-list sequence_id ${raw} after HTTP 400 on ${sole.sequenceId}`,
        );
        return this.deleteChunk(
          conversationId,
          [{ eventId: sole.eventId, sequenceId: raw }],
          result,
          { allowRawRetry: false },
        );
      }
      const splittable = status !== undefined && status >= 400 && status < 500;
      return this.failChunk(conversationId, targets, result, { status, message, splittable });
    }
  }

  private failChunk(
    conversationId: string,
    targets: readonly { eventId: string; sequenceId: string; rawSequenceId?: string }[],
    result: DeleteBatchResult,
    failure: { status?: number; message: string; splittable: boolean },
  ): Promise<"ok" | "stop"> {
    if (failure.splittable && targets.length > 1) {
      const mid = Math.floor(targets.length / 2);
      return this.splitChunk(conversationId, targets, mid, result);
    }
    for (const target of targets) {
      result.rejectedIds.push(target.eventId);
      result.rejections.push({
        eventId: target.eventId,
        sequenceId: target.sequenceId,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
        message: failure.message,
      });
    }
    if (isDeletePermissionError(failure.status, failure.message)) result.permissionDenied = true;
    const ids = targets.map((target) => target.eventId).join(", ");
    log.warn(
      `Chat delete failed in ${conversationId} for ${ids}: ${failure.message}`,
    );
    return Promise.resolve("ok");
  }

  private async splitChunk(
    conversationId: string,
    targets: readonly { eventId: string; sequenceId: string; rawSequenceId?: string }[],
    mid: number,
    result: DeleteBatchResult,
  ): Promise<"ok" | "stop"> {
    const left = await this.deleteChunk(conversationId, targets.slice(0, mid), result);
    if (left === "stop") {
      this.addSkipped(result, targets.slice(mid));
      return "stop";
    }
    return this.deleteChunk(conversationId, targets.slice(mid), result);
  }

  private addSkipped(
    result: DeleteBatchResult,
    targets: readonly { eventId: string }[],
    retryAfterMs?: number,
  ): void {
    if (targets.length === 0) return;
    const ids = targets.map((target) => target.eventId);
    const wait = retryAfterMs ?? result.rateLimited?.retryAfterMs ?? this.deleteBackoffMs();
    if (!result.rateLimited) {
      result.rateLimited = { retryAfterMs: wait, skippedIds: [...ids] };
      return;
    }
    if (retryAfterMs !== undefined) result.rateLimited.retryAfterMs = retryAfterMs;
    for (const id of ids) {
      if (!result.rateLimited.skippedIds.includes(id)) result.rateLimited.skippedIds.push(id);
    }
  }

  knows(eventId: string): boolean {
    return Boolean(this.store.lookupChatMessage(eventId));
  }

  /**
   * Rotate the conversation key and wrap it for every member we can see.
   * The chat-xdk keeps only the highest version per user, so this process's
   * loaded identity is the only key submitted for the bot. Other members get
   * every registered version (the SDK wraps their newest). Aborts without
   * posting when that loaded key is older than the account's latest key,
   * unless `force` is set.
   */
  async rotateConversationKey(
    conversationId: string,
    options?: { force?: boolean },
  ): Promise<void> {
    const memberIds = await this.http.getMemberIds(conversationId);
    if (memberIds.length === 0) {
      throw new Error(
        `GET /2/chat/conversations/${conversationId} returned no member ids, so a key rotation would lock people out. Aborting.`,
      );
    }
    const identity = this.cipher.loadedIdentity();
    const publicKeys: { userId: string; publicKey: string; keyVersion: string }[] = [];
    for (const userId of memberIds) {
      const keys = await this.loadRemoteKeys(userId, { refresh: true });
      if (identity && userId === identity.userId) {
        const loaded = selectLoadedKey(keys, identity, (publicKey) =>
          this.cipher.matchesRegisteredKey(publicKey),
        );
        if (!loaded) {
          throw new Error(
            `Loaded Chat identity version ${identity.version} is not on this account. Register that key (\`npm run chat:register\`) or unlock the account's current key with CHAT_PIN (Juicebox) before rotating ${conversationId}.`,
          );
        }
        const latest = latestPublicKey(keys);
        if (
          latest &&
          latest.publicKeyVersion !== loaded.publicKeyVersion &&
          !options?.force
        ) {
          throw new Error(
            `Refusing to rotate ${conversationId}: this process holds public key version ${loaded.publicKeyVersion}, but the account's latest key is ${latest.publicKeyVersion}. chat-xdk wraps only the newest key it is given, so a rotate aimed at the browser/Juicebox key cannot be decrypted by the file this process loaded. Unlock Juicebox with CHAT_PIN so the process matches that newer key, or re-run with --force to wrap version ${loaded.publicKeyVersion} (the newer key will not read messages under the rotated conversation key).`,
          );
        }
        publicKeys.push({
          userId,
          publicKey: loaded.publicKey,
          keyVersion: loaded.publicKeyVersion,
        });
        continue;
      }
      if (keys.length === 0) {
        throw new Error(
          `No public key for member ${userId}. Aborting rotation so that member is not locked out of ${conversationId}.`,
        );
      }
      for (const key of keys) {
        publicKeys.push({
          userId,
          publicKey: key.publicKey,
          keyVersion: key.publicKeyVersion,
        });
      }
    }
    const prepared = this.cipher.prepareConversationKeyChange({
      conversationId,
      publicKeys,
    });
    await this.http.addConversationKeys(
      conversationId,
      addConversationKeysBody(prepared, this.cipher.signingPublicKey()),
    );
    const versions = publicKeys.map((key) => `${key.userId}:${key.keyVersion}`).join(", ");
    log.info(
      `Posted a Chat key rotation for ${conversationId} covering ${publicKeys.length} public key(s) [${versions}] (conversation key ${prepared.conversationKeyVersion}).`,
    );
  }

  private readonly catchupWalk = new Map<
    string,
    { watermark: string; pages: RawChatEventsPage[]; token?: string }
  >();

  private async loadPages(
    conversationId: string,
    watermarkId: string | undefined,
    maxResults: number,
  ): Promise<RawChatEventsPage[]> {
    if (watermarkId === undefined) {
      const page = normalizeChatPage(
        await this.http.getConversationEvents(conversationId, { maxResults }),
      );
      return [page];
    }
    const saved = this.catchupWalk.get(conversationId);
    const pages: RawChatEventsPage[] =
      saved && saved.watermark === watermarkId ? [...saved.pages] : [];
    let token = saved && saved.watermark === watermarkId ? saved.token : undefined;
    let found = pages.some((page) => pageHasWatermark(page, watermarkId));
    let fetched = 0;
    while (!found && fetched < MAX_CATCHUP_PAGES) {
      if (pages.length > 0 && !token) break;
      const page = normalizeChatPage(
        await this.http.getConversationEvents(conversationId, {
          maxResults,
          paginationToken: token,
        }),
      );
      pages.push(page);
      fetched += 1;
      found = pageHasWatermark(page, watermarkId);
      token = page.meta?.next_token;
      if (!token) break;
    }
    if (!found && token) {
      this.catchupWalk.set(conversationId, { watermark: watermarkId, pages, token });
      return pages;
    }
    this.catchupWalk.delete(conversationId);
    return pages;
  }

  private async decryptPages(
    conversationId: string,
    pages: RawChatEventsPage[],
    options?: { onlyEncoded?: ReadonlySet<string>; recoverMuted?: boolean },
  ): Promise<DmEvent[]> {
    return (await this.decryptPageBatch(conversationId, pages, options)).events;
  }

  private async decryptPageBatch(
    conversationId: string,
    pages: RawChatEventsPage[],
    options?: {
      onlyEncoded?: ReadonlySet<string>;
      logErrors?: boolean;
      /** Key-change blobs to include even when they were already seen. */
      forceKeyEvents?: readonly string[];
      /**
       * When decrypt still fails, return a placeholder MessageCreate for a
       * muted non-admin so the engine can delete that envelope. History
       * backfill leaves this off.
       */
      recoverMuted?: boolean;
      /**
       * `pages` already came from `GET /2/chat/conversations/:id/events`.
       * A UUID on that list is not fetched again.
       */
      eventsList?: boolean;
    },
  ): Promise<DecryptBatch> {
    const normalized = pages.map((page) => normalizeChatPage(page));
    const generationAtEntry = new Map<string, number>();
    for (const page of normalized) {
      for (const raw of page.data ?? []) {
        const senderId = raw.sender_id?.trim();
        if (!senderId || generationAtEntry.has(senderId)) continue;
        generationAtEntry.set(senderId, this.remoteFetchGeneration.get(senderId) ?? 0);
      }
    }
    const membersReady = await this.ensureMemberKeys(conversationId);
    const includeEncoded = (raw: RawChatEvent): boolean => {
      if (!options?.onlyEncoded) return true;
      return Boolean(raw.encoded_event && options.onlyEncoded.has(raw.encoded_event));
    };

    const senderIds = new Set<string>();
    let newestToken: string | undefined;
    for (const page of normalized) {
      for (const raw of page.data ?? []) {
        if (!includeEncoded(raw)) continue;
        if (raw.sender_id) senderIds.add(raw.sender_id);
      }
    }
    for (const page of normalized) {
      for (const raw of page.data ?? []) {
        if (!newestToken && raw.conversation_token) newestToken = raw.conversation_token;
      }
    }
    if (newestToken) this.tokens.set(conversationId, newestToken);
    await this.ensureSigningKeys([...senderIds]);

    const encoded: string[] = [];
    const freshKeys: string[] = [];
    const pushKey = (keyEvent: string) => {
      if (!keyEvent || encoded.includes(keyEvent)) return;
      freshKeys.push(keyEvent);
      encoded.push(keyEvent);
    };
    for (const page of normalized) {
      for (const keyEvent of page.meta?.conversation_key_events ?? []) {
        if (!keyEvent || this.seenKeyEvents.has(keyEvent)) continue;
        pushKey(keyEvent);
      }
    }
    for (const keyEvent of options?.forceKeyEvents ?? []) pushKey(keyEvent);
    const raws: RawChatEvent[] = [];
    for (const page of normalized) {
      for (const raw of page.data ?? []) {
        if (!includeEncoded(raw)) continue;
        raws.push(raw);
        if (raw.encoded_event && !encoded.includes(raw.encoded_event)) encoded.push(raw.encoded_event);
      }
    }

    const empty: DecryptBatch = {
      events: [],
      errors: {},
      errorsByBlob: new Map(),
      raws,
      keyRotationIds: [],
    };
    if (encoded.length === 0) return empty;
    await this.keysReady;
    const fingerprints = new Map<string, string>();
    for (const senderId of senderIds) {
      fingerprints.set(senderId, signingKeyFingerprint(this.signingByUser.get(senderId)));
    }
    const keyBlobs = new Set(freshKeys);
    const rawByBlob = new Map<string, RawChatEvent>();
    for (const raw of raws) {
      if (raw.encoded_event && !rawByBlob.has(raw.encoded_event)) rawByBlob.set(raw.encoded_event, raw);
    }
    const skipped = new Map<string, string>();
    const live: string[] = [];
    for (const blob of encoded) {
      if (keyBlobs.has(blob)) {
        live.push(blob);
        continue;
      }
      const raw = rawByBlob.get(blob);
      const senderId = raw?.sender_id?.trim();
      const fingerprint = senderId ? fingerprints.get(senderId) : undefined;
      if (raw && senderId && fingerprint) {
        const hit = this.negativeDecrypt.lookup(
          negativeDecryptKeys({ encoded: blob, sequenceId: raw.sequence_id, eventId: raw.id }),
          senderId,
          fingerprint,
        );
        if (hit) {
          skipped.set(blob, hit.error);
          continue;
        }
      }
      live.push(blob);
    }
    const signingKeys = this.signingKeysFor(conversationId, senderIds);
    const prior = this.conversationKeySet(conversationId);
    let result: DecryptEventsResult =
      live.length === 0
        ? { messages: [], errors: {}, conversationKeys: prior }
        : await this.cipher.decryptEvents(
            live,
            signingKeys.length > 0 ? signingKeys : undefined,
            prior,
          );
    this.rememberConversationKeys(conversationId, result.conversationKeys);
    let errorsByBlob = errorsByEncodedBlob(live, result.errors);
    const signatureSenders = sendersWithDecryptError(raws, errorsByBlob, decryptErrorNeedsSignatureRefresh);
    // A muted member is deleted from the envelope sequence even when this
    // refresh throws. The first decrypt failure is enough; mute does not wait
    // for a later poll after the mute has expired.
    let refreshError: unknown;
    if (signatureSenders.length > 0) {
      try {
        const retry = await this.refreshSignatureKeys(signatureSenders, generationAtEntry);
        if (retry) {
          // Off-thread binding is queued by the refresh. Wait for it so this
          // retry uses the new keys, and so the worker has that full list.
          await this.keysReady;
          for (const senderId of signatureSenders) {
            fingerprints.set(senderId, signingKeyFingerprint(this.signingByUser.get(senderId)));
          }
          const retrySigning = this.signingKeysFor(conversationId, senderIds);
          const retried = await this.cipher.decryptEvents(
            live,
            retrySigning.length > 0 ? retrySigning : undefined,
            this.conversationKeySet(conversationId),
          );
          this.rememberConversationKeys(conversationId, retried.conversationKeys);
          result = mergeDecryptResults(live, result, retried);
          errorsByBlob = errorsByEncodedBlob(live, result.errors);
        }
      } catch (error) {
        refreshError = error;
        log.warn(
          `Chat signing-key refresh failed in ${conversationId}; muted messages still use the envelope sequence id`,
          error,
        );
      }
    }
    for (const [blob, error] of skipped) errorsByBlob.set(blob, error);
    result = { ...result, errors: errorsIndexedByEncoded(encoded, errorsByBlob) };
    this.noteNegativeFailures(raws, errorsByBlob, fingerprints);
    if (legacyDecryptErrorsNeedKeyRefresh(result.errors)) {
      this.noteDecryptKeyFailure(conversationId, senderIds);
    }
    if (options?.logErrors !== false) {
      this.reportDecryptErrors(conversationId, {
        errors: result.errors,
        errorsByBlob,
        events: [],
        raws,
        keyRotationIds: [],
      });
    }
    if (membersReady) {
      const failed = failedDecryptBlobs(encoded, result.errors);
      for (const keyEvent of freshKeys) {
        if (!failed.has(keyEvent)) {
          this.seenKeyEvents.add(keyEvent);
          this.rememberKeyChangeBlob(conversationId, keyEvent);
        }
      }
    }
    const byB64 = new Map<string, (typeof result.messages)[number]["event"]>();
    for (const message of result.messages) {
      if (message.originalB64) byB64.set(message.originalB64, message.event);
    }
    for (const [blob, event] of byB64) {
      const kind = (event.type ?? "").toLowerCase().replace(/_/g, "");
      if (kind === "keychange") this.rememberKeyChangeBlob(conversationId, blob);
    }

    const events: DmEvent[] = [];
    const keyRotationIds: string[] = [];
    for (const raw of raws) {
      const decrypted = raw.encoded_event ? byB64.get(raw.encoded_event) : undefined;
      const dm = chatEventToDm(conversationId, raw, decrypted);
      if (!dm) {
        if (raw.id && isKeyRotationGroupChange(decrypted)) keyRotationIds.push(raw.id);
        continue;
      }
      this.store.rememberChatMessage(
        dm.id,
        dm.conversationId,
        dm.sequenceId,
        dm.createdAt,
        dm.rawSequenceId,
      );
      const sentId = decrypted?.id?.trim();
      if (sentId && sentId !== dm.id) {
        this.store.rememberChatMessage(
          sentId,
          dm.conversationId,
          dm.sequenceId,
          dm.createdAt,
          dm.rawSequenceId,
        );
      }
      for (const alias of dm.aliasIds ?? []) {
        if (!alias || alias.startsWith("cipher:") || alias === dm.id || alias === sentId) continue;
        this.store.rememberChatMessage(
          alias,
          dm.conversationId,
          dm.sequenceId,
          dm.createdAt,
          dm.rawSequenceId,
        );
      }
      events.push(dm);
    }
    const emitted = new Set(events.map((event) => event.id));
    const known = normalized.flatMap((page) => page.data ?? []);
    for (const raw of raws) {
      if (!raw.encoded_event) continue;
      const error = errorsByBlob.get(raw.encoded_event);
      if (!error) continue;
      this.warnDecryptFailure(conversationId, raw, error);
      if (!options?.recoverMuted || (raw.id && emitted.has(raw.id))) continue;
      const placeholder = await this.mutedDecryptFallback(conversationId, raw, {
        known,
        eventsList: options?.eventsList === true,
      });
      if (!placeholder) continue;
      this.store.rememberChatMessage(
        placeholder.id,
        placeholder.conversationId,
        placeholder.sequenceId,
        placeholder.createdAt,
        placeholder.rawSequenceId,
      );
      events.push(placeholder);
    }
    if (refreshError && events.length === 0) throw refreshError;
    return { events, errors: result.errors, errorsByBlob, raws, keyRotationIds };
  }

  /**
   * One extra events page when a ciphertext names a key version we have not
   * unwrapped. KeyChange blobs from that page are decrypted, then the caller
   * retries the messages. A 429/402 propagates so the poller applies its backoff.
   * Returns the blobs that were fed to decrypt, including ones still pending
   * from an earlier page.
   */
  private async huntMissingConversationKeys(
    conversationId: string,
    pages: RawChatEventsPage[],
    maxResults: number,
  ): Promise<{ blobs: string[]; didFetch: boolean }> {
    const state = this.keyHunt.get(conversationId) ?? { exhausted: false, fetched: false };
    const pending = this.pendingKeyBlobs.get(conversationId) ?? [];
    let fetched: RawChatEventsPage | undefined;
    let didFetch = false;
    if (!state.exhausted && !this.publicKeyBackoffActive()) {
      const token = state.nextToken ?? pages.at(-1)?.meta?.next_token;
      if (token) {
        fetched = normalizeChatPage(
          await this.http.getConversationEvents(conversationId, {
            maxResults,
            paginationToken: token,
          }),
        );
        didFetch = true;
        const next = fetched.meta?.next_token;
        this.keyHunt.set(conversationId, {
          nextToken: next,
          exhausted: !next,
          fetched: true,
        });
      }
    }

    const metaKeys = (fetched?.meta?.conversation_key_events ?? []).filter((blob): blob is string => Boolean(blob));
    const timeline = (fetched?.data ?? [])
      .map((raw) => raw.encoded_event)
      .filter((blob): blob is string => Boolean(blob));
    const blobs = uniqueStrings([...pending, ...metaKeys, ...timeline]);
    if (blobs.length === 0) return { blobs: pending, didFetch };

    const absorbed = await this.decryptPageBatch(
      conversationId,
      [{ data: [], meta: { conversation_key_events: blobs } }],
      { logErrors: false },
    );
    const retain = new Set<string>([...pending, ...metaKeys]);
    for (const blob of timeline) {
      const error = absorbed.errorsByBlob.get(blob);
      if (!error) continue;
      if (missingConversationKeyVersion(error)) continue;
      retain.add(blob);
    }
    const stillPending = [...retain].filter((blob) => !this.seenKeyEvents.has(blob)).slice(-MAX_PENDING_KEY_BLOBS);
    if (stillPending.length > 0) this.pendingKeyBlobs.set(conversationId, stillPending);
    else this.pendingKeyBlobs.delete(conversationId);
    return { blobs, didFetch };
  }

  private publicKeyBackoffActive(): boolean {
    return this.publicKeyBlockedUntil > this.now();
  }

  private missingKeyFetchCoolingDown(conversationId: string, version: string): boolean {
    const record = this.missingKeyFetches.get(conversationId)?.get(version);
    if (!record) return false;
    return this.now() < record.retryAt;
  }

  /**
   * One recorded fetch for each version still missing after the events page
   * came back. Versions unwrapped by that page are cleared instead.
   */
  private noteMissingKeyFetches(
    conversationId: string,
    versions: readonly string[],
    outcome: MissingKeyFetchRecord["outcome"],
  ): void {
    let changed = false;
    for (const version of versions) {
      if (this.hasConversationKey(conversationId, version)) {
        if (this.clearMissingKeyFetch(conversationId, version)) changed = true;
        continue;
      }
      let byVersion = this.missingKeyFetches.get(conversationId);
      if (!byVersion) {
        byVersion = new Map();
        this.missingKeyFetches.set(conversationId, byVersion);
      }
      const attempts = (byVersion.get(version)?.attempts ?? 0) + 1;
      byVersion.set(version, {
        attempts,
        retryAt: this.now() + missingKeyFetchCooldownMs(attempts),
        outcome,
      });
      changed = true;
    }
    if (changed) this.persistRemoteKeyCache();
  }

  private clearMissingKeyFetch(conversationId: string, version: string): boolean {
    const byVersion = this.missingKeyFetches.get(conversationId);
    if (!byVersion?.delete(version)) return false;
    if (byVersion.size === 0) this.missingKeyFetches.delete(conversationId);
    return true;
  }

  private noteMissingKeyAttempt(conversationId: string, version: string): void {
    const id = missingKeyAttemptId(conversationId, version);
    if (this.gaveUpKeyVersions.has(id) || this.hasConversationKey(conversationId, version)) return;
    const next = (this.missingKeyAttempts.get(id) ?? 0) + 1;
    this.missingKeyAttempts.set(id, next);
    const hunt = this.keyHunt.get(conversationId);
    const pending = this.pendingKeyBlobs.get(conversationId) ?? [];
    const confirmedUnavailable = Boolean(hunt?.exhausted && hunt.fetched && pending.length === 0);
    if (next >= this.missingKeyAttemptLimit || confirmedUnavailable) {
      this.gaveUpKeyVersions.add(id);
    }
  }

  private warnSkippedCiphertext(conversationId: string, raw: RawChatEvent, version: string): void {
    const eventId = raw.id ?? "unknown";
    const mark = `${conversationId}\0${eventId}\0${version}`;
    if (this.skippedDecryptLogged.has(mark)) return;
    this.skippedDecryptLogged.add(mark);
    const senderId = raw.sender_id?.trim() || "unknown";
    const createdAt = raw.created_at?.trim() || "unknown";
    log.warn(
      `Skipped undecryptable Chat event ${eventId} in ${conversationId} from sender ${senderId} created at ${createdAt} (key version ${version}).`,
    );
  }

  private reportDecryptErrors(conversationId: string, batch: DecryptBatch): void {
    const messageFailed = batch.raws.some(
      (raw) => Boolean(raw.encoded_event && batch.errorsByBlob.has(raw.encoded_event)),
    );
    const firstSight =
      messageFailed && this.store.getWatermark(watermarkKey(conversationId)) === undefined;
    logDecryptErrors(conversationId, batch.errors, Date.now(), { firstSight });
  }

  private savedOutboundKey(
    conversationId: string,
    extra?: EncryptMessageOptions,
  ): Pick<EncryptMessageOptions, "conversationKey" | "conversationKeyVersion"> {
    if (extra?.conversationKey) return {};
    const latest = this.latestConversationKey(conversationId);
    if (!latest) return {};
    return { conversationKey: latest.key, conversationKeyVersion: latest.version };
  }

  private latestConversationKey(conversationId: string): { version: string; key: Uint8Array } | undefined {
    const ring = this.conversationKeys.get(conversationId);
    if (!ring || ring.size === 0) return undefined;
    const version = latestKeyVersion(ring.keys());
    if (!version) return undefined;
    const key = ring.get(version);
    if (!key || key.byteLength === 0) return undefined;
    return { version, key };
  }

  private conversationKeySet(conversationId: string): ConversationKeySet | undefined {
    const ring = this.conversationKeys.get(conversationId);
    if (!ring || ring.size === 0) return undefined;
    const keys: Record<string, Uint8Array> = {};
    for (const [version, key] of ring) keys[version] = key;
    return mergeConversationKeySets({ keys, latestVersion: null });
  }

  private hasConversationKey(conversationId: string, version: string): boolean {
    return this.conversationKeys.get(conversationId)?.has(version) === true;
  }

  private async ensureMemberKeys(conversationId: string): Promise<boolean> {
    // Activity calls considerConversationSighting before decrypt. This throw
    // keeps a skipped group off the poll and off any decrypt that did not just recheck.
    if (this.isConversationInaccessible(conversationId)) {
      throw new ChatConversationInaccessibleError(conversationId);
    }
    let ids = this.membersByConversation.get(conversationId);
    if (!ids) {
      try {
        ids = await this.http.getMemberIds(conversationId);
      } catch (error) {
        if (rateLimitWaitMs(error) !== undefined) throw error;
        if (this.noteInaccessible(conversationId, error)) {
          throw new ChatConversationInaccessibleError(conversationId, error);
        }
        log.warn(`Could not list members of ${conversationId} before decrypt`, error);
        return false;
      }
      this.membersByConversation.set(conversationId, ids);
    }
    if (this.membersLoaded.has(conversationId) && ids.every((id) => !this.remoteKeysDue(id))) {
      return true;
    }
    const loaded = await this.ensureSigningKeys(ids);
    if (!loaded) return false;
    this.membersLoaded.add(conversationId);
    return true;
  }

  private async ensureSigningKeys(userIds: string[]): Promise<boolean> {
    let ok = true;
    for (const userId of userIds) {
      if (!userId) continue;
      if (this.remoteByUser.has(userId) && !this.remoteKeysDue(userId)) continue;
      try {
        await this.loadRemoteKeys(userId);
      } catch (error) {
        ok = false;
        if (rateLimitWaitMs(error) !== undefined) {
          log.warn(
            `GET /2/users/${userId}/public_keys rate limited; not caching an empty signing-key list`,
            error,
          );
          throw error;
        }
        log.warn(`GET /2/users/${userId}/public_keys failed`, error);
      }
    }
    return ok;
  }

  private async loadRemoteKeys(userId: string, options?: { refresh?: boolean }): Promise<RemotePublicKey[]> {
    const cached = this.remoteByUser.get(userId);
    const refresh = options?.refresh === true;
    if (cached && !refresh && !this.remoteKeysDue(userId)) return cached;
    const blockedFor = this.publicKeyBlockedUntil - this.now();
    if (blockedFor > 0) {
      if (cached && (!refresh || cached.length > 0)) return cached;
      throw Object.assign(
        new Error(`GET /2/users/${userId}/public_keys is in backoff for ${blockedFor}ms`),
        { status: 429, retryAfterMs: blockedFor },
      );
    }
    try {
      const keys = await this.http.getUserPublicKeys(userId);
      this.recordPublicKeyFetch(true);
      this.rememberRemoteKeys(userId, keys);
      return keys;
    } catch (error) {
      this.recordPublicKeyFetch(false);
      const wait = rateLimitWaitMs(error);
      if (wait !== undefined) this.publicKeyBlockedUntil = this.now() + wait;
      if (cached && (!refresh || cached.length > 0)) {
        if (this.forceRefreshAfter.has(userId)) {
          this.forceRefreshAfter.set(userId, this.now() + this.decryptRefreshMinMs);
        }
        log.warn(`GET /2/users/${userId}/public_keys failed; using cached keys`, error);
        return cached;
      }
      throw error;
    }
  }

  private remoteKeysDue(userId: string): boolean {
    if (!userId || !this.remoteByUser.has(userId)) return true;
    const fetchedAt = this.remoteFetchedAt.get(userId);
    if (fetchedAt === undefined) return true;
    const keys = this.remoteByUser.get(userId) ?? [];
    const ttl = keys.length === 0 ? this.emptyRemoteKeyTtlMs : this.remoteKeyTtlMs;
    if (this.now() - fetchedAt >= ttl) return true;
    const forceAt = this.forceRefreshAfter.get(userId);
    return forceAt !== undefined && this.now() >= forceAt;
  }

  /**
   * ECDSA / signature-verification failures name a sender whose cached signing
   * key did not verify. Refresh that sender now and tell the caller to decrypt
   * again. A fetch that already happened before this decrypt does not count:
   * those keys were already used. Another refresh waits `decryptRefreshMinMs`.
   */
  private async refreshSignatureKeys(
    userIds: readonly string[],
    generationAtEntry: ReadonlyMap<string, number>,
  ): Promise<boolean> {
    let retry = false;
    for (const userId of userIds) {
      if (!userId || !this.signatureRefreshDue(userId)) continue;
      if (this.publicKeyBackoffActive()) break;
      const atEntry = generationAtEntry.get(userId) ?? 0;
      const current = this.remoteFetchGeneration.get(userId) ?? 0;
      if (current !== atEntry) {
        this.signatureRefreshedAt.set(userId, this.now());
        continue;
      }
      try {
        await this.loadRemoteKeys(userId, { refresh: true });
      } catch (error) {
        if (rateLimitWaitMs(error) !== undefined) throw error;
        log.warn(`GET /2/users/${userId}/public_keys failed during signature refresh`, error);
        continue;
      }
      if ((this.remoteFetchGeneration.get(userId) ?? 0) === current) continue;
      this.signatureRefreshedAt.set(userId, this.now());
      retry = true;
    }
    return retry;
  }

  private signatureRefreshDue(userId: string): boolean {
    const at = this.signatureRefreshedAt.get(userId);
    if (at === undefined) return true;
    return this.now() - at >= this.decryptRefreshMinMs;
  }

  private warnDecryptFailure(conversationId: string, raw: RawChatEvent, error: string): void {
    if (isMissingConversationKeyError(error)) return;
    if (isMissingSigningKeyError(error)) {
      const senderId = raw.sender_id?.trim() || "unknown";
      const hours = Math.max(1, Math.round(DECRYPT_SIGNING_KEY_WARN_INTERVAL_MS / 3_600_000));
      logCollapsedWarning(
        `${conversationId}\0${senderId}\0no-signing-key`,
        `Chat decrypt failed in ${conversationId} from sender ${senderId}: no signing key. Further errors for this sender are collapsed for ${hours}h.`,
        DECRYPT_SIGNING_KEY_WARN_INTERVAL_MS,
      );
      return;
    }
    const eventId = raw.id?.trim() || "unknown";
    const mark = `${conversationId}\0${eventId}\0decrypt`;
    if (this.skippedDecryptLogged.has(mark)) return;
    this.skippedDecryptLogged.add(mark);
    const senderId = raw.sender_id?.trim() || "unknown";
    const createdAt = raw.created_at?.trim() || "unknown";
    log.warn(
      `Chat decrypt failed for event ${eventId} in ${conversationId} from sender ${senderId} created at ${createdAt} (${decryptFailureReason(error)}).`,
    );
  }

  /**
   * A muted non-admin whose ciphertext will not decrypt is still deleted.
   * The sequence id is the envelope `sequence_id`, the numeric event id, or a
   * snowflake matched on the conversation events list. The engine deletes that
   * id and stamps a history placeholder. Every skip is logged.
   */
  private async mutedDecryptFallback(
    conversationId: string,
    raw: RawChatEvent,
    options: { known: readonly RawChatEvent[]; eventsList: boolean },
  ): Promise<DmEvent | undefined> {
    const senderId = raw.sender_id?.trim();
    const id = raw.id?.trim();
    if (!senderId) {
      this.logMutedFallbackSkip(conversationId, raw, "no sender id", "no-sender");
      return undefined;
    }
    if (!id) {
      this.logMutedFallbackSkip(conversationId, raw, "no event id", "no-id");
      return undefined;
    }
    if (!this.store.isChatAuthorized(conversationId)) {
      this.logMutedFallbackSkip(conversationId, raw, "conversation is not authorized", "unauthorized");
      return undefined;
    }
    if (this.senderIsAdmin(conversationId, senderId)) {
      this.logMutedFallbackSkip(conversationId, raw, "sender is an admin", "admin");
      return undefined;
    }
    if (!this.store.isMuted(conversationId, senderId, this.now())) {
      this.logMutedFallbackSkip(conversationId, raw, "sender is not muted", "not-muted");
      return undefined;
    }
    const resolved = await this.resolveMutedSequenceId(conversationId, raw, options);
    if (!resolved) return undefined;
    this.muteDeleteIds.add(resolved.sequenceId);
    this.logMutedFallbackHit(conversationId, raw, senderId, resolved.sequenceId, resolved.via);
    const aliasIds = mutedPlaceholderAliases(raw, id, resolved.sequenceId);
    return {
      id,
      eventType: "MessageCreate",
      conversationId: raw.conversation_id?.trim() || conversationId,
      ...(raw.created_at?.trim() ? { createdAt: raw.created_at.trim() } : {}),
      senderId,
      participantIds: [],
      participants: [],
      text: "",
      mentions: [],
      sequenceId: resolved.sequenceId,
      rawSequenceId: resolved.sequenceId,
      ...(aliasIds ? { aliasIds } : {}),
    };
  }

  /**
   * Delete-for-all needs the numeric snowflake. Activity `chat.received` carries
   * a UUID `id` and no `sequence_id`. The events list keeps that snowflake in `id`.
   */
  private async resolveMutedSequenceId(
    conversationId: string,
    raw: RawChatEvent,
    options: { known: readonly RawChatEvent[]; eventsList: boolean },
  ): Promise<{ sequenceId: string; via: string } | undefined> {
    const explicit = raw.sequence_id?.trim();
    if (explicit) return { sequenceId: explicit, via: "sequence_id" };
    const id = raw.id?.trim();
    if (isSnowflakeId(id)) return { sequenceId: id, via: "numeric event id" };
    const known = matchMutedSnowflake(raw, options.known);
    if (known) return { sequenceId: known, via: "events-list snowflake" };
    if (options.eventsList) {
      this.logMutedFallbackSkip(conversationId, raw, "no resolvable snowflake id", "no-snowflake");
      return undefined;
    }
    const looked = await this.lookupMutedSnowflake(conversationId, raw);
    if (!looked.snowflake) {
      this.logMutedFallbackSkip(
        conversationId,
        raw,
        looked.skip ?? "no resolvable snowflake id",
        looked.dedupeKey ?? "no-snowflake",
      );
      return undefined;
    }
    return { sequenceId: looked.snowflake, via: "events-list snowflake" };
  }

  /**
   * One `GET /2/chat/conversations/:id/events`. A 429/402 arms a backoff and
   * does not retry inside this call. An events-list page the poller already
   * loaded is not fetched again.
   */
  private async lookupMutedSnowflake(
    conversationId: string,
    raw: RawChatEvent,
  ): Promise<{ snowflake?: string; skip?: string; dedupeKey?: string }> {
    const blocked = this.mutedLookupBackoffMs();
    if (blocked > 0) {
      return {
        skip: `lookup skipped; rate-limit backoff has ${blocked}ms left`,
        dedupeKey: "backoff",
      };
    }
    let page: RawChatEventsPage;
    try {
      page = normalizeChatPage(
        await this.http.getConversationEvents(conversationId, {
          maxResults: MUTED_LOOKUP_MAX_RESULTS,
        }),
      );
    } catch (error) {
      const wait = rateLimitWaitMs(error);
      if (wait !== undefined) {
        this.mutedLookupBlockedUntil = Math.max(this.mutedLookupBlockedUntil, this.now() + wait);
        return {
          skip: `lookup failed; rate limited, retry after ${wait}ms`,
          dedupeKey: "rate-limited",
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return { skip: `lookup failed: ${clipReason(message)}`, dedupeKey: "lookup-failed" };
    }
    const snowflake = matchMutedSnowflake(raw, page.data ?? []);
    if (!snowflake) return { skip: "no resolvable snowflake id", dedupeKey: "no-snowflake" };
    return { snowflake };
  }

  /** Events-list reads stay quiet while public_keys, delete, or this lookup is backed off. */
  private mutedLookupBackoffMs(): number {
    const now = this.now();
    return Math.max(
      0,
      this.mutedLookupBlockedUntil - now,
      this.publicKeyBlockedUntil - now,
      this.deleteBlockedUntil - now,
    );
  }

  private logMutedFallbackSkip(
    conversationId: string,
    raw: RawChatEvent,
    reason: string,
    dedupeKey: string,
  ): void {
    const eventId = raw.id?.trim() || "unknown";
    const mark = `${conversationId}\0${eventId}\0mute-skip\0${dedupeKey}`;
    if (this.skippedDecryptLogged.has(mark)) return;
    this.skippedDecryptLogged.add(mark);
    const sender = raw.sender_id?.trim();
    const who = sender ? ` from sender ${sender}` : "";
    log.warn(
      `Muted decrypt fallback skipped for event ${eventId} in ${conversationId}${who}: ${reason}.`,
    );
  }

  private logMutedFallbackHit(
    conversationId: string,
    raw: RawChatEvent,
    senderId: string,
    sequenceId: string,
    via: string,
  ): void {
    const eventId = raw.id?.trim() || "unknown";
    const mark = `${conversationId}\0${eventId}\0mute-hit`;
    if (this.skippedDecryptLogged.has(mark)) return;
    this.skippedDecryptLogged.add(mark);
    log.info(
      `Muted decrypt fallback using ${via} ${sequenceId} for event ${eventId} in ${conversationId} from sender ${senderId}.`,
    );
  }

  private logMutedDeleteReplay(conversationId: string, eventId: string, sequenceId: string): void {
    const mark = `${conversationId}\0${eventId}\0mute-replay\0${sequenceId}`;
    if (this.skippedDecryptLogged.has(mark)) return;
    this.skippedDecryptLogged.add(mark);
    log.info(
      `Muted decrypt fallback already deleted sequence ${sequenceId} in ${conversationId}; skipping a second delete of event ${eventId}.`,
    );
  }

  private senderIsAdmin(conversationId: string, userId: string): boolean {
    return (
      (this.ownerId.length > 0 && userId === this.ownerId) ||
      this.globalAdminIds.includes(userId) ||
      this.store.listConversationAdmins(conversationId).includes(userId)
    );
  }

  private noteDecryptKeyFailure(conversationId: string, senderIds: Iterable<string>): void {
    const ids = new Set<string>();
    for (const id of this.membersByConversation.get(conversationId) ?? []) {
      if (id) ids.add(id);
    }
    for (const id of senderIds) {
      if (id) ids.add(id);
    }
    for (const userId of ids) {
      if (!this.remoteByUser.has(userId) || this.forceRefreshAfter.has(userId)) continue;
      const fetchedAt = this.remoteFetchedAt.get(userId);
      if (fetchedAt === undefined || this.decryptRefreshedAt.get(userId) === fetchedAt) continue;
      this.forceRefreshAfter.set(userId, fetchedAt + this.decryptRefreshMinMs);
    }
  }

  private rememberRemoteKeys(userId: string, keys: RemotePublicKey[]): void {
    const wasForced = this.forceRefreshAfter.has(userId);
    this.remoteByUser.set(userId, keys);
    const fetchedAt = this.now();
    this.remoteFetchedAt.set(userId, fetchedAt);
    this.remoteFetchGeneration.set(userId, (this.remoteFetchGeneration.get(userId) ?? 0) + 1);
    this.forceRefreshAfter.delete(userId);
    if (wasForced) this.decryptRefreshedAt.set(userId, fetchedAt);
    else this.decryptRefreshedAt.delete(userId);
    this.negativeDecrypt.dropSender(userId);
    this.memberKeyCache.clear();
    if (this.cipher.decryptOffThread) {
      this.persistRemoteKeyCache();
      this.enqueueBind(async () => {
        this.signingByUser.set(userId, await this.bindRemoteKeysAsync(userId, keys));
        await this.publishSigningKeys();
        this.persistRemoteKeyCache();
      });
      return;
    }
    this.signingByUser.set(userId, this.bindRemoteKeys(userId, keys));
    this.cipher.setSigningKeys(this.currentSigningKeys());
    this.persistRemoteKeyCache();
  }

  private bindRemoteKeys(userId: string, keys: RemotePublicKey[]): SigningKeyEntry[] {
    const { entries, unboundVersions } = boundSigningEntries(keys, (identity, signing, signature) => {
      const verified = this.cipher.verifyKeyBinding(identity, signing, signature);
      if (typeof verified !== "boolean") {
        throw new Error("verifyKeyBinding is async; bind off the worker path.");
      }
      return verified;
    });
    this.warnUnboundKeys(userId, unboundVersions);
    return entries;
  }

  private async bindRemoteKeysAsync(userId: string, keys: RemotePublicKey[]): Promise<SigningKeyEntry[]> {
    const { entries, unboundVersions } = await boundSigningEntriesAsync(
      keys,
      async (identity, signing, signature) => Boolean(await this.cipher.verifyKeyBinding(identity, signing, signature)),
    );
    this.warnUnboundKeys(userId, unboundVersions);
    return entries;
  }

  private warnUnboundKeys(userId: string, unboundVersions: readonly string[]): void {
    for (const version of unboundVersions) {
      const mark = `${userId}:${version}`;
      if (this.bindingWarned.has(mark)) continue;
      this.bindingWarned.add(mark);
      log.warn(
        `Chat public key version ${version} for user ${userId} failed identity-binding verification. The SDK will not use it for KeyChange signatures until the identity key encoding matches the signature (SPKI bytes, standard base64).`,
      );
    }
  }

  /**
   * Count one real `GET /2/users/{id}/public_keys`. Cache hits and backoff
   * skips never get here. The summary names counts and a timestamp only.
   */
  private recordPublicKeyFetch(ok: boolean): void {
    if (ok) {
      this.publicKeyFetchesOk += 1;
      this.publicKeyWindowOk += 1;
      this.lastPublicKeySuccessAt = this.now();
    } else {
      this.publicKeyFetchesFailed += 1;
      this.publicKeyWindowFailed += 1;
    }
    this.flushPublicKeySummary();
  }

  /** Log the open window once the interval has elapsed and it contained a fetch. */
  private flushPublicKeySummary(): void {
    const interval = this.publicKeySummaryIntervalMs;
    if (!(interval > 0)) return;
    const now = this.now();
    if (now < this.nextPublicKeySummaryAt) return;
    const ok = this.publicKeyWindowOk;
    const failed = this.publicKeyWindowFailed;
    this.publicKeyWindowOk = 0;
    this.publicKeyWindowFailed = 0;
    const overdue = now - this.nextPublicKeySummaryAt;
    const steps = Math.floor(overdue / interval) + 1;
    this.nextPublicKeySummaryAt += steps * interval;
    if (ok + failed <= 0) return;
    const minutes = Math.max(1, Math.round(interval / 60_000));
    const success =
      this.lastPublicKeySuccessAt === undefined
        ? "no success yet"
        : `last success ${formatPublicKeyFetchedAt(this.lastPublicKeySuccessAt)}`;
    const cached = this.remoteByUser.size;
    const users = cached === 1 ? "1 user cached" : `${cached} users cached`;
    log.info(`public_keys: ${ok} ok, ${failed} failed in the last ${minutes}m; ${success}; ${users}`);
  }

  private armPublicKeySummary(): void {
    const delay = Math.min(Math.floor(this.publicKeySummaryIntervalMs), MAX_TIMER_DELAY_MS);
    const timer = setInterval(() => {
      this.flushPublicKeySummary();
    }, delay);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      const unref = (timer as { unref?: unknown }).unref;
      if (typeof unref === "function") unref.call(timer);
    }
  }

  private seedLastPublicKeySuccess(users: Iterable<CachedRemoteUser>): void {
    let newest: number | undefined;
    for (const user of users) {
      if (!Number.isFinite(user.fetchedAt) || user.fetchedAt < 0) continue;
      if (newest === undefined || user.fetchedAt > newest) newest = user.fetchedAt;
    }
    if (newest !== undefined) this.lastPublicKeySuccessAt = newest;
  }

  private logPublicKeyCacheStartup(userCount: number): void {
    const when =
      this.lastPublicKeySuccessAt === undefined
        ? "none"
        : formatPublicKeyFetchedAt(this.lastPublicKeySuccessAt);
    const users = userCount === 1 ? "1 user" : `${userCount} users`;
    log.info(`public_keys cache: ${users}, newest fetched_at ${when}`);
  }

  private hydrateRemoteKeyCache(): void {
    if (!this.remoteKeyCachePath) return;
    const loaded = loadRemoteKeyCache(this.remoteKeyCachePath);
    if (loaded.invalid) {
      log.warn(
        `Chat remote key cache ${this.remoteKeyCachePath} is unusable (${loaded.invalid}). Public keys will be fetched when needed.`,
      );
    } else if (loaded.skippedUsers > 0) {
      log.warn(
        `Chat remote key cache ${this.remoteKeyCachePath} skipped ${loaded.skippedUsers} invalid user entry(s). Those users will be fetched again.`,
      );
    }
    for (const [userId, user] of loaded.users) {
      this.remoteByUser.set(userId, user.keys);
      this.remoteFetchedAt.set(userId, user.fetchedAt);
      // Prefer entries derived from the stored public keys. The persisted
      // signing list covers a file that has signatures but no re-bindable keys.
      const entries =
        user.keys.length > 0 && !this.cipher.decryptOffThread
          ? this.bindRemoteKeys(userId, user.keys)
          : user.signing;
      this.signingByUser.set(userId, entries);
    }
    for (const [conversationId, saved] of loaded.conversations) {
      const ring = new Map<string, Uint8Array>();
      const versions = saved.keys.length > 0 ? saved.keys : [{ version: saved.version, key: saved.key }];
      for (const item of versions) {
        if (!item.version || item.key.byteLength === 0) continue;
        ring.set(item.version, item.key);
      }
      if (ring.size > 0) this.conversationKeys.set(conversationId, ring);
    }
    let fetchRecords = 0;
    for (const [conversationId, byVersion] of loaded.missingKeyFetches) {
      const ring = this.conversationKeys.get(conversationId);
      const kept = new Map<string, MissingKeyFetchRecord>();
      for (const [version, record] of byVersion) {
        if (ring?.has(version)) continue;
        kept.set(version, record);
        fetchRecords += 1;
      }
      if (kept.size > 0) this.missingKeyFetches.set(conversationId, kept);
    }
    if (this.cipher.decryptOffThread) {
      this.enqueueBind(() => this.rebindHydratedKeys());
    } else if (this.signingByUser.size > 0) {
      this.cipher.setSigningKeys(this.currentSigningKeys());
    }
    this.seedLastPublicKeySuccess(loaded.users.values());
    this.logPublicKeyCacheStartup(loaded.users.size);
    if (!loaded.invalid && (loaded.users.size > 0 || loaded.conversations.size > 0 || fetchRecords > 0)) {
      let versions = 0;
      for (const saved of loaded.conversations.values()) versions += Math.max(saved.keys.length, 1);
      const cooldowns = fetchRecords > 0 ? `, ${fetchRecords} missing-key fetch cooldown(s)` : "";
      log.info(
        `Loaded Chat remote key cache from ${this.remoteKeyCachePath} (${loaded.users.size} user(s), ${loaded.conversations.size} conversation(s), ${versions} conversation key version(s)${cooldowns}).`,
      );
    }
  }

  private persistRemoteKeyCache(): void {
    if (!this.remoteKeyCachePath) return;
    const users = new Map<string, CachedRemoteUser>();
    for (const [userId, keys] of this.remoteByUser) {
      const fetchedAt = this.remoteFetchedAt.get(userId);
      if (fetchedAt === undefined) continue;
      users.set(userId, {
        fetchedAt,
        keys,
        signing: this.signingByUser.get(userId) ?? [],
      });
    }
    const conversations = new Map<string, CachedConversationKey>();
    for (const [conversationId, ring] of this.conversationKeys) {
      const latest = this.latestConversationKey(conversationId);
      if (!latest) continue;
      const keys = [...ring.entries()].map(([version, key]) => ({ version, key }));
      conversations.set(conversationId, { version: latest.version, key: latest.key, keys });
    }
    try {
      saveRemoteKeyCache(this.remoteKeyCachePath, {
        users,
        conversations,
        missingKeyFetches: this.missingKeyFetches,
      });
    } catch (error) {
      log.warn(`Could not write Chat remote key cache ${this.remoteKeyCachePath}`, error);
    }
  }

  private currentSigningKeys(): SigningKeyEntry[] {
    const flat: SigningKeyEntry[] = [];
    for (const entries of this.signingByUser.values()) flat.push(...entries);
    return flat;
  }

  /**
   * Keys for this page: cached member keys for the conversation, plus any
   * sender who is not a member. The worker holds the full cache and uses it
   * only after a no-matching-key or verification error.
   */
  private signingKeysFor(conversationId: string, senderIds: Iterable<string>): SigningKeyEntry[] {
    const members = this.membersByConversation.get(conversationId) ?? [];
    const memberKeys = this.cachedMemberKeys(conversationId, members);
    const have = new Set(members);
    const extraIds: string[] = [];
    for (const senderId of senderIds) {
      if (!senderId || have.has(senderId)) continue;
      have.add(senderId);
      extraIds.push(senderId);
    }
    if (extraIds.length === 0) return memberKeys;
    return [...memberKeys, ...selectSigningKeys(this.signingByUser, extraIds)];
  }

  private cachedMemberKeys(conversationId: string, members: readonly string[]): SigningKeyEntry[] {
    const stamp = members.map((id) => `${id}:${signingKeyFingerprint(this.signingByUser.get(id))}`).join("|");
    const cached = this.memberKeyCache.get(conversationId);
    if (cached && cached.stamp === stamp) return cached.keys;
    const keys = selectSigningKeys(this.signingByUser, members);
    this.memberKeyCache.set(conversationId, { stamp, keys });
    return keys;
  }

  private enqueueBind(task: () => Promise<void>): void {
    this.keysReady = this.keysReady.then(task, task);
  }

  private async publishSigningKeys(): Promise<void> {
    await this.cipher.setSigningKeys(this.currentSigningKeys());
  }

  private async rebindHydratedKeys(): Promise<void> {
    for (const [userId, keys] of this.remoteByUser) {
      if (keys.length === 0) continue;
      try {
        this.signingByUser.set(userId, await this.bindRemoteKeysAsync(userId, keys));
      } catch (error) {
        log.warn(`Chat signing-key bind failed for ${userId}; using the cached list`, error);
      }
    }
    if (this.signingByUser.size > 0) await this.publishSigningKeys();
  }

  private noteNegativeFailures(
    raws: readonly RawChatEvent[],
    errorsByBlob: ReadonlyMap<string, string>,
    fingerprints: ReadonlyMap<string, string>,
  ): void {
    for (const raw of raws) {
      const blob = raw.encoded_event;
      if (!blob) continue;
      const error = errorsByBlob.get(blob);
      if (!error || !decryptErrorNeedsSignatureRefresh(error)) continue;
      const senderId = raw.sender_id?.trim();
      if (!senderId) continue;
      const fingerprint = fingerprints.get(senderId);
      if (!fingerprint) continue;
      this.negativeDecrypt.remember(
        negativeDecryptKeys({ encoded: blob, sequenceId: raw.sequence_id, eventId: raw.id }),
        { senderId, fingerprint, error },
      );
    }
  }

  private rememberConversationKeys(
    conversationId: string,
    conversationKeys: ConversationKeySet | undefined,
  ): void {
    if (!conversationKeys?.keys) return;
    let ring = this.conversationKeys.get(conversationId);
    let changed = false;
    for (const [version, key] of Object.entries(conversationKeys.keys)) {
      if (!version || !(key instanceof Uint8Array) || key.byteLength === 0) continue;
      if (!ring) {
        ring = new Map();
        this.conversationKeys.set(conversationId, ring);
      }
      const next = Uint8Array.from(key);
      const existing = ring.get(version);
      if (existing) continue;
      ring.set(version, next);
      changed = true;
      const attemptId = missingKeyAttemptId(conversationId, version);
      this.missingKeyAttempts.delete(attemptId);
      this.gaveUpKeyVersions.delete(attemptId);
      this.clearMissingKeyFetch(conversationId, version);
    }
    if (changed) this.persistRemoteKeyCache();
  }
}

async function inspectChatImage(
  bytes: Uint8Array,
  fallbackMime: string | undefined,
): Promise<{ width: number; height: number; filename: string }> {
  let width = 1024;
  let height = 1024;
  let mime = fallbackMime ?? "image/jpeg";
  try {
    const wasm = await loadWasmModule();
    const detected = wasm.detectImageDimensions(bytes);
    if (detected && detected.width > 0 && detected.height > 0) {
      width = detected.width;
      height = detected.height;
    }
    const detectedMime = wasm.detectMimeType(bytes);
    if (detectedMime) mime = detectedMime;
  } catch {
    // Dimensions are optional. Upload still proceeds with the caller mime.
  }
  return { width, height, filename: `image.${extensionForMime(mime)}` };
}

function mediaLabel(mediaType: number | undefined): string {
  if (mediaType === CHAT_MEDIA_TYPE_VIDEO) return "video";
  if (mediaType === CHAT_MEDIA_TYPE_AUDIO) return "audio";
  return "image";
}

function positiveDuration(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined;
  return Math.round(value);
}

function positiveEven(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 2) return undefined;
  const rounded = Math.round(value);
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function extensionForMime(mime: string): string {
  const normalized = mime.toLowerCase();
  if (normalized.includes("png")) return "png";
  if (normalized.includes("webp")) return "webp";
  if (normalized.includes("gif")) return "gif";
  return "jpg";
}

/** `image.png` → `image-1.png`. Receivers key their decrypted-file cache on the name. */
function numberedChatFilename(filename: string, index: number): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return `${filename}-${index}`;
  return `${filename.slice(0, dot)}-${index}${filename.slice(dot)}`;
}

function selectLoadedKey(
  keys: RemotePublicKey[],
  identity: { version: string; publicKey: string },
  matches: (publicKey: string) => boolean,
): RemotePublicKey | undefined {
  const byVersion = keys.find((key) => key.publicKeyVersion === identity.version);
  if (byVersion) return byVersion;
  const byMaterial = keys.find((key) => {
    try {
      return matches(key.publicKey) || key.publicKey === identity.publicKey;
    } catch {
      return key.publicKey === identity.publicKey;
    }
  });
  return byMaterial;
}

/** True when a decrypt error should refresh the sender's signing key and retry. */
export function decryptErrorNeedsSignatureRefresh(message: string): boolean {
  return /ecdsa mismatch|message signature verification failed|signature verification failed/i.test(message);
}

/**
 * Signing-key and public-key failures, including an ECDSA mismatch.
 * Signature failures refresh that sender immediately. The other phrases keep
 * the delayed refresh.
 */
export function decryptErrorsNeedKeyRefresh(errors: Record<string, string>): boolean {
  for (const message of Object.values(errors)) {
    if (legacyDecryptKeyRefreshMessage(message) || decryptErrorNeedsSignatureRefresh(message)) return true;
  }
  return false;
}

function legacyDecryptErrorsNeedKeyRefresh(errors: Record<string, string>): boolean {
  for (const message of Object.values(errors)) {
    if (decryptErrorNeedsSignatureRefresh(message)) continue;
    if (legacyDecryptKeyRefreshMessage(message)) return true;
  }
  return false;
}

function legacyDecryptKeyRefreshMessage(message: string): boolean {
  return /signing key|public key|no matching|not in available versions/i.test(message);
}

function decryptFailureReason(error: string): string {
  if (decryptErrorNeedsSignatureRefresh(error)) {
    const version = error.match(/key_version=(\d+)/)?.[1];
    return version
      ? `ECDSA signature verification failed, key_version=${version}`
      : "ECDSA signature verification failed";
  }
  const clipped = error.replace(/\s+/g, " ").trim();
  return clipped.length > 180 ? `${clipped.slice(0, 177)}...` : clipped || "decrypt failed";
}

function sendersWithDecryptError(
  raws: readonly RawChatEvent[],
  errorsByBlob: ReadonlyMap<string, string>,
  match: (message: string) => boolean,
): string[] {
  const ids: string[] = [];
  for (const raw of raws) {
    const senderId = raw.sender_id?.trim();
    if (!senderId || !raw.encoded_event) continue;
    const message = errorsByBlob.get(raw.encoded_event);
    if (!message || !match(message)) continue;
    if (!ids.includes(senderId)) ids.push(senderId);
  }
  return ids;
}

function mergeDecryptResults(
  encoded: string[],
  first: DecryptEventsResult,
  second: DecryptEventsResult,
): DecryptEventsResult {
  const byBlob = new Map<string, DecryptEventsResult["messages"][number]>();
  for (const message of first.messages) {
    if (message.originalB64) byBlob.set(message.originalB64, message);
  }
  for (const message of second.messages) {
    if (message.originalB64) byBlob.set(message.originalB64, message);
  }
  const firstErrors = errorsByEncodedBlob(encoded, first.errors);
  const secondErrors = errorsByEncodedBlob(encoded, second.errors);
  const errors: Record<string, string> = {};
  encoded.forEach((blob, index) => {
    if (byBlob.has(blob)) return;
    const message = secondErrors.get(blob) ?? firstErrors.get(blob);
    if (message) errors[String(index)] = message;
  });
  return {
    messages: [...byBlob.values()],
    errors,
    conversationKeys: second.conversationKeys ?? first.conversationKeys,
  };
}

function missingKeyAttemptId(conversationId: string, version: string): string {
  return `${conversationId}\0${version}`;
}

function missingVersionsOn(raws: RawChatEvent[], errorsByBlob: Map<string, string>): string[] {
  const versions: string[] = [];
  for (const raw of raws) {
    if (!raw.encoded_event) continue;
    const message = errorsByBlob.get(raw.encoded_event);
    if (!message) continue;
    const version = missingConversationKeyVersion(message);
    if (version && !versions.includes(version)) versions.push(version);
  }
  return versions;
}

function errorsIndexedByEncoded(
  encoded: readonly string[],
  errorsByBlob: ReadonlyMap<string, string>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  encoded.forEach((blob, index) => {
    const message = errorsByBlob.get(blob);
    if (message) errors[String(index)] = message;
  });
  return errors;
}

function errorsByEncodedBlob(encoded: string[], errors: Record<string, string>): Map<string, string> {
  const byBlob = new Map<string, string>();
  for (const [key, message] of Object.entries(errors)) {
    const index = Number(key);
    if (Number.isInteger(index) && encoded[index]) byBlob.set(encoded[index]!, message);
    else if (encoded.includes(key)) byBlob.set(key, message);
  }
  return byBlob;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

function failedDecryptBlobs(encoded: string[], errors: Record<string, string>): Set<string> {
  const failed = new Set<string>();
  for (const key of Object.keys(errors)) {
    const index = Number(key);
    if (Number.isInteger(index) && encoded[index]) failed.add(encoded[index]);
    else if (encoded.includes(key)) failed.add(key);
  }
  return failed;
}

class SealedUploadError extends Error {
  readonly index: number;

  constructor(index: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SealedUploadError";
    this.index = index;
  }
}

const MAX_REPLY_KEY_CHANGES = 16;

function replyNeedsKeyChange(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /reply_to_ckces|replyToCkces|no conversation key for version/i.test(message);
}

function nextReplyQuote(quote: ReplyQuote): ReplyQuote | undefined {
  if (quote === "bounded") return "preview";
  if (quote === "preview") return "none";
  return undefined;
}

function deleteResultFromBatch(eventId: string, batch: DeleteBatchResult): DeleteResult {
  if (batch.deletedIds.includes(eventId)) {
    const sequenceId = batch.rejections.find((row) => row.eventId === eventId)?.sequenceId;
    return sequenceId ? { deleted: true, sequenceId } : { deleted: true };
  }
  if (batch.missingSequenceIds.includes(eventId)) {
    return { deleted: false, error: "Missing X Chat sequence id." };
  }
  const wait = batch.blocked?.retryAfterMs ?? batch.rateLimited?.retryAfterMs;
  if (
    wait !== undefined &&
    (batch.blocked || batch.rateLimited?.skippedIds.includes(eventId))
  ) {
    return { deleted: false, error: `Rate limited; retry after ${wait}ms` };
  }
  const rejection = batch.rejections.find((row) => row.eventId === eventId);
  if (batch.permissionDenied) {
    return {
      deleted: false,
      error:
        "This account can delete its own messages, and other people's messages only when it is a group admin.",
      ...(rejection?.status !== undefined ? { status: rejection.status } : {}),
      ...(rejection?.sequenceId ? { sequenceId: rejection.sequenceId } : {}),
    };
  }
  if (rejection) {
    return {
      deleted: false,
      error: rejection.message,
      ...(rejection.status !== undefined ? { status: rejection.status } : {}),
      ...(rejection.sequenceId ? { sequenceId: rejection.sequenceId } : {}),
    };
  }
  return { deleted: false, error: "X Chat did not delete that message." };
}

function resolvePublicKeySummaryIntervalMs(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_PUBLIC_KEY_SUMMARY_INTERVAL_MS;
  if (value < MIN_PUBLIC_KEY_SUMMARY_INTERVAL_MS) return MIN_PUBLIC_KEY_SUMMARY_INTERVAL_MS;
  return value;
}

function isSnowflakeId(value: string | undefined): value is string {
  return Boolean(value && SNOWFLAKE_ID.test(value));
}

function snowflakeOf(raw: RawChatEvent): string | undefined {
  const id = raw.id?.trim();
  if (isSnowflakeId(id)) return id;
  const sequence = raw.sequence_id?.trim();
  if (isSnowflakeId(sequence)) return sequence;
  return undefined;
}

function createdAtMillis(raw: RawChatEvent): number | undefined {
  const text = raw.created_at?.trim();
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Snowflakes for one Activity envelope. An equal `encoded_event` wins.
 * A timestamp match is only for a row that has no ciphertext. A different
 * `encoded_event` is another message, so it is not this snowflake. The
 * catch-up poll deletes the real id once the events list shows it.
 */
function matchMutedSnowflake(needle: RawChatEvent, candidates: readonly RawChatEvent[]): string | undefined {
  const encoded = needle.encoded_event?.trim();
  const sender = needle.sender_id?.trim();
  const needleMs = createdAtMillis(needle);
  const needleId = needle.id?.trim();
  let encodedHit: { snowflake: string; distance: number } | undefined;
  let timeHit: { snowflake: string; distance: number } | undefined;
  for (const raw of candidates) {
    const rawId = raw.id?.trim();
    if (needleId && rawId === needleId) continue;
    const snowflake = snowflakeOf(raw);
    if (!snowflake || snowflake === needleId) continue;
    const candidateBlob = raw.encoded_event?.trim();
    const sameBlob = Boolean(encoded && candidateBlob === encoded);
    const rawMs = createdAtMillis(raw);
    const distance = needleMs !== undefined && rawMs !== undefined ? Math.abs(rawMs - needleMs) : undefined;
    if (sameBlob) {
      const rank = distance ?? Number.POSITIVE_INFINITY;
      if (!encodedHit || rank < encodedHit.distance) encodedHit = { snowflake, distance: rank };
      continue;
    }
    if (encoded && candidateBlob && candidateBlob !== encoded) continue;
    if (!sender || raw.sender_id?.trim() !== sender) continue;
    if (distance === undefined || distance > MUTED_SNOWFLAKE_WINDOW_MS) continue;
    if (!timeHit || distance < timeHit.distance) timeHit = { snowflake, distance };
  }
  return encodedHit?.snowflake ?? timeHit?.snowflake;
}

function mutedPlaceholderAliases(raw: RawChatEvent, eventId: string, sequenceId: string): string[] | undefined {
  const aliasIds: string[] = [];
  const cipher = cipherReplayKey(raw.encoded_event);
  if (cipher) aliasIds.push(cipher);
  if (isSnowflakeId(sequenceId) && sequenceId !== eventId) aliasIds.push(sequenceId);
  return aliasIds.length > 0 ? aliasIds : undefined;
}

function pageHasWatermark(page: RawChatEventsPage, watermarkId: string): boolean {
  if (watermarkId === "empty") return true;
  return (page.data ?? []).some(
    (event) => event.id === watermarkId || event.sequence_id === watermarkId,
  );
}

function clipReason(message: string): string {
  const clipped = message.replace(/\s+/g, " ").trim();
  if (!clipped) return "lookup failed";
  return clipped.length > 180 ? `${clipped.slice(0, 177)}...` : clipped;
}

function rateLimitWaitMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const status = (error as { status?: number }).status;
  if (status !== 429 && status !== 402) return undefined;
  const retry = (error as { retryAfterMs?: number }).retryAfterMs;
  return typeof retry === "number" && retry > 0 ? retry : 15_000;
}

export type { RemotePublicKey };
export {
  CHAT_INACCESSIBLE_BACKOFF_MS,
  CHAT_INACCESSIBLE_RECHECK_MS,
  ChatConversationInaccessibleError,
  isConversationInaccessibleError,
} from "./inaccessible.js";
