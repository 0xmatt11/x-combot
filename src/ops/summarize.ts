import type { ChatHistory } from "../bot/chat-history.js";
import type { LlmClient } from "../llm/client.js";

export function catchupWindow(input: {
  previousOwnAt?: number;
  nowMs: number;
  defaultHours: number;
  explicitHours?: number;
}): { sinceMs: number; label: string } {
  if (input.explicitHours !== undefined && input.explicitHours > 0) {
    const hours = Math.min(168, input.explicitHours);
    return { sinceMs: input.nowMs - hours * 3_600_000, label: `the last ${hours}h` };
  }
  if (input.previousOwnAt !== undefined) {
    return { sinceMs: input.previousOwnAt, label: "since you last spoke" };
  }
  const hours = Math.min(168, Math.max(1, input.defaultHours));
  return { sinceMs: input.nowMs - hours * 3_600_000, label: `the last ${hours}h` };
}

/** Keep the newest lines that fit the char cap. */
export function capTranscript(
  linesOldestFirst: readonly string[],
  maxChars: number,
  maxMessages: number,
): { text: string; truncated: boolean } {
  const newest = linesOldestFirst.slice(-Math.max(1, maxMessages));
  const kept: string[] = [];
  let used = 0;
  for (let i = newest.length - 1; i >= 0; i -= 1) {
    const line = newest[i]!.replace(/\s+/g, " ").trim().slice(0, 240);
    if (!line) continue;
    const next = used + line.length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && next > maxChars) break;
    const piece = kept.length === 0 && line.length > maxChars ? line.slice(0, maxChars) : line;
    kept.push(piece);
    used += piece.length + 1;
    if (piece.length < line.length) break;
  }
  kept.reverse();
  return {
    text: kept.join("\n"),
    truncated: kept.length < linesOldestFirst.length,
  };
}

export function historyLines(
  history: ChatHistory,
  conversationId: string,
  sinceMs: number,
  excludeMessageId: string | undefined,
  limit: number,
): string[] {
  return history.messagesSince(conversationId, sinceMs, limit, excludeMessageId).map((row) => {
    const who = row.sender_label?.replace(/\s+/g, " ").trim() || "member";
    const text = (row.text || "").replace(/\s+/g, " ").trim();
    return `${who}: ${text}`;
  });
}

export async function summarizeCatchup(input: {
  llm: LlmClient;
  transcript: string;
  label: string;
  truncated: boolean;
}): Promise<string> {
  const note = input.truncated ? " The lines were trimmed to stay small." : "";
  const answer = await input.llm.complete([
    {
      role: "system",
      content:
        "You summarize an X group chat for someone who was away. Use only the lines given. Be concise. Do not invent events. Say this chat.",
    },
    {
      role: "user",
      content: `Window: ${input.label}.${note}\n\n${input.transcript}`,
    },
  ]);
  return answer.trim();
}
