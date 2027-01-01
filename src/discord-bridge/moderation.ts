import { matchFilters } from "../bot/filters.js";
import { floodDetectionEnabled } from "../bot/flood.js";
import type { EngineActions } from "../bot/engine.js";
import type { FilterRule, ResolvedConversationConfig } from "../types.js";
import type { DmEvent } from "../types.js";

/**
 * Flood events for Discord → X relay are stored under this synthetic user,
 * scoped to the destination conversation. They are not counted as the bot.
 */
export const DISCORD_RELAY_FLOOD_USER_ID = "discord-bridge-relay";

export type DiscordRelayDropReason = "mute" | "filter" | "flood";

export interface DiscordRelayModeration {
  settingsFor(conversationId: string): Pick<
    ResolvedConversationConfig,
    | "filters"
    | "floodMaxMessages"
    | "floodWindowMs"
    | "attemptDeleteOnFilter"
    | "attemptDeleteOnFlood"
    | "attemptDeleteOnMute"
  >;
  recordFloodEvent(
    conversationId: string,
    userId: string,
    eventId: string,
    tsMs: number,
    windowMs: number,
  ): number;
  /**
   * True when a Discord display name or username matches a currently muted
   * X member in this chat. Discord snowflakes are not treated as X user ids.
   */
  mutedMemberMatches(conversationId: string, names: readonly string[], nowMs: number): boolean;
}

/** True when Discord → X should drop this text because a group filter matches. */
export function discordTextHitsFilter(text: string | undefined, filters: readonly FilterRule[]): boolean {
  return Boolean(matchFilters(text, [...filters]));
}

/**
 * True when X → Discord should skip this event because moderation deleted it
 * and RelayDeletedXMessages is off.
 */
export function shouldSkipDeletedXRelay(
  event: Pick<DmEvent, "id" | "sequenceId" | "rawSequenceId" | "aliasIds">,
  actions: Pick<EngineActions, "deletes"> | undefined,
  relayDeletedXMessages: boolean,
): boolean {
  if (relayDeletedXMessages) return false;
  if (!actions || actions.deletes.length === 0) return false;
  const ids = new Set(
    [event.id, event.sequenceId, event.rawSequenceId, ...(event.aliasIds ?? [])].filter(
      (id): id is string => Boolean(id),
    ),
  );
  return actions.deletes.some((id) => ids.has(id));
}

export function xEventDeletedByModeration(
  event: Pick<DmEvent, "id">,
  actions: Pick<EngineActions, "deletes"> | undefined,
): boolean {
  if (!actions) return false;
  return actions.deletes.includes(event.id);
}

export function normalizeRelayName(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/^@+/, "").toLowerCase();
  return trimmed ? trimmed : undefined;
}

export function discordAuthorNames(input: {
  displayName?: string;
  username?: string;
  nick?: string | null;
  globalName?: string | null;
}): string[] {
  const names: string[] = [];
  for (const value of [input.displayName, input.username, input.nick ?? undefined, input.globalName ?? undefined]) {
    const normalized = normalizeRelayName(value);
    if (normalized && !names.includes(normalized)) names.push(normalized);
  }
  return names;
}

export function mutedXMemberMatchesNames(
  mutedUserIds: readonly string[],
  names: readonly string[],
  lookupSenderLabel: (userId: string) => string | undefined,
): boolean {
  const wanted = new Set(names.map((name) => normalizeRelayName(name)).filter((name): name is string => Boolean(name)));
  if (wanted.size === 0) return false;
  for (const userId of mutedUserIds) {
    const idName = normalizeRelayName(userId);
    if (idName && wanted.has(idName)) return true;
    const label = normalizeRelayName(lookupSenderLabel(userId));
    if (label && wanted.has(label)) return true;
  }
  return false;
}

export function textsHitFilter(texts: readonly (string | undefined)[], filters: FilterRule[]): boolean {
  return texts.some((text) => Boolean(matchFilters(text, filters)));
}

/**
 * Decide whether one Discord → X send should be dropped.
 * Filter hits the X path would delete are dropped with no warning post.
 * Flood volume is recorded against the destination chat. A Discord author
 * is not treated as an X user id; relay is dropped only when the Discord
 * name matches a muted X member.
 */
export function evaluateDiscordRelaySend(input: {
  conversationId: string;
  texts: readonly (string | undefined)[];
  authorNames: readonly string[];
  floodEventId: string;
  nowMs: number;
  moderation: DiscordRelayModeration;
  countFlood: boolean;
}): { drop: boolean; reason?: DiscordRelayDropReason } {
  const settings = input.moderation.settingsFor(input.conversationId);
  if (
    settings.attemptDeleteOnMute &&
    input.moderation.mutedMemberMatches(input.conversationId, input.authorNames, input.nowMs)
  ) {
    return { drop: true, reason: "mute" };
  }
  if (settings.attemptDeleteOnFilter && textsHitFilter(input.texts, settings.filters)) {
    return { drop: true, reason: "filter" };
  }
  if (!input.countFlood) return { drop: false };
  if (!floodDetectionEnabled(settings.floodMaxMessages, settings.floodWindowMs)) {
    return { drop: false };
  }
  const count = input.moderation.recordFloodEvent(
    input.conversationId,
    DISCORD_RELAY_FLOOD_USER_ID,
    input.floodEventId,
    input.nowMs,
    settings.floodWindowMs,
  );
  if (count > settings.floodMaxMessages && settings.attemptDeleteOnFlood) {
    return { drop: true, reason: "flood" };
  }
  return { drop: false };
}
