import { assertArchiveWriteAllowed } from "../archive-mode.js";
import { classicDmLinkSignals } from "../bot/linkroast.js";
import { log } from "../log.js";
import { memberIdsFromConversation, normalizePublicKeys, type RemotePublicKey } from "../chat/wire.js";
import type { RawChatConversationsPage, RawChatEventsPage } from "../chat/http.js";
import { deleteOneByOne } from "../chat/delete-batch.js";
import { isChatGroupId } from "../chat/ids.js";
import {
  DM_IMAGES_PER_MESSAGE,
  deliverImageBatches,
  uploadImageSlot,
  type SendImagesOptions,
  type SendImagesResult,
} from "./image-attachments.js";
import type {
  DeleteBatchResult,
  DeleteHint,
  DeleteResult,
  DeleteTarget,
  DmEvent,
  MediaCaption,
  Mention,
  OutboundAudio,
  OutboundImage,
  OutboundVideo,
  SendMessageResult,
  TokenSet,
  XUser,
} from "../types.js";
import {
  DM_EVENT_FIELDS,
  DM_EXPANSIONS,
  EVENT_TYPES,
  USER_FIELDS,
  type XClient,
} from "./client.js";
import { openDedicatedActivityStream } from "../chat/activity-connection.js";
import { API_FETCH_BYTES_TIMEOUT_MS, fetchWithTransientRetry } from "./fetch-retry.js";
import {
  accessTokenNeedsRefresh,
  clearReauthMarker,
  diskTokenSupersedes,
  loadTokensFromDisk,
  persistTokens,
  REAUTH_EXIT_CODE,
  REAUTH_LOG_LINE,
  requestRefreshedTokens,
  scrubSecrets,
  tokenLockPath,
  withTokenFileLock,
  writeReauthMarker,
} from "./token-file.js";

export {
  ACCESS_TOKEN_REFRESH_SKEW_MS,
  clearReauthMarker,
  loadTokensFromDisk,
  persistTokens,
  REAUTH_EXIT_CODE,
  REAUTH_HINT,
  REAUTH_LOG_LINE,
  REFRESH_SHUTDOWN_WAIT_MS,
  reauthMarkerPath,
} from "./token-file.js";

const API_BASE = "https://api.x.com";
/** X documents 5 MB for `dm_image`. GIFs are capped here too so a command cannot pull a huge file. */
const DM_IMAGE_MAX_BYTES = 5_000_000;
/**
 * `chat_message_event.fields` for GET /2/chat/conversations/:id/events.
 * The API accepts only `id`, `conversation_id`, `conversation_token`,
 * `created_at`, `encoded_event`, `is_trusted`, `previous_id`, `sender_id`,
 * and `message_event_signature`. `created_at_msec` and `sequence_id` return
 * HTTP 400; those values are read from the payload when present.
 * `message_event_signature` and `is_trusted` are allowed but unused:
 * decrypt consumes `encoded_event` only.
 */
export const CHAT_MESSAGE_EVENT_FIELDS = [
  "id",
  "sender_id",
  "conversation_id",
  "created_at",
  "encoded_event",
  "conversation_token",
  "previous_id",
].join(",");

interface LiveClientOptions {
  clientId?: string;
  clientSecret?: string;
  tokenPath?: string;
  tokens: TokenSet;
  /** Production uses `process.exit`. Tests pass a function that throws. */
  exitProcess?: (code: number) => never;
}

export interface ApiError extends Error {
  status?: number;
  body?: unknown;
  /** How long callers should wait before retrying, when the API asked us to back off. */
  retryAfterMs?: number;
}

/** Used when a 429 has neither x-rate-limit-reset nor Retry-After. */
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 15_000;
const MIN_RATE_LIMIT_BACKOFF_MS = 1_000;
/**
 * HTTP 402 means credits are depleted. Polling again on the normal interval
 * just burns the window, so wait several minutes before the next attempt.
 */
export const CREDITS_DEPLETED_BACKOFF_MS = 5 * 60 * 1000;

/** X's 400 body when the app may not request a stream replay. */
export function activityBackfillRejected(body: string): boolean {
  return /backfill_minutes/i.test(body) && /not authorized/i.test(body);
}

export class LiveXClient implements XClient {
  private tokens: TokenSet;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private readonly tokenPath?: string;
  private readonly exitProcess: (code: number) => never;
  private refreshPromise: Promise<void> | undefined;
  private shuttingDown = false;
  /** False after X rejects `backfill_minutes` for this app. */
  private activityBackfillAllowed = true;
  /** Runs before exit 75. Must not throw a token or a request URL. */
  private onReauth?: () => Promise<void> | void;

  constructor(options: LiveClientOptions) {
    this.tokens = options.tokens;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.tokenPath = options.tokenPath;
    this.exitProcess =
      options.exitProcess ??
      ((code: number): never => {
        process.exit(code);
      });
  }

  /** SIGTERM: do not start another refresh. An in-flight one is allowed to finish. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /** Operator alert before the re-auth exit. The hook must not log secrets. */
  setOnReauth(hook: (() => Promise<void> | void) | undefined): void {
    this.onReauth = hook;
  }

  /** Expiry only. The access token is not included. */
  tokenExpiresAtMs(): number | undefined {
    return this.tokens.expiresAtMs;
  }

  /** Resolves when the in-flight refresh finishes, or after `timeoutMs`. */
  async waitForRefresh(timeoutMs: number): Promise<void> {
    const pending = this.refreshPromise;
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async getMe(): Promise<XUser> {
    const data = await this.request<{ data: XUser }>("/2/users/me", {
      search: { "user.fields": USER_FIELDS },
    });
    return data.data;
  }

  async getUserByUsername(username: string): Promise<XUser | undefined> {
    const handle = username.replace(/^@/, "");
    try {
      const data = await this.request<{ data: XUser }>(
        `/2/users/by/username/${encodeURIComponent(handle)}`,
        { search: { "user.fields": USER_FIELDS } },
      );
      return data.data;
    } catch (error) {
      if ((error as ApiError).status === 404) return undefined;
      throw error;
    }
  }

  /**
   * Public posts for `!troll`. Uses the user token (`tweet.read`, `users.read`).
   * `max_results` must be 5–100. Failures propagate so the caller can roast
   * from chat context alone.
   */
  async listRecentPosts(userId: string): Promise<string[]> {
    const payload = await this.request<{ data?: { text?: string }[] }>(
      `/2/users/${encodeURIComponent(userId)}/tweets`,
      {
        search: {
          max_results: "5",
          "tweet.fields": "text",
          exclude: "retweets,replies",
        },
      },
    );
    const posts: string[] = [];
    for (const tweet of payload.data ?? []) {
      const text = tweet.text?.trim();
      if (text) posts.push(text);
    }
    return posts;
  }

  async getUserById(id: string): Promise<XUser | undefined> {
    try {
      const data = await this.request<{ data: XUser }>(`/2/users/${encodeURIComponent(id)}`, {
        search: { "user.fields": USER_FIELDS },
      });
      return data.data;
    } catch (error) {
      if ((error as ApiError).status === 404) return undefined;
      throw error;
    }
  }

  async listDmEvents(params: {
    maxResults?: number;
    paginationToken?: string;
  }): Promise<{ events: DmEvent[]; nextToken?: string }> {
    return this.listEvents("/2/dm_events", params);
  }

  async listConversationDmEvents(params: {
    conversationId: string;
    maxResults?: number;
    paginationToken?: string;
  }): Promise<{ events: DmEvent[]; nextToken?: string }> {
    return this.listEvents(
      `/2/dm_conversations/${encodeURIComponent(params.conversationId)}/dm_events`,
      params,
    );
  }

  private async listEvents(
    pathname: string,
    params: { maxResults?: number; paginationToken?: string },
  ): Promise<{ events: DmEvent[]; nextToken?: string }> {
    const search: Record<string, string> = {
      max_results: String(params.maxResults ?? 50),
      event_types: EVENT_TYPES,
      "dm_event.fields": DM_EVENT_FIELDS,
      expansions: DM_EXPANSIONS,
      "user.fields": USER_FIELDS,
    };
    if (params.paginationToken) {
      search.pagination_token = params.paginationToken;
    }

    const payload = await this.request<RawEventsResponse>(pathname, { search });
    const users = indexUsers(payload.includes?.users ?? []);
    const events = (payload.data ?? []).map((raw) => normalizeClassicDmEvent(raw, users));
    return {
      events,
      nextToken: payload.meta?.next_token,
    };
  }

  async sendMessage(conversationId: string, text: string): Promise<SendMessageResult> {
    const payload = await this.request<{
      data: { dm_conversation_id: string; dm_event_id: string };
    }>(`/2/dm_conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: "POST",
      json: { text },
    });
    return {
      dmConversationId: payload.data.dm_conversation_id,
      dmEventId: payload.data.dm_event_id,
    };
  }

  /**
   * Classic DM image: chunked upload (`dm_image` / `dm_gif`) then
   * `attachments: [{ media_id }]` on the conversation message.
   * Needs a user token that can upload media (`media.write`). Callers post
   * the image URL as text when this throws.
   *
   * `text` is omitted unless the caller set a caption. CreateMessageRequest
   * accepts an attachments-only body (`CreateAttachmentsMessageRequest`).
   * When `text` is present it must be at least one character, so `""` is
   * invalid. Adult posts set that text to the requester's `@handle`. Classic
   * DMs have no reply field, so the mention is the message text beside the
   * attachment. `!imagine` still omits `text`.
   */
  async sendImage(conversationId: string, image: OutboundImage): Promise<SendMessageResult> {
    if (!image.bytes || image.bytes.byteLength === 0) {
      throw new Error("No image bytes to attach.");
    }
    if (image.bytes.byteLength > DM_IMAGE_MAX_BYTES) {
      throw new Error("Image exceeds the DM image size limit.");
    }
    const spec = dmMediaSpec(image.mimeType);
    const mediaId = await this.uploadDmImage(image.bytes, spec);
    return this.postDmAttachments(conversationId, [mediaId], image.caption);
  }

  /**
   * One classic DM message holds one `media_id` (`DM_IMAGES_PER_MESSAGE`).
   * Uploads that fail are skipped. A 429 or 402 stops the remaining images
   * after any media already uploaded has been sent.
   */
  async sendImages(
    conversationId: string,
    images: readonly OutboundImage[],
    options?: SendImagesOptions,
  ): Promise<SendImagesResult> {
    const uploaded: string[] = [];
    let uploadLimited: SendImagesResult["rateLimited"];
    for (const image of images) {
      const slot = await uploadImageSlot(
        image,
        (current) => this.uploadOneDmImage(current),
        options?.substitute,
      );
      if (slot.rateLimited) {
        uploadLimited = slot.rateLimited;
        break;
      }
      if (slot.value) uploaded.push(slot.value);
    }
    const caption = images.find((image) => image.caption)?.caption;
    const delivered = await deliverImageBatches({
      items: uploaded,
      perMessage: DM_IMAGES_PER_MESSAGE,
      send: (batch) => this.postDmAttachments(conversationId, batch, caption),
    });
    if (uploadLimited && !delivered.rateLimited) delivered.rateLimited = uploadLimited;
    return delivered;
  }

  private async uploadOneDmImage(image: OutboundImage): Promise<string | undefined> {
    if (!image.bytes || image.bytes.byteLength === 0) return undefined;
    if (image.bytes.byteLength > DM_IMAGE_MAX_BYTES) {
      log.warn("Skipping a DM image that exceeds the size limit");
      return undefined;
    }
    const spec = dmMediaSpec(image.mimeType);
    return this.uploadDmImage(image.bytes, spec);
  }

  private async postDmAttachments(
    conversationId: string,
    mediaIds: readonly string[],
    caption?: MediaCaption,
  ): Promise<SendMessageResult> {
    const payload = await this.request<{
      data: { dm_conversation_id: string; dm_event_id: string };
    }>(`/2/dm_conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: "POST",
      json: {
        ...(caption?.text ? { text: caption.text } : {}),
        attachments: mediaIds.map((mediaId) => ({ media_id: mediaId })),
      },
    });
    return {
      dmConversationId: payload.data.dm_conversation_id,
      dmEventId: payload.data.dm_event_id,
    };
  }

  /**
   * Classic group DMs upload `dm_image` / `dm_gif` only. An mp4 is not attached
   * here; `!video` posts the temporary URL instead.
   */
  async sendVideo(_conversationId: string, _video: OutboundVideo): Promise<SendMessageResult> {
    throw new Error("Classic group DMs cannot attach an mp4.");
  }

  /**
   * Classic group DMs upload `dm_image` / `dm_gif` only. An mp3 is not attached
   * here. `!voice` tells the group that encrypted Chat is required.
   */
  async sendAudio(_conversationId: string, _audio: OutboundAudio): Promise<SendMessageResult> {
    throw new Error("Classic group DMs cannot attach audio.");
  }

  private async uploadDmImage(
    bytes: Uint8Array,
    spec: { mediaType: string; mediaCategory: "dm_image" | "dm_gif"; filename: string },
  ): Promise<string> {
    const initialized = await this.request<unknown>("/2/media/upload/initialize", {
      method: "POST",
      json: {
        media_type: spec.mediaType,
        total_bytes: bytes.byteLength,
        media_category: spec.mediaCategory,
        shared: false,
      },
    });
    const mediaId = readMediaId(initialized);
    await this.request(`/2/media/upload/${encodeURIComponent(mediaId)}/append`, {
      method: "POST",
      form: () => {
        const form = new FormData();
        form.append("segment_index", "0");
        form.append("media", new Blob([Buffer.from(bytes)], { type: spec.mediaType }), spec.filename);
        return form;
      },
    });
    await this.request(`/2/media/upload/${encodeURIComponent(mediaId)}/finalize`, {
      method: "POST",
    });
    return mediaId;
  }

  async sendDirectMessage(
    participantId: string,
    text: string,
  ): Promise<SendMessageResult> {
    const payload = await this.request<{
      data: { dm_conversation_id: string; dm_event_id: string };
    }>(`/2/dm_conversations/with/${encodeURIComponent(participantId)}/messages`, {
      method: "POST",
      json: { text },
    });
    return {
      dmConversationId: payload.data.dm_conversation_id,
      dmEventId: payload.data.dm_event_id,
    };
  }

  async getAccessToken(): Promise<string> {
    await this.ensureFreshToken();
    return this.tokens.accessToken;
  }

  /**
   * `GET /2/activity/subscriptions` requires the app-only bearer.
   * The user access token returns 403, so this does not refresh or send it.
   */
  async listActivitySubscriptions(appBearer?: string): Promise<unknown> {
    const token = appBearer?.trim();
    if (!token) {
      throw new Error(
        "ACTIVITY_BEARER_TOKEN is required for GET /2/activity/subscriptions. The user access token returns 403 on list. Create chat.received still uses the user access token (scope dm.read).",
      );
    }
    return this.request("/2/activity/subscriptions", {
      search: { max_results: "1000" },
      bearer: token,
    });
  }

  /**
   * `POST /2/activity/subscriptions` for `chat.received` requires the user
   * access token (scope dm.read). The app-only bearer returns OauthAccessTokenRequired.
   */
  async createActivitySubscription(body: Record<string, unknown>): Promise<unknown> {
    return this.request("/2/activity/subscriptions", { method: "POST", json: body });
  }

  /**
   * Long-lived Activity stream on its own HTTP/2 session, with
   * `backfill_minutes=2`. Does not parse the body; the caller reads NDJSON.
   * 429/402 throw with `retryAfterMs`, matching the pollers. A shared session
   * was not the cause of late replies; decrypt no longer runs on this thread.
   */
  async openActivityStream(token: string, signal: AbortSignal): Promise<Response> {
    let response = await openDedicatedActivityStream({
      token,
      signal,
      origin: API_BASE,
      backfillMinutes: this.activityBackfillAllowed ? undefined : 0,
    });
    let text: string | undefined;
    if (!response.ok && this.activityBackfillAllowed && response.status === 400) {
      text = await response.text();
      if (activityBackfillRejected(text)) {
        // Some apps are not authorized for backfill_minutes. Stop asking for
        // it; the Chat poll and missed-message reconnect still cover gaps.
        this.activityBackfillAllowed = false;
        log.warn("Activity stream: X rejected backfill_minutes; reconnecting without it");
        text = undefined;
        response = await openDedicatedActivityStream({
          token,
          signal,
          origin: API_BASE,
          backfillMinutes: 0,
        });
      }
    }
    if (!response.ok) {
      text ??= await response.text();
      const error = new Error(
        `GET /2/activity/stream -> ${response.status}: ${text.slice(0, 300)}`,
      ) as ApiError;
      error.status = response.status;
      applyRateLimit(error, response);
      throw error;
    }
    return response;
  }

  async deleteEvents(
    conversationId: string,
    targets: readonly DeleteTarget[],
  ): Promise<DeleteBatchResult> {
    return deleteOneByOne(conversationId, targets, (eventId, hint) => this.deleteEvent(eventId, hint), {
      chat: isChatGroupId(conversationId),
    });
  }

  async deleteEvent(eventId: string, _hint?: DeleteHint): Promise<DeleteResult> {
    try {
      const payload = await this.request<{ data?: { deleted?: boolean } }>(
        `/2/dm_events/${encodeURIComponent(eventId)}`,
        { method: "DELETE" },
      );
      return { deleted: Boolean(payload.data?.deleted) };
    } catch (error) {
      const err = error as ApiError;
      const message =
        err.message ||
        "Delete failed. Official v2 delete only works for events owned by the authenticated user.";
      log.warn(`DELETE /2/dm_events/${eventId} failed: ${message}`);
      return { deleted: false, error: message };
    }
  }

  async getChatConversationEvents(
    conversationId: string,
    params: { maxResults?: number; paginationToken?: string },
  ): Promise<RawChatEventsPage> {
    const search: Record<string, string> = {
      max_results: String(params.maxResults ?? 50),
      "chat_message_event.fields": CHAT_MESSAGE_EVENT_FIELDS,
    };
    if (params.paginationToken) search.pagination_token = params.paginationToken;
    return this.request<RawChatEventsPage>(
      `/2/chat/conversations/${encodeURIComponent(conversationId)}/events`,
      { search },
    );
  }

  /**
   * Inbox for the authenticated user (`GET /2/chat/conversations`).
   * One page per call. Discovery paces pagination so a large inbox is not
   * fetched in a tight loop. Group filtering happens in the caller.
   */
  async listChatConversations(params: {
    maxResults?: number;
    paginationToken?: string;
  }): Promise<RawChatConversationsPage> {
    const maxResults = params.maxResults ?? 50;
    const search: Record<string, string> = {
      max_results: String(Math.min(100, Math.max(1, maxResults))),
    };
    if (params.paginationToken) search.pagination_token = params.paginationToken;
    return this.request<RawChatConversationsPage>("/2/chat/conversations", { search });
  }

  async getChatMemberIds(conversationId: string): Promise<string[]> {
    const body = await this.request<unknown>(
      `/2/chat/conversations/${encodeURIComponent(conversationId)}`,
      { search: { expansions: "member_ids,admin_ids,participant_ids" } },
    );
    return memberIdsFromConversation(body);
  }

  async getUserPublicKeys(userId: string): Promise<RemotePublicKey[]> {
    const body = await this.request<unknown>(
      `/2/users/${encodeURIComponent(userId)}/public_keys`,
    );
    return normalizePublicKeys(body, userId);
  }

  async addUserPublicKey(
    userId: string,
    body: Record<string, unknown>,
  ): Promise<{ version?: string }> {
    const payload = await this.request<{ data?: { public_key_version?: string } }>(
      `/2/users/${encodeURIComponent(userId)}/public_keys`,
      { method: "POST", json: body },
    );
    return { version: payload.data?.public_key_version };
  }

  /**
   * Encrypted Chat media upload for an inline photo.
   * `ciphertext` must already be `encryptStream`'d with the conversation key.
   * `POST /2/chat/media/upload/initialize|/{id}/append|/{id}/finalize`.
   * Requires `media.write`. Returns `media_hash_key` for encryptMessage.
   * This is not classic DM `dm_image` (`POST /2/media/upload`).
   */
  async uploadChatMedia(conversationId: string, ciphertext: Uint8Array): Promise<string> {
    if (ciphertext.byteLength === 0) {
      throw new Error("Chat media upload received empty ciphertext.");
    }
    const started = await this.beginChatMediaUpload(conversationId, ciphertext.byteLength);
    await this.finishChatMediaUpload(
      conversationId,
      started.sessionId,
      started.mediaHashKey,
      ciphertext,
    );
    return started.mediaHashKey;
  }

  /** Reserve `media_hash_key` for a ciphertext of `totalBytes`. Does not upload bytes. */
  async beginChatMediaUpload(
    conversationId: string,
    totalBytes: number,
  ): Promise<{ sessionId: string; mediaHashKey: string }> {
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      throw new Error("Chat media upload received an empty size.");
    }
    const conversation = chatMediaConversationId(conversationId);
    const initialized = await this.request<{
      data?: { session_id?: string; media_hash_key?: string };
    }>("/2/chat/media/upload/initialize", {
      method: "POST",
      json: { conversation_id: conversation, total_bytes: totalBytes },
    });
    const sessionId = initialized.data?.session_id;
    const mediaHashKey = initialized.data?.media_hash_key;
    if (!sessionId || !mediaHashKey) {
      throw new Error("Chat media initialize returned no session_id/media_hash_key.");
    }
    return { sessionId, mediaHashKey };
  }

  /** Append and finalize ciphertext for a session from {@link beginChatMediaUpload}. */
  async finishChatMediaUpload(
    conversationId: string,
    sessionId: string,
    mediaHashKey: string,
    ciphertext: Uint8Array,
  ): Promise<void> {
    if (ciphertext.byteLength === 0) {
      throw new Error("Chat media upload received empty ciphertext.");
    }
    const conversation = chatMediaConversationId(conversationId);
    const chunkSize = 3 * 1024 * 1024;
    let parts = 0;
    for (let offset = 0, segment = 0; offset < ciphertext.byteLength; offset += chunkSize, segment += 1) {
      const piece = ciphertext.subarray(offset, offset + chunkSize);
      await this.request(`/2/chat/media/upload/${encodeURIComponent(sessionId)}/append`, {
        method: "POST",
        json: {
          conversation_id: conversation,
          media_hash_key: mediaHashKey,
          segment_index: segment,
          media: Buffer.from(piece).toString("base64"),
        },
      });
      parts += 1;
    }
    await this.request(`/2/chat/media/upload/${encodeURIComponent(sessionId)}/finalize`, {
      method: "POST",
      json: {
        conversation_id: conversation,
        media_hash_key: mediaHashKey,
        num_parts: String(Math.max(parts, 1)),
      },
    });
  }

  /**
   * Encrypted Chat media download.
   * `GET /2/chat/media/{conversation_id}/{media_hash_key}` returns the ciphertext
   * (`application/octet-stream`). Decrypt with the conversation key (`decryptStream`).
   * A 429 or 402 throws with `retryAfterMs`, same as the other Chat reads.
   */
  async downloadChatMedia(
    conversationId: string,
    mediaHashKey: string,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    const hash = mediaHashKey.trim();
    if (!/^[A-Za-z0-9]{1,80}$/.test(hash)) {
      throw new Error("Chat media hash key is not a token this client will request.");
    }
    const conversation = chatMediaConversationId(conversationId);
    if (!/^[A-Za-z0-9:_-]{1,80}$/.test(conversation)) {
      throw new Error("Chat media conversation id is not a token this client will request.");
    }
    return this.requestBytes(`/2/chat/media/${conversation}/${hash}`, options?.maxBytes);
  }

  async sendChatMessage(
    conversationId: string,
    body: Record<string, string>,
  ): Promise<{ messageId: string; sequenceId?: string; encodedMessageEvent?: string }> {
    const payload = await this.request<{
      data?: {
        sequence_id?: unknown;
        sequenceId?: unknown;
        encoded_message_event?: unknown;
      };
    }>(`/2/chat/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: "POST",
      json: body,
    });
    const data = payload.data;
    const sequenceId = firstResponseString(data?.sequence_id, data?.sequenceId);
    const encodedMessageEvent = firstResponseString(data?.encoded_message_event);
    return {
      messageId: body.message_id ?? "",
      ...(sequenceId ? { sequenceId } : {}),
      ...(encodedMessageEvent ? { encodedMessageEvent } : {}),
    };
  }

  async deleteChatMessages(
    conversationId: string,
    body: Record<string, unknown>,
  ): Promise<{ deleted: boolean }> {
    const payload = await this.request<{ data?: { deleted?: boolean } }>(
      `/2/chat/conversations/${encodeURIComponent(conversationId)}/messages/delete`,
      { method: "POST", json: body },
    );
    return { deleted: Boolean(payload.data?.deleted) };
  }

  async addChatConversationKeys(
    conversationId: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    await this.request(`/2/chat/conversations/${encodeURIComponent(conversationId)}/keys`, {
      method: "POST",
      json: body,
    });
  }

  private async request<T>(
    pathname: string,
    options: {
      method?: string;
      search?: Record<string, string>;
      json?: unknown;
      /** Recreated on auth retry. Fetch sets the multipart boundary. */
      form?: () => FormData;
      retryAuth?: boolean;
      /** App-only bearer. Skips user-token refresh; a 401 is not retried as the user. */
      bearer?: string;
    } = {},
  ): Promise<T> {
    const method = options.method ?? "GET";
    assertArchiveWriteAllowed(method, pathname);
    const appBearer = options.bearer?.trim();
    if (!appBearer) {
      await this.ensureFreshToken();
    }
    const url = new URL(pathname, API_BASE);
    for (const [key, value] of Object.entries(options.search ?? {})) {
      url.searchParams.set(key, value);
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${appBearer || this.tokens.accessToken}`,
    };
    const init: RequestInit = {
      method,
      headers,
    };
    if (options.form) {
      init.body = options.form();
    } else if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.json);
    }

    const response = await fetchWithTransientRetry(url, init);
    if (response.status === 401 && !appBearer && options.retryAuth !== false) {
      await this.refreshAccessToken();
      return this.request<T>(pathname, { ...options, retryAuth: false });
    }

    if (response.status === 429 || response.status === 402) {
      const error = new Error("rate limit") as ApiError;
      error.status = response.status;
      applyRateLimit(error, response);
      throw error;
    }

    const text = await response.text();
    let body: unknown = {};
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        if (!response.ok) {
          const error = new Error(
            `X API ${method} ${pathname} -> ${response.status}: ${text.slice(0, 500)}`,
          ) as ApiError;
          error.status = response.status;
          throw error;
        }
      }
    }
    if (!response.ok) {
      const error = new Error(
        `X API ${method} ${pathname} -> ${response.status}: ${text.slice(0, 500)}`,
      ) as ApiError;
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body as T;
  }

  /**
   * GET a binary body. Same auth and 429/402 handling as {@link request}.
   * Does not parse JSON and does not log the bytes.
   */
  private async requestBytes(pathname: string, maxBytes?: number, retryAuth = true): Promise<Uint8Array> {
    const method = "GET";
    assertArchiveWriteAllowed(method, pathname);
    await this.ensureFreshToken();
    const url = new URL(pathname, API_BASE);
    const response = await fetchWithTransientRetry(url, {
      method,
      headers: { Authorization: `Bearer ${this.tokens.accessToken}` },
    }, { timeoutMs: API_FETCH_BYTES_TIMEOUT_MS });
    if (response.status === 401 && retryAuth) {
      await response.body?.cancel().catch(() => undefined);
      await this.refreshAccessToken();
      return this.requestBytes(pathname, maxBytes, false);
    }
    if (response.status === 429 || response.status === 402) {
      await response.body?.cancel().catch(() => undefined);
      const error = new Error("rate limit") as ApiError;
      error.status = response.status;
      applyRateLimit(error, response);
      throw error;
    }
    if (!response.ok) {
      const text = await response.text();
      const error = new Error(
        `X API GET ${pathname} -> ${response.status}: ${text.slice(0, 500)}`,
      ) as ApiError;
      error.status = response.status;
      throw error;
    }
    return readLimitedBytes(response, maxBytes);
  }

  private async ensureFreshToken(): Promise<void> {
    // A still-valid access token is used as-is so a restart does not rotate it.
    if (!accessTokenNeedsRefresh(this.tokens)) return;
    await this.refreshAccessToken();
  }

  private async refreshAccessToken(): Promise<void> {
    if (this.refreshPromise) {
      await this.refreshPromise;
      return;
    }
    if (this.shuttingDown) {
      throw new Error("Shutdown in progress; not starting a new token refresh.");
    }
    if (!this.clientId) {
      throw new Error("CLIENT_ID is required to refresh OAuth 2.0 tokens.");
    }

    const run = this.refreshLocked();
    this.refreshPromise = run;
    try {
      await run;
    } finally {
      this.refreshPromise = undefined;
    }
  }

  private async refreshLocked(): Promise<void> {
    const memory = this.tokens;
    const body = async (): Promise<void> => {
      const disk = this.tokenPath ? loadTokensFromDisk(this.tokenPath) : undefined;
      if (disk && diskTokenSupersedes(disk, memory)) {
        this.tokens = {
          accessToken: disk.accessToken,
          refreshToken: disk.refreshToken ?? memory.refreshToken,
          expiresAtMs: disk.expiresAtMs,
          botUserId: disk.botUserId ?? memory.botUserId,
        };
        if (this.tokenPath) clearReauthMarker(this.tokenPath);
        return;
      }
      const refreshToken = disk?.refreshToken || memory.refreshToken;
      if (!refreshToken) {
        throw new Error(
          "Access token expired and no refresh token is stored. Re-run `npm run oauth` with the offline.access scope.",
        );
      }
      const outcome = await requestRefreshedTokens({
        clientId: this.clientId!,
        clientSecret: this.clientSecret,
        refreshToken,
      });
      if (outcome.kind === "rejected") {
        const botUserId = memory.botUserId ?? disk?.botUserId;
        try {
          writeReauthMarker(this.tokenPath, {
            error: outcome.error,
            botUserId,
            secrets: [refreshToken, memory.accessToken, disk?.accessToken ?? "", disk?.refreshToken ?? ""],
          });
        } catch {
          log.error(
            "Could not write data/reauth-needed. The supervisor will keep waiting until tokens.json changes.",
          );
        }
        log.error(REAUTH_LOG_LINE);
        if (this.onReauth) {
          try {
            await this.onReauth();
          } catch {
            log.warn("Re-auth alert failed");
          }
        }
        this.exitProcess(REAUTH_EXIT_CODE);
      }
      const next: TokenSet = {
        ...memory,
        accessToken: outcome.accessToken,
        refreshToken: outcome.refreshToken ?? refreshToken,
        expiresAtMs: Date.now() + outcome.expiresInSec * 1000,
        botUserId: memory.botUserId ?? disk?.botUserId,
      };
      if (this.tokenPath) {
        try {
          persistTokens(this.tokenPath, next);
        } catch (error) {
          this.tokens = next;
          const detail = error instanceof Error ? scrubSecrets(error.message, [refreshToken, next.accessToken]) : "unknown";
          log.error(
            `Refreshed OAuth tokens could not be saved (${detail}). They are in memory for this process only; a restart will lose them.`,
          );
          return;
        }
      }
      this.tokens = next;
      if (this.tokenPath) clearReauthMarker(this.tokenPath);
      log.info("Refreshed OAuth 2.0 user access token");
    };

    if (this.tokenPath) {
      await withTokenFileLock(tokenLockPath(this.tokenPath), body);
      return;
    }
    await body();
  }
}

/** First non-empty string among response fields. Numbers are accepted as ids. */
function firstResponseString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

/**
 * Attach `retryAfterMs` and a stable message for HTTP 429 and 402.
 * Other statuses are left unchanged.
 */
function applyRateLimit(error: ApiError, response: Response): void {
  if (response.status !== 429 && response.status !== 402) return;
  const fromHeaders = headerBackoffMs(response.headers, Date.now());
  const waitMs =
    response.status === 402
      ? Math.max(fromHeaders ?? 0, CREDITS_DEPLETED_BACKOFF_MS)
      : (fromHeaders ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
  error.retryAfterMs = waitMs;
  error.message =
    response.status === 402
      ? `Credits depleted; retry after ${waitMs}ms`
      : `Rate limited; retry after ${waitMs}ms`;
}

/**
 * Milliseconds until a 429/402 window lifts, from `x-rate-limit-reset` (UTC
 * epoch seconds) and/or `Retry-After` (delay-seconds or HTTP-date). Returns
 * undefined when neither header is usable so the caller can apply a default.
 * When both are present, the longer wait wins.
 */
export function headerBackoffMs(headers: Headers, now = Date.now()): number | undefined {
  const waits: number[] = [];

  const resetRaw = headers.get("x-rate-limit-reset");
  if (resetRaw) {
    const resetSec = Number(resetRaw);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      waits.push(resetSec * 1000 - now);
    }
  }

  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (retryAfter.trim() !== "" && Number.isFinite(seconds)) {
      waits.push(seconds * 1000);
    } else {
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) {
        waits.push(dateMs - now);
      }
    }
  }

  if (waits.length === 0) return undefined;
  return Math.max(MIN_RATE_LIMIT_BACKOFF_MS, ...waits);
}

interface RawEventsResponse {
  data?: RawDmEvent[];
  includes?: { users?: XUser[] };
  meta?: { next_token?: string };
}

interface RawDmEvent {
  id: string;
  event_type: DmEvent["eventType"];
  dm_conversation_id?: string;
  created_at?: string;
  sender_id?: string;
  participant_ids?: string[];
  text?: string;
  entities?: {
    mentions?: { username: string; id?: string }[];
    urls?: { url?: string; expanded_url?: string; display_url?: string }[];
  };
  /**
   * Post ids linked in the message, including a shared post whose text has no URL.
   * Not a reply-to DM author. Copied onto `linkSignals` and never onto `replyToSenderId`.
   */
  referenced_tweets?: { id?: string }[];
}

function indexUsers(users: XUser[]): Map<string, XUser> {
  const map = new Map<string, XUser>();
  for (const user of users) {
    map.set(user.id, user);
    if (user.username) {
      map.set(user.username.toLowerCase(), user);
    }
  }
  return map;
}

/**
 * Classic DM events from `GET /2/dm_events` have no reply-to-message sender.
 * `referenced_tweets` is a post URL found in the text, not the author of a
 * DM this event quotes. Reply-target moderation is filled in by
 * `chatEventToDm` for encrypted X Chat only.
 */
export function normalizeClassicDmEvent(raw: RawDmEvent, users: Map<string, XUser>): DmEvent {
  const participantIds = raw.participant_ids ?? [];
  const mentions: Mention[] = (raw.entities?.mentions ?? []).map((mention) => ({
    username: mention.username,
    id: mention.id,
  }));
  const linkSignals = classicDmLinkSignals(raw);
  return {
    id: raw.id,
    eventType: raw.event_type,
    conversationId: raw.dm_conversation_id ?? "",
    createdAt: raw.created_at,
    senderId: raw.sender_id,
    sender: raw.sender_id ? users.get(raw.sender_id) : undefined,
    participantIds,
    participants: participantIds
      .map((id) => users.get(id) ?? { id })
      .filter((user): user is XUser => Boolean(user)),
    text: raw.text,
    mentions,
    ...(linkSignals ? { linkSignals } : {}),
  };
}

/**
 * Read a response body in chunks.
 * A declared Content-Length over `maxBytes` is refused before the body is kept.
 * Unset `maxBytes` still streams, then returns the whole body. Decrypt needs
 * those bytes in memory; the file is written only after decrypt.
 */
async function readLimitedBytes(response: Response, maxBytes: number | undefined): Promise<Uint8Array> {
  const declared = contentLengthOf(response);
  if (maxBytes !== undefined && declared !== undefined && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw mediaCapError(declared, maxBytes);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (maxBytes !== undefined && bytes.byteLength > maxBytes) throw mediaCapError(bytes.byteLength, maxBytes);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw mediaCapError(total, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function contentLengthOf(response: Response): number | undefined {
  const header = response.headers.get("content-length");
  if (!header) return undefined;
  const parsed = Number(header);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

function mediaCapError(bytes: number, cap: number): ApiError {
  const error = new Error(
    `Chat media is ${bytes} bytes and exceeds the media backup cap of ${cap}.`,
  ) as ApiError;
  error.status = 413;
  return error;
}

/**
 * Media upload wants the canonical conversation id.
 * Group ids stay `g…`. 1:1 ids stored with `-` are sent with `:`.
 */
export function chatMediaConversationId(conversationId: string): string {
  if (conversationId.startsWith("g")) return conversationId;
  return conversationId.replaceAll("-", ":");
}

export function dmMediaSpec(mime: string | undefined): {
  mediaType: string;
  mediaCategory: "dm_image" | "dm_gif";
  filename: string;
} {
  const normalized = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  if (normalized === "image/jpeg" || normalized === "image/jpg" || normalized === "image/pjpeg") {
    return { mediaType: "image/jpeg", mediaCategory: "dm_image", filename: "image.jpg" };
  }
  if (normalized === "image/png") {
    return { mediaType: "image/png", mediaCategory: "dm_image", filename: "image.png" };
  }
  if (normalized === "image/webp") {
    return { mediaType: "image/webp", mediaCategory: "dm_image", filename: "image.webp" };
  }
  if (normalized === "image/gif") {
    return { mediaType: "image/gif", mediaCategory: "dm_gif", filename: "image.gif" };
  }
  throw new Error("Unsupported image type for a DM attachment.");
}

function readMediaId(body: unknown): string {
  if (!body || typeof body !== "object") {
    throw new Error("Media upload returned no media id.");
  }
  const data = (body as { data?: { id?: string | number; media_id?: string | number } }).data;
  const id = data?.id ?? data?.media_id;
  if (id === undefined || id === null || String(id).trim() === "") {
    throw new Error("Media upload returned no media id.");
  }
  return String(id);
}

