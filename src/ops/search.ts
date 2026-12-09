import type { ChatHistory, ChatHistoryMessageRow } from "../bot/chat-history.js";
import { displayHandle } from "./redact.js";
import { formatZonedTime } from "./time.js";

export function formatHits(
  rows: readonly ChatHistoryMessageRow[],
  timeZone: string,
  empty: string,
): string {
  if (rows.length === 0) return empty;
  const lines = rows.map((row) => {
    const who = displayHandle(row.sender_label ?? undefined);
    const when = row.ts_ms ? formatZonedTime(row.ts_ms, timeZone) : "";
    const text = (row.text || "").replace(/\s+/g, " ").trim().slice(0, 80);
    return [who, when, text].filter(Boolean).join(" — ");
  });
  const noun = rows.length === 1 ? "match" : "matches";
  return `${rows.length} ${noun}\n${lines.join("\n")}`;
}

export function searchGroup(
  history: ChatHistory,
  conversationId: string,
  words: string[],
  limit: number,
  timeZone: string,
): string {
  const rows = history.searchText(conversationId, words, limit);
  return formatHits(rows, timeZone, "No matches in this chat.");
}

export function whoSaid(
  history: ChatHistory,
  conversationId: string,
  phrase: string,
  limit: number,
  timeZone: string,
): string {
  const rows = history.searchPhrase(conversationId, phrase, limit);
  return formatHits(rows, timeZone, "Nobody in this chat said that.");
}
