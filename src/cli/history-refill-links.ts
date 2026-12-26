import type { ChatHistory } from "../bot/chat-history.js";
import type { DmEvent } from "../types.js";

/** One-off refill. Requires ARCHIVE_ONLY=true in the environment that runs it. */
export const REFILL_LINKS_COMMAND = "npm run history:refill-links";

/** Pause between pages so the live poll can use the same X budget. `0` waits only on 429. */
export const DEFAULT_REFILL_LINKS_DELAY_MS = 2_000;

export function refillLinksDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.REFILL_LINKS_DELAY_MS?.trim();
  if (!raw) return DEFAULT_REFILL_LINKS_DELAY_MS;
  if (!/^\d+$/.test(raw)) {
    throw new Error("REFILL_LINKS_DELAY_MS must be a whole number of milliseconds >= 0");
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("REFILL_LINKS_DELAY_MS must be a whole number of milliseconds >= 0");
  }
  return parsed;
}

export interface RefillLinkPage {
  events: DmEvent[];
  nextToken?: string;
}

export interface RefillLinkResult {
  conversations: number;
  scanned: number;
  updated: number;
  rateLimitWaits: number;
}

/**
 * How long a 429 or 402 asks us to wait. Absent when the error is not a rate limit.
 * A missing retry time uses 15 seconds, matching the live poll.
 */
export function refillRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const status = (error as { status?: unknown }).status;
  if (status !== 429 && status !== 402) return undefined;
  const retry = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof retry === "number" && Number.isFinite(retry) && retry >= 0) return retry;
  return 15_000;
}

/**
 * Re-read decrypted history and copy attachment URLs into existing blank rows.
 * A row that is not already stored is left alone. The same message is not inserted again.
 * A 429 waits for retry-after and reads the same page again. The pagination token is
 * saved after each successful page so the next run continues there, not at the newest page.
 */
export async function refillBlankArchiveLinks(input: {
  history: ChatHistory;
  listPage: (conversationId: string, paginationToken?: string) => Promise<RefillLinkPage>;
  conversations?: readonly string[];
  maxPages?: number;
  /** Pause after a successful page. Unset is 0 so tests do not wait. The script passes {@link refillLinksDelayMs}. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<RefillLinkResult> {
  const conversations = input.conversations ?? input.history.listBlankTextConversationIds();
  const maxPages = input.maxPages ?? 500;
  const delayMs = input.delayMs ?? 0;
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let scanned = 0;
  let updated = 0;
  let rateLimitWaits = 0;
  for (const conversationId of conversations) {
    const saved = input.history.linkRefillCursor(conversationId);
    let token = saved && !saved.done ? (saved.cursor ?? undefined) : undefined;
    const seenTokens = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      let result: RefillLinkPage;
      for (;;) {
        try {
          result = await input.listPage(conversationId, token);
          break;
        } catch (error) {
          const wait = refillRetryAfterMs(error);
          if (wait === undefined) throw error;
          rateLimitWaits += 1;
          if (wait > 0) await sleep(wait);
        }
      }
      for (const event of result.events) {
        if (event.eventType !== "MessageCreate") continue;
        scanned += 1;
        if (input.history.fillArchiveAttachmentText(event, { blankOnly: true })) updated += 1;
      }
      const next = result.nextToken?.trim() || null;
      input.history.saveLinkRefillCursor(conversationId, next, !next);
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      token = next;
      if (delayMs > 0) await sleep(delayMs);
    }
  }
  return { conversations: conversations.length, scanned, updated, rateLimitWaits };
}
