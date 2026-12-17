import { createHmac, timingSafeEqual } from "node:crypto";
import type { ModerationEngine } from "../bot/engine.js";
import type { Env } from "../env.js";
import { log } from "../log.js";
import type { ActivityConfig, ActivityTransport, DefaultsConfig } from "../types.js";
import type { ChatService } from "./service.js";
import { canonicalChatGroupId } from "./ids.js";
import { acceptsChatGroup, type ChatListenPolicy } from "./listen.js";
import type { DmEvent } from "../types.js";
import type { RawChatEvent } from "./http.js";
import { normalizeRawChatEvent } from "./raw.js";

export interface ActivitySettings {
  enabled: boolean;
  transport: ActivityTransport;
  subscribe: boolean;
  pollIntervalMs: number;
  webhookPort: number;
  webhookPath: string;
  /** App-only bearer. Required for list and stream. Create chat.received uses the user token. */
  bearerToken?: string;
  /** Public HTTPS URL X will call. Registration is skipped when this is unset. */
  webhookPublicUrl?: string;
}

export function resolveActivitySettings(env: Env, defaults: DefaultsConfig): ActivitySettings {
  const yaml: ActivityConfig = defaults.activity ?? {
    enabled: false,
    transport: "stream",
    subscribe: true,
    poll_interval_ms: 300_000,
    webhook_port: 8080,
    webhook_path: "/webhook",
  };
  const transport = env.activityTransport ?? yaml.transport;
  let webhookPath = env.activityWebhookPath ?? yaml.webhook_path;
  if (!webhookPath.startsWith("/")) webhookPath = `/${webhookPath}`;
  const subscribe = env.activitySubscribe ?? yaml.subscribe;
  return {
    enabled: env.activityEnabled ?? yaml.enabled,
    transport,
    subscribe: env.archiveOnly ? false : subscribe,
    pollIntervalMs: yaml.poll_interval_ms,
    webhookPort: env.activityWebhookPort ?? yaml.webhook_port,
    webhookPath,
    bearerToken: env.activityBearerToken,
    webhookPublicUrl: env.activityWebhookUrl,
  };
}

export interface ParsedActivityChat {
  eventType: "chat.received" | "chat.sent";
  eventId?: string;
  conversationId: string;
  raw: RawChatEvent;
  keyEvents: string[];
  /** Client message id (`message_id`), even when `payload.id` is a different string. */
  clientMessageId?: string;
}

/**
 * Pull a Chat message out of an Activity stream line or webhook POST.
 * Accepts the documented envelope (`data.event_type` + `data.payload`) and
 * the same fields in camelCase. Group ids only; 1:1 chats are ignored.
 */
export function parseActivityChat(body: unknown): ParsedActivityChat | undefined {
  const root = asRecord(body);
  if (!root) return undefined;
  const data = asRecord(root.data) ?? root;
  const eventType = stringOf(data.event_type ?? data.eventType);
  if (eventType !== "chat.received" && eventType !== "chat.sent") return undefined;
  const payload = asRecord(data.payload) ?? data;
  const conversationId = normalizeActivityConversationId(
    stringOf(payload.conversation_id ?? payload.conversationId),
  );
  const encoded = stringOf(payload.encoded_event ?? payload.encodedEvent);
  const clientMessageId = stringOf(payload.message_id ?? payload.messageId);
  const sequenceId = stringOf(payload.sequence_id ?? payload.sequenceId);
  if (!conversationId) return undefined;
  if (eventType === "chat.received" && !encoded) return undefined;
  if (eventType === "chat.sent" && !encoded && !sequenceId && !clientMessageId) return undefined;
  const raw = normalizeRawChatEvent({
    id: stringOf(payload.id ?? clientMessageId),
    sender_id: stringOf(payload.sender_id ?? payload.senderId),
    conversation_id: conversationId,
    created_at: stringOf(payload.created_at ?? payload.createdAt),
    created_at_msec: (payload.created_at_msec ?? payload.createdAtMsec) as string | number | undefined,
    encoded_event: encoded,
    conversation_token: stringOf(payload.conversation_token ?? payload.conversationToken),
    sequence_id: sequenceId,
  });
  return {
    eventType,
    eventId: stringOf(data.event_uuid ?? data.eventUuid ?? raw.id),
    conversationId,
    raw,
    keyEvents: collectKeyEvents(payload),
    ...(clientMessageId ? { clientMessageId } : {}),
  };
}

export function normalizeActivityConversationId(raw: string | undefined): string | undefined {
  return canonicalChatGroupId(raw);
}

const GROUP_SIGNAL_TYPES = new Set([
  "chat.conversation.join",
  "chat.conversation_join",
  "chat.conversation.member_added",
  "chat.conversation.member_removed",
  "chat.conversation.admin_added",
  "chat.conversation.admin_removed",
  "chat.update.group_name",
]);

/**
 * Membership and group-update Activity events that name a `g…` id but do not
 * carry an `encoded_event`. They register the group for polling. `chat.received`
 * stays on `parseActivityChat`. 1:1 ids are ignored.
 */
export function parseActivityGroupSignal(
  body: unknown,
): { eventType: string; conversationId: string } | undefined {
  const root = asRecord(body);
  if (!root) return undefined;
  const data = asRecord(root.data) ?? root;
  const eventType = stringOf(data.event_type ?? data.eventType);
  if (!eventType || !GROUP_SIGNAL_TYPES.has(eventType)) return undefined;
  const payload = asRecord(data.payload) ?? data;
  const conversationId = normalizeActivityConversationId(
    stringOf(
      payload.conversation_id ??
        payload.conversationId ??
        data.conversation_id ??
        data.conversationId,
    ),
  );
  if (!conversationId) return undefined;
  return { eventType, conversationId };
}

export function crcResponseToken(crcToken: string, clientSecret: string): string {
  const digest = createHmac("sha256", clientSecret).update(crcToken).digest("base64");
  return `sha256=${digest}`;
}

export function signWebhookBody(rawBody: Buffer | string, clientSecret: string): string {
  const digest = createHmac("sha256", clientSecret).update(rawBody).digest("base64");
  return `sha256=${digest}`;
}

/** Constant-time check of `sha256=<base64 hmac>` over the raw POST body. */
export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  clientSecret: string,
): boolean {
  if (!header) return false;
  const expected = signWebhookBody(rawBody, clientSecret);
  const actual = Buffer.from(header);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length) return false;
  return timingSafeEqual(actual, wanted);
}

export function chatReceivedSubscriptionBody(
  userId: string,
  withGroupQualifier: boolean,
): Record<string, unknown> {
  const filter: Record<string, unknown> = { user_id: userId };
  if (withGroupQualifier) {
    filter.qualifiers = { conversation_type: "group" };
  }
  return {
    event_type: "chat.received",
    filter,
    tag: "x-combot chat.received",
  };
}

export function hasChatReceivedSubscription(body: unknown, userId: string): boolean {
  return subscriptionRecords(body).some((sub) => isChatReceivedForUser(sub, userId));
}

/** Recreate when `expires_at` is missing a usable window. No expiry means it stays. */
export const ACTIVITY_SUBSCRIPTION_RENEW_WITHIN_MS = 10 * 60_000;

/**
 * True when a `chat.received` row for this user exists and is not expired
 * or inside {@link ACTIVITY_SUBSCRIPTION_RENEW_WITHIN_MS}. A row with no
 * `expires_at` does not expire.
 */
export function chatReceivedSubscriptionUsable(
  body: unknown,
  userId: string,
  now = Date.now(),
): boolean {
  return subscriptionRecords(body).some((sub) => {
    if (!isChatReceivedForUser(sub, userId)) return false;
    const expires = subscriptionExpiresAtMs(sub);
    if (expires === undefined) return true;
    return expires - now > ACTIVITY_SUBSCRIPTION_RENEW_WITHIN_MS;
  });
}

function isChatReceivedForUser(sub: Record<string, unknown>, userId: string): boolean {
  const type = stringOf(sub.event_type ?? sub.eventType);
  const filter = asRecord(sub.filter);
  const id = filter ? stringOf(filter.user_id ?? filter.userId) : undefined;
  return type === "chat.received" && id === userId;
}

function subscriptionExpiresAtMs(sub: Record<string, unknown>): number | undefined {
  const raw = stringOf(sub.expires_at ?? sub.expiresAt);
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

export function subscriptionRecords(body: unknown): Record<string, unknown>[] {
  const root = asRecord(body);
  const data = root?.data;
  if (Array.isArray(data)) {
    return data.map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row));
  }
  const nested = asRecord(data);
  if (nested && Array.isArray(nested.subscriptions)) {
    return nested.subscriptions
      .map(asRecord)
      .filter((row): row is Record<string, unknown> => Boolean(row));
  }
  return [];
}

/**
 * Blank lines (stream heartbeats) are dropped. A trailing partial line stays in `rest`.
 */
export function takeActivityLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split(/\r?\n/);
  const rest = parts.pop() ?? "";
  const lines = parts.map((line) => line.trim()).filter((line) => line.length > 0);
  return { lines, rest };
}

export class ChatActivityIntake {
  constructor(
    private readonly chat: ChatService,
    private readonly engine: ModerationEngine,
    private readonly policy: ChatListenPolicy,
    private readonly onSeen?: (conversationId: string, eventId: string | undefined) => void,
    private readonly onRetry?: (conversationId: string, event: DmEvent) => void,
  ) {}

  async handle(body: unknown): Promise<void> {
    const parsed = parseActivityChat(body);
    if (parsed?.eventType === "chat.received") {
      if (!acceptsChatGroup(this.policy, parsed.conversationId)) {
        log.debug(
          `Ignoring Activity chat.received in ${parsed.conversationId}; it is outside the Chat listen policy.`,
        );
        return;
      }
      // Decrypt throws on a stored not-a-participant skip before it calls X,
      // and onSeen (which clears that skip) only runs after decrypt returns.
      // Recheck membership first so a re-add is handled on this push. A group
      // that is still inaccessible stays on the poll backoff.
      if (!(await this.chat.considerConversationSighting(parsed.conversationId))) {
        log.debug(
          `Activity chat.received left ${parsed.conversationId} skipped; a recent access check still says this account is not a participant.`,
        );
        return;
      }
      const events = await this.chat.ingestActivity({
        conversationId: parsed.conversationId,
        raw: parsed.raw,
        keyEvents: parsed.keyEvents,
      });
      // Seed the watermark only after handling finishes so a thrown handler
      // can be retried. Older history is still not replayed.
      for (const event of events) {
        try {
          await this.engine.processEvent(event, Date.now(), { backgroundLlm: true });
        } catch (error) {
          const held = await this.engine.holdLlmForChatLimit(event, error);
          if (!held) {
            this.onRetry?.(parsed.conversationId, event);
            throw error;
          }
          log.warn(
            `Activity kept a rate-limited LLM ask for retry in ${parsed.conversationId}`,
          );
        }
      }
      this.onSeen?.(
        parsed.conversationId,
        events.length > 0 ? activityWatermarkId(parsed.raw.id, events[0]) : undefined,
      );
      if (events.length > 0) {
        log.debug(
          `Activity chat.received delivered ${events.length} event(s) in ${parsed.conversationId}`,
        );
      }
      return;
    }
    if (parsed?.eventType === "chat.sent") {
      if (!acceptsChatGroup(this.policy, parsed.conversationId)) return;
      const reachable = await this.chat.considerConversationSighting(parsed.conversationId);
      await this.rememberSentSequence(parsed, reachable);
      return;
    }

    const signal = parseActivityGroupSignal(body);
    if (!signal) return;
    if (!acceptsChatGroup(this.policy, signal.conversationId)) return;
    log.info(
      `Activity ${signal.eventType} named ${signal.conversationId}. The catch-up poll will seed a watermark and will not replay history. Moderation waits for !auth unless this group is already authorized.`,
    );
    this.onSeen?.(signal.conversationId, undefined);
  }

  /**
   * `chat.sent` is this account's own echo. It is not moderated.
   * A sequence id on the payload, or on the decrypted event, is stored
   * against the client message id so `!purge` can delete that reply.
   */
  private async rememberSentSequence(parsed: ParsedActivityChat, reachable: boolean): Promise<void> {
    const ids: string[] = [];
    const push = (value: string | undefined) => {
      const trimmed = value?.trim();
      if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
    };
    push(parsed.clientMessageId);
    push(parsed.raw.id);
    let sequenceId = parsed.raw.sequence_id?.trim();
    let senderId = parsed.raw.sender_id;
    let createdAt = parsed.raw.created_at;
    // Decrypt only when the payload omitted the sequence or the client message
    // id. A server event id alone cannot be matched to the uuid we stored at
    // send time; that uuid is inside the ciphertext. Skipping a complete
    // payload avoids a false key-rotation warning when our own echo will not decrypt.
    const needsDecrypt =
      Boolean(parsed.raw.encoded_event) && (!sequenceId || !parsed.clientMessageId);
    if (reachable && needsDecrypt && parsed.raw.encoded_event) {
      try {
        const events = await this.chat.ingestActivity({
          conversationId: parsed.conversationId,
          raw: parsed.raw,
          keyEvents: parsed.keyEvents,
        });
        for (const event of events) {
          push(event.id);
          for (const alias of event.aliasIds ?? []) push(alias);
          if (!sequenceId && event.sequenceId) sequenceId = event.sequenceId;
          senderId = senderId || event.senderId;
          createdAt = createdAt || event.createdAt;
        }
      } catch (error) {
        log.warn(
          `Activity chat.sent could not be decrypted in ${parsed.conversationId}`,
          error,
        );
      }
    }
    if (!sequenceId || ids.length === 0) return;
    this.engine.noteOutboundSequence({
      conversationId: parsed.conversationId,
      sequenceId,
      ids,
      ...(senderId ? { senderId } : {}),
      ...(createdAt ? { createdAt } : {}),
    });
    log.debug(
      `Activity chat.sent recorded sequence ${sequenceId} for ${ids[0]} in ${parsed.conversationId}`,
    );
  }
}

function collectKeyEvents(payload: Record<string, unknown>): string[] {
  const keys: string[] = [];
  const single = stringOf(
    payload.conversation_key_change_event ?? payload.conversationKeyChangeEvent,
  );
  if (single) keys.push(single);
  const many = payload.conversation_key_events ?? payload.conversationKeyEvents;
  if (Array.isArray(many)) {
    for (const item of many) {
      const value = stringOf(item);
      if (value && !keys.includes(value)) keys.push(value);
    }
  }
  return keys;
}

function activityWatermarkId(rawId: string | undefined, event: DmEvent | undefined): string | undefined {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (rawId && !uuid.test(rawId)) return rawId;
  const snowflake = event?.rawSequenceId ?? event?.sequenceId;
  if (snowflake && /^\d+$/.test(snowflake)) return snowflake;
  if (event?.id && /^\d+$/.test(event.id)) return event.id;
  return rawId;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}
