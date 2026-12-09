import type { Database } from "better-sqlite3";
import type { ChatHistory, ChatHistoryMessageRow } from "../bot/chat-history.js";
import { displayHandle } from "./redact.js";

export interface SavedQuote {
  id: number;
  senderLabel: string | null;
  text: string;
}

export function ensureQuotes(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_quotes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      message_id TEXT,
      sender_id TEXT,
      sender_label TEXT,
      text TEXT NOT NULL,
      saved_by TEXT NOT NULL,
      saved_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_quotes_conversation
      ON chat_quotes (conversation_id, id DESC);
  `);
}

export function saveQuote(
  db: Database,
  history: ChatHistory,
  input: {
    conversationId: string;
    keys: readonly string[];
    savedBy: string;
    nowMs: number;
    enabled: boolean;
  },
): string {
  if (!input.enabled) return "Quotes are off in this bot.";
  if (input.keys.length === 0) return "Reply to a message to save it. !quotes lists the board.";
  const row = history.messageByKeys(input.conversationId, input.keys);
  if (!row) return "That message is not in stored history.";
  ensureQuotes(db);
  const existing = db
    .prepare(
      `SELECT id FROM chat_quotes
       WHERE conversation_id = ? AND message_id = ?`,
    )
    .get(input.conversationId, row.message_id) as { id: number } | undefined;
  if (existing) return "Already on the quote board.";
  const text = row.text.replace(/\s+/g, " ").trim().slice(0, 400);
  if (!text) return "That message has no text to save.";
  db.prepare(
    `INSERT INTO chat_quotes (
       conversation_id, message_id, sender_id, sender_label, text, saved_by, saved_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.conversationId,
    row.message_id,
    row.sender_id,
    row.sender_label,
    text,
    input.savedBy,
    input.nowMs,
  );
  return `Saved. ${displayHandle(row.sender_label ?? undefined)}: ${text}`;
}

export function listQuotes(
  db: Database,
  conversationId: string,
  limit: number,
  enabled: boolean,
): string {
  if (!enabled) return "Quotes are off in this bot.";
  ensureQuotes(db);
  const rows = db
    .prepare(
      `SELECT id, sender_label, text FROM chat_quotes
       WHERE conversation_id = ?
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(conversationId, Math.max(1, Math.min(20, limit))) as {
    id: number;
    sender_label: string | null;
    text: string;
  }[];
  if (rows.length === 0) return "No quotes saved in this chat.";
  return rows
    .map((row) => `#${row.id} ${displayHandle(row.sender_label ?? undefined)}: ${row.text}`)
    .join("\n");
}

export function quoteSource(row: ChatHistoryMessageRow | undefined): string | undefined {
  const text = row?.text?.trim();
  return text ? text : undefined;
}
