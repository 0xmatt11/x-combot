import type { Database } from "better-sqlite3";
import { isChatGroupId } from "../chat/ids.js";
import { displayHandle } from "./redact.js";
import { dayKey, weekKey, zonedParts } from "./time.js";

export interface DigestFlags {
  daily: boolean;
  weekly: boolean;
}

export type DigestAction =
  | { action: "status" }
  | { action: "off" }
  | { action: "set"; daily?: boolean; weekly?: boolean }
  | { action: "usage" };

export function parseDigestArgs(args: string | undefined): DigestAction {
  const text = args?.trim().toLowerCase() ?? "";
  if (!text) return { action: "status" };
  if (text === "off") return { action: "off" };
  if (text === "on") return { action: "set", daily: true };
  const match = /^(daily|weekly)\s+(on|off)$/.exec(text);
  if (!match) return { action: "usage" };
  const enabled = match[2] === "on";
  return match[1] === "daily" ? { action: "set", daily: enabled } : { action: "set", weekly: enabled };
}

export function digestStatusText(globalOn: boolean, flags: DigestFlags): string {
  const local = `Daily: ${flags.daily ? "on" : "off"}. Weekly: ${flags.weekly ? "on" : "off"}.`;
  if (!globalOn) {
    return `${local} Bot-wide digests are off, so nothing will post until that switch is on.`;
  }
  return local;
}

export function digestUsage(): string {
  return "Usage: !digest, !digest on, !digest off, !digest daily on, !digest weekly off.";
}

const WEEKDAY_NUM: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export function digestPeriodKey(kind: "daily" | "weekly", nowMs: number, timeZone: string): string {
  return kind === "daily" ? `daily:${dayKey(nowMs, timeZone)}` : `weekly:${weekKey(nowMs, timeZone)}`;
}

export function digestDue(input: {
  kind: "daily" | "weekly";
  nowMs: number;
  timeZone: string;
  hour: number;
  weekday: number;
  sentKey?: string;
}): boolean {
  const parts = zonedParts(input.nowMs, input.timeZone);
  const key = digestPeriodKey(input.kind, input.nowMs, input.timeZone);
  if (input.sentKey === key) return false;
  if (parts.hour < input.hour) return false;
  if (input.kind === "weekly" && WEEKDAY_NUM[parts.weekday] !== input.weekday) return false;
  return true;
}

export interface DigestDraft {
  period: "daily" | "weekly";
  sinceLabel: string;
  speakers: { label: string; count: number }[];
  lines: string[];
  xp: { label: string; delta: number }[];
  grows: { label: string; length: number }[];
}

export function buildDigest(draft: DigestDraft): string {
  const title = draft.period === "daily" ? "Daily recap" : "Weekly recap";
  const speakers =
    draft.speakers.length === 0
      ? "No messages."
      : draft.speakers
          .slice(0, 5)
          .map((row) => `${row.label} ${row.count}`)
          .join(", ");
  const lines =
    draft.lines.length === 0
      ? "No notable lines."
      : draft.lines
          .slice(0, 3)
          .map((line) => `• ${line}`)
          .join("\n");
  const xp =
    draft.xp.length === 0
      ? "No XP change."
      : draft.xp
          .slice(0, 5)
          .map((row) => `${row.label} ${row.delta > 0 ? "+" : ""}${row.delta}`)
          .join(", ");
  const grows =
    draft.grows.length === 0
      ? "No grows."
      : draft.grows
          .slice(0, 3)
          .map((row) => `${row.label} ${row.length}`)
          .join(", ");
  return `${title} (${draft.sinceLabel})\nActive: ${speakers}\n${lines}\nXP: ${xp}\nGrow: ${grows}`;
}

interface SettingsRow {
  conversation_id: string;
  json: string;
}

export function listDigestGroups(db: Database): { id: string; flags: DigestFlags }[] {
  const rows = db
    .prepare(`SELECT conversation_id, json FROM conversation_settings`)
    .all() as SettingsRow[];
  const groups: { id: string; flags: DigestFlags }[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.json) as { digest_daily?: unknown; digest_weekly?: unknown };
      const flags = {
        daily: parsed.digest_daily === true,
        weekly: parsed.digest_weekly === true,
      };
      if (flags.daily || flags.weekly) groups.push({ id: row.conversation_id, flags });
    } catch {
      // Skip a bad settings row.
    }
  }
  return groups;
}

export function groupMayDigest(conversationId: string, authorized: (id: string) => boolean): boolean {
  if (!isChatGroupId(conversationId)) return true;
  return authorized(conversationId);
}

interface CountRow {
  sender_label: string | null;
  sender_id: string | null;
  count: number;
}

interface LineRow {
  sender_label: string | null;
  text: string;
}

interface XpRow {
  user_id: string;
  xp: number;
  username: string | null;
}

interface MarkRow {
  user_id: string;
  xp: number;
}

interface GrowRow {
  label: string;
  length: number;
}

export function ensureDigestSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_digest_sent (
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      period_key TEXT NOT NULL,
      sent_at_ms INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, kind, period_key)
    );
    CREATE TABLE IF NOT EXISTS ops_xp_marks (
      conversation_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      xp INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );
  `);
}

export function sentPeriodKey(db: Database, conversationId: string, kind: "daily" | "weekly"): string | undefined {
  ensureDigestSchema(db);
  const row = db
    .prepare(
      `SELECT period_key FROM ops_digest_sent
       WHERE conversation_id = ? AND kind = ?
       ORDER BY sent_at_ms DESC
       LIMIT 1`,
    )
    .get(conversationId, kind) as { period_key: string } | undefined;
  return row?.period_key;
}

export function markDigestSent(
  db: Database,
  conversationId: string,
  kind: "daily" | "weekly",
  periodKey: string,
  nowMs: number,
): void {
  ensureDigestSchema(db);
  db.prepare(
    `INSERT INTO ops_digest_sent (conversation_id, kind, period_key, sent_at_ms)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(conversation_id, kind, period_key) DO UPDATE SET sent_at_ms = excluded.sent_at_ms`,
  ).run(conversationId, kind, periodKey, nowMs);
}

export function composeGroupDigest(
  db: Database,
  input: {
    conversationId: string;
    kind: "daily" | "weekly";
    sinceMs: number;
    sinceLabel: string;
    /** False when another digest in the same pass still needs the previous marks. */
    commitMarks?: boolean;
  },
): string {
  ensureDigestSchema(db);
  const speakers = (
    db
      .prepare(
        `SELECT sender_label, sender_id, COUNT(*) AS count
         FROM chat_history_messages
         WHERE conversation_id = ? AND ts_ms >= ? AND deleted_in_x_at IS NULL
         GROUP BY sender_id
         ORDER BY count DESC
         LIMIT 5`,
      )
      .all(input.conversationId, input.sinceMs) as CountRow[]
  ).map((row) => ({
    label: displayHandle(row.sender_label ?? undefined),
    count: row.count,
  }));
  const lines = (
    db
      .prepare(
        `SELECT sender_label, text FROM chat_history_messages
         WHERE conversation_id = ? AND ts_ms >= ? AND deleted_in_x_at IS NULL
           AND text NOT LIKE '!%' AND text NOT LIKE '/%' AND length(trim(text)) > 0
         ORDER BY length(text) DESC
         LIMIT 3`,
      )
      .all(input.conversationId, input.sinceMs) as LineRow[]
  ).map((row) => {
    const text = row.text.replace(/\s+/g, " ").trim().slice(0, 80);
    return `${displayHandle(row.sender_label ?? undefined)}: ${text}`;
  });
  const xpRows = db
    .prepare(`SELECT user_id, xp, username FROM user_xp WHERE conversation_id = ? AND xp > 0`)
    .all(input.conversationId) as XpRow[];
  const marks = db
    .prepare(`SELECT user_id, xp FROM ops_xp_marks WHERE conversation_id = ?`)
    .all(input.conversationId) as MarkRow[];
  const markOf = new Map(marks.map((row) => [row.user_id, row.xp]));
  const xp = xpRows
    .map((row) => ({
      label: displayHandle(row.username ?? undefined),
      delta: row.xp - (markOf.get(row.user_id) ?? 0),
    }))
    .filter((row) => row.delta !== 0)
    .sort((a, b) => b.delta - a.delta);
  const grows = (
    db
      .prepare(
        `SELECT label, length FROM grow_sizes
         WHERE conversation_id = ? AND grown_at_ms >= ?
         ORDER BY length DESC
         LIMIT 3`,
      )
      .all(input.conversationId, input.sinceMs) as GrowRow[]
  ).map((row) => ({ label: displayHandle(row.label), length: row.length }));
  if (input.commitMarks !== false) commitXpMarks(db, input.conversationId, xpRows);
  return buildDigest({
    period: input.kind,
    sinceLabel: input.sinceLabel,
    speakers,
    lines,
    xp,
    grows,
  });
}

export function snapshotXpMarks(db: Database, conversationId: string): void {
  ensureDigestSchema(db);
  db.prepare(
    `INSERT INTO ops_xp_marks (conversation_id, user_id, xp)
     SELECT conversation_id, user_id, xp FROM user_xp WHERE conversation_id = ?
     ON CONFLICT(conversation_id, user_id) DO UPDATE SET xp = excluded.xp`,
  ).run(conversationId);
}

const WINDOW_MS = { daily: 24 * 3_600_000, weekly: 7 * 24 * 3_600_000 } as const;

export async function runDigestSweep(input: {
  db: Database;
  nowMs: number;
  timeZone: string;
  enabled: boolean;
  dailyHour: number;
  weeklyWeekday: number;
  weeklyHour: number;
  authorized: (conversationId: string) => boolean;
  send: (conversationId: string, text: string) => Promise<void>;
  mirror?: (text: string) => Promise<void>;
}): Promise<number> {
  if (!input.enabled) return 0;
  let sent = 0;
  for (const group of listDigestGroups(input.db)) {
    if (!groupMayDigest(group.id, input.authorized)) continue;
    let posted = false;
    for (const kind of ["daily", "weekly"] as const) {
      if (kind === "daily" ? !group.flags.daily : !group.flags.weekly) continue;
      const due = digestDue({
        kind,
        nowMs: input.nowMs,
        timeZone: input.timeZone,
        hour: kind === "daily" ? input.dailyHour : input.weeklyHour,
        weekday: input.weeklyWeekday,
        sentKey: sentPeriodKey(input.db, group.id, kind),
      });
      if (!due) continue;
      const text = composeGroupDigest(input.db, {
        conversationId: group.id,
        kind,
        sinceMs: input.nowMs - WINDOW_MS[kind],
        sinceLabel: kind === "daily" ? "last day" : "last week",
        commitMarks: false,
      });
      await input.send(group.id, text);
      if (input.mirror) await input.mirror(text);
      markDigestSent(input.db, group.id, kind, digestPeriodKey(kind, input.nowMs, input.timeZone), input.nowMs);
      posted = true;
      sent += 1;
    }
    if (posted) snapshotXpMarks(input.db, group.id);
  }
  return sent;
}

export function commitXpMarks(db: Database, conversationId: string, rows: { user_id: string; xp: number }[]): void {
  ensureDigestSchema(db);
  const replace = db.prepare(
    `INSERT INTO ops_xp_marks (conversation_id, user_id, xp) VALUES (?, ?, ?)
     ON CONFLICT(conversation_id, user_id) DO UPDATE SET xp = excluded.xp`,
  );
  const writeMarks = db.transaction(() => {
    for (const row of rows) replace.run(conversationId, row.user_id, row.xp);
  });
  writeMarks();
}
