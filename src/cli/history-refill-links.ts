import type { ChatHistory } from "../bot/chat-history.js";
import type { DmEvent } from "../types.js";

/** One-off refill. Requires ARCHIVE_ONLY=true in the environment that runs it. */
export const REFILL_LINKS_COMMAND = "npm run history:refill-links";

export interface RefillLinkPage {
  events: DmEvent[];
  nextToken?: string;
}

export interface RefillLinkResult {
  conversations: number;
  scanned: number;
  updated: number;
}

/**
 * Re-read decrypted history and copy attachment URLs into existing blank rows.
 * A row that is not already stored is left alone. The same message is not inserted again.
 */
export async function refillBlankArchiveLinks(input: {
  history: ChatHistory;
  listPage: (conversationId: string, paginationToken?: string) => Promise<RefillLinkPage>;
  conversations?: readonly string[];
  maxPages?: number;
}): Promise<RefillLinkResult> {
  const conversations = input.conversations ?? input.history.listBlankTextConversationIds();
  const maxPages = input.maxPages ?? 500;
  let scanned = 0;
  let updated = 0;
  for (const conversationId of conversations) {
    let token: string | undefined;
    const seenTokens = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      const result = await input.listPage(conversationId, token);
      for (const event of result.events) {
        if (event.eventType !== "MessageCreate") continue;
        scanned += 1;
        if (input.history.fillArchiveAttachmentText(event, { blankOnly: true })) updated += 1;
      }
      const next = result.nextToken?.trim();
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      token = next;
    }
  }
  return { conversations: conversations.length, scanned, updated };
}
