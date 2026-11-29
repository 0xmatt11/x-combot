/**
 * A 404 from X Chat meaning this account is not in the conversation
 * (or the conversation no longer exists). Distinct from decrypt or
 * signature failures, which must still be retried.
 */

/** How long a not-a-participant conversation stays off the poll rotation. */
export const CHAT_INACCESSIBLE_BACKOFF_MS = 6 * 60 * 60 * 1000;

export class ChatConversationInaccessibleError extends Error {
  readonly status = 404;
  readonly conversationId: string;

  constructor(conversationId: string, cause?: unknown) {
    super(
      `Chat conversation ${conversationId} is not accessible (not a participant or not found)`,
    );
    this.name = "ChatConversationInaccessibleError";
    this.conversationId = conversationId;
    if (cause !== undefined) this.cause = cause;
  }
}

export function isConversationInaccessibleError(error: unknown): boolean {
  if (error instanceof ChatConversationInaccessibleError) return true;
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  if (status !== 404) return false;
  const parts: string[] = [];
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") parts.push(message);
  const body = (error as { body?: unknown }).body;
  if (typeof body === "string") parts.push(body);
  else if (body && typeof body === "object") {
    const detail = (body as { detail?: unknown }).detail;
    const title = (body as { title?: unknown }).title;
    if (typeof detail === "string") parts.push(detail);
    if (typeof title === "string") parts.push(title);
  }
  const text = parts.join(" ").toLowerCase();
  return text.includes("not a participant") || text.includes("conversation not found");
}
