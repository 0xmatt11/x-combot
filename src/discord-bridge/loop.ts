import { eventReplayKeys } from "../bot/engine.js";
import type { DmEvent } from "../types.js";
import {
  directionAllowsToDiscord,
  directionAllowsToX,
  type DiscordBridgeLink,
} from "./config.js";

export interface DiscordInboundMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorBot: boolean;
  webhookId?: string | null;
  createdAtMs: number;
  content?: string;
  hasAttachments: boolean;
}

export interface LoopPreventionState {
  startedAtMs: number;
  botUserId: string;
  discordBotUserId?: string;
  ignoreBots: boolean;
  relayOwnXPosts: boolean;
  /** X event ids / sequence keys the bridge itself posted. */
  sentXKeys: ReadonlySet<string>;
  /** X keys already forwarded to Discord in this process. */
  forwardedXKeys: ReadonlySet<string>;
  /** Discord message ids already relayed to X in this process. */
  forwardedDiscordIds: ReadonlySet<string>;
}

export function xEventKeys(event: Pick<DmEvent, "id" | "conversationId" | "sequenceId" | "aliasIds" | "rawSequenceId">): string[] {
  const keys = eventReplayKeys(event);
  if (event.rawSequenceId && event.conversationId) {
    const raw = `seq:${event.conversationId}:${event.rawSequenceId}`;
    if (!keys.includes(raw)) keys.push(raw);
  }
  return keys;
}

export function sentXKeysFromResult(
  conversationId: string,
  result: { dmEventId?: string; sequenceId?: string },
): string[] {
  const keys: string[] = [];
  const id = result.dmEventId?.trim();
  if (id) keys.push(id);
  const sequenceId = result.sequenceId?.trim();
  if (sequenceId) {
    keys.push(sequenceId);
    keys.push(`seq:${conversationId}:${sequenceId}`);
  }
  return keys;
}

export function isBeforeBridgeStart(createdAtMs: number | undefined, startedAtMs: number, skewMs = 5_000): boolean {
  if (createdAtMs === undefined || !Number.isFinite(createdAtMs)) return false;
  return createdAtMs < startedAtMs - skewMs;
}

export function shouldRelayXToDiscord(
  event: DmEvent,
  link: DiscordBridgeLink | undefined,
  state: LoopPreventionState,
): boolean {
  if (!link || !directionAllowsToDiscord(link.direction)) return false;
  if (event.eventType !== "MessageCreate") return false;
  if (event.conversationId !== link.xConversationId) return false;
  const created = event.createdAt ? Date.parse(event.createdAt) : undefined;
  if (isBeforeBridgeStart(created, state.startedAtMs)) return false;
  const keys = xEventKeys(event);
  if (keys.some((key) => state.forwardedXKeys.has(key))) return false;
  if (keys.some((key) => state.sentXKeys.has(key))) return false;
  if (event.senderId && event.senderId === state.botUserId && !state.relayOwnXPosts) return false;
  const text = event.text?.trim() ?? "";
  if (!text && !event.media && !(event.mediaFiles && event.mediaFiles.length > 0)) return false;
  return true;
}

export function shouldRelayDiscordToX(
  message: DiscordInboundMessage,
  link: DiscordBridgeLink | undefined,
  state: LoopPreventionState,
): boolean {
  if (!link || !directionAllowsToX(link.direction)) return false;
  if (message.channelId !== link.discordChannelId) return false;
  if (isBeforeBridgeStart(message.createdAtMs, state.startedAtMs)) return false;
  if (state.forwardedDiscordIds.has(message.id)) return false;
  if (state.discordBotUserId && message.authorId === state.discordBotUserId) return false;
  if (message.webhookId) return false;
  if (state.ignoreBots && message.authorBot) return false;
  const text = message.content?.trim() ?? "";
  if (!text && !message.hasAttachments) return false;
  return true;
}
