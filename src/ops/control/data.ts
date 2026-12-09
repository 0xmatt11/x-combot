import type { Database } from "better-sqlite3";
import { isChatGroupId } from "../../chat/ids.js";
import { isGroupConversation } from "../../x/client.js";
import { displayHandle, maskGroup } from "../redact.js";
import { ensureControlSchema } from "./schema.js";

export type RequestQueueStatus = "pending" | "build" | "later" | "rejected" | "shipped";

export interface QueueItem {
  id: number;
  conversationId: string;
  requesterId: string;
  summary: string;
  username?: string;
  status: RequestQueueStatus;
}

export function listRequestQueue(db: Database, limit = 10): QueueItem[] {
  ensureControlSchema(db);
  try {
    const rows = db
      .prepare(
        `SELECT f.id, f.conversation_id, f.requester_id, f.payload, s.status
         FROM feature_requests f
         LEFT JOIN control_request_state s ON s.request_id = f.id
         WHERE s.status IS NULL OR s.status IN ('pending', 'later', 'build')
         ORDER BY f.id DESC
         LIMIT ?`,
      )
      .all(limit) as {
      id: number;
      conversation_id: string;
      requester_id: string;
      payload: string;
      status: string | null;
    }[];
    return rows.map((row) => {
      const parsed = parsePayload(row.payload);
      return {
        id: row.id,
        conversationId: row.conversation_id,
        requesterId: row.requester_id,
        summary: parsed.summary,
        ...(parsed.username ? { username: parsed.username } : {}),
        status: normalizeStatus(row.status),
      };
    });
  } catch {
    return [];
  }
}

export function requestById(db: Database, id: number): QueueItem | undefined {
  ensureControlSchema(db);
  try {
    const row = db
      .prepare(
        `SELECT f.id, f.conversation_id, f.requester_id, f.payload, s.status
         FROM feature_requests f
         LEFT JOIN control_request_state s ON s.request_id = f.id
         WHERE f.id = ?`,
      )
      .get(id) as
      | {
          id: number;
          conversation_id: string;
          requester_id: string;
          payload: string;
          status: string | null;
        }
      | undefined;
    if (!row) return undefined;
    const parsed = parsePayload(row.payload);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      requesterId: row.requester_id,
      summary: parsed.summary,
      ...(parsed.username ? { username: parsed.username } : {}),
      status: normalizeStatus(row.status),
    };
  } catch {
    return undefined;
  }
}

export function setRequestStatus(db: Database, id: number, status: RequestQueueStatus, nowMs: number): boolean {
  ensureControlSchema(db);
  const existing = db.prepare("SELECT 1 FROM feature_requests WHERE id = ?").get(id);
  if (!existing) return false;
  db.prepare(
    `INSERT INTO control_request_state (request_id, status, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT(request_id) DO UPDATE SET status = excluded.status, updated_at_ms = excluded.updated_at_ms`,
  ).run(id, status, nowMs);
  return true;
}

export interface GroupRow {
  id: string;
  count: number;
  lastMs: number;
}

export function listKnownGroups(db: Database): GroupRow[] {
  try {
    const rows = db
      .prepare(
        `SELECT conversation_id, COUNT(*) AS n, MAX(COALESCE(ts_ms, 0)) AS last_ms
         FROM chat_history_messages
         GROUP BY conversation_id
         ORDER BY last_ms DESC
         LIMIT 12`,
      )
      .all() as { conversation_id: string; n: number; last_ms: number }[];
    return rows
      .filter((row) => isGroupConversation(row.conversation_id))
      .map((row) => ({ id: row.conversation_id, count: row.n, lastMs: row.last_ms }));
  } catch {
    return [];
  }
}

export function messageCountSince(db: Database, sinceMs: number): number {
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM chat_history_messages WHERE ts_ms >= ?")
      .get(sinceMs) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Kinds written for someone entering a group, including `add` from an existing group's member change. */
export const NEWCOMER_KINDS = ["join", "joined", "added", "add", "member_added"] as const;

export function newcomerCountSince(db: Database, sinceMs: number): number {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM chat_history_membership
         WHERE ts_ms >= ? AND kind IN (${kindPlaceholders()})`,
      )
      .get(sinceMs, ...NEWCOMER_KINDS) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

export interface MemberRow {
  id: string;
  label: string;
}

export function recentMembers(db: Database, conversationId: string): MemberRow[] {
  try {
    const rows = db
      .prepare(
        `SELECT sender_id, MAX(sender_label) AS label, MAX(COALESCE(ts_ms, 0)) AS last_ms
         FROM chat_history_messages
         WHERE conversation_id = ? AND sender_id IS NOT NULL AND sender_id != ''
         GROUP BY sender_id
         ORDER BY last_ms DESC
         LIMIT 8`,
      )
      .all(conversationId) as { sender_id: string; label: string | null }[];
    return rows
      .filter((row) => /^[1-9]\d{0,24}$/.test(row.sender_id))
      .map((row) => ({ id: row.sender_id, label: memberLabel(row.label, row.sender_id) }));
  } catch {
    return [];
  }
}

export function recentJoins(db: Database, conversationId: string): string[] {
  try {
    const rows = db
      .prepare(
        `SELECT subject_label, subject_id FROM chat_history_membership
         WHERE conversation_id = ? AND kind IN (${kindPlaceholders()})
         ORDER BY COALESCE(ts_ms, 0) DESC
         LIMIT 10`,
      )
      .all(conversationId, ...NEWCOMER_KINDS) as { subject_label: string | null; subject_id: string | null }[];
    if (rows.length === 0) return [];
    return rows.map((row) => memberLabel(row.subject_label, row.subject_id ?? ""));
  } catch {
    return [];
  }
}

export function groupLabel(id: string): string {
  return maskGroup(id);
}

export function canPostToGroup(id: string, authorized: (id: string) => boolean): boolean {
  if (!isGroupConversation(id)) return false;
  if (isChatGroupId(id)) return authorized(id);
  return true;
}

function kindPlaceholders(): string {
  return NEWCOMER_KINDS.map(() => "?").join(", ");
}

function memberLabel(label: string | null, id: string): string {
  const handle = displayHandle(label ?? undefined);
  if (handle !== "member") return handle;
  const cleaned = (label ?? "").replace(/\d{6,}/g, "…").replace(/\s+/g, " ").trim().slice(0, 24);
  if (cleaned && !/^\d+$/.test(cleaned)) return cleaned;
  const tail = id.slice(-4);
  return tail ? `member ${tail}` : "member";
}

function parsePayload(payload: string): { summary: string; username?: string } {
  try {
    const value = JSON.parse(payload) as { summary?: unknown; requester?: { username?: unknown } };
    const summary = typeof value.summary === "string" && value.summary.trim() ? value.summary.trim().slice(0, 80) : "request";
    const username = typeof value.requester?.username === "string" ? value.requester.username : undefined;
    return { summary, ...(username ? { username } : {}) };
  } catch {
    return { summary: "request" };
  }
}

function normalizeStatus(status: string | null): RequestQueueStatus {
  if (status === "build" || status === "later" || status === "rejected" || status === "shipped" || status === "pending") {
    return status;
  }
  return "pending";
}
