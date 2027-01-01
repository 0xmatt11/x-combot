import { matchFilters } from "../bot/filters.js";
import type { EngineActions } from "../bot/engine.js";
import type { DmEvent, FilterRule } from "../types.js";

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
