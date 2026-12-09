import type { Database } from "better-sqlite3";
import type { Store, StoreSeasonHook } from "../store.js";
import { displayHandle, maskGroup } from "./redact.js";
import { monthKey } from "./time.js";

export interface SeasonConfig {
  timezone: string;
  reset: "soft" | "hard";
}

interface ScoreRow {
  conversation_id: string;
  user_id: string;
  username: string | null;
  xp: number;
  grow_best: number;
}

export class Seasons {
  constructor(
    private readonly db: Database,
    private readonly config: SeasonConfig,
  ) {
    this.ensure();
  }

  ensure(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ops_season_scores (
        season TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT,
        xp INTEGER NOT NULL DEFAULT 0,
        grow_best INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (season, conversation_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS ops_season_archive (
        season TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT,
        xp INTEGER NOT NULL,
        grow_best INTEGER NOT NULL,
        rank INTEGER NOT NULL,
        archived_at_ms INTEGER NOT NULL,
        PRIMARY KEY (season, conversation_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS ops_season_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  currentKey(nowMs: number): string {
    return monthKey(nowMs, this.config.timezone);
  }

  /** Archive the previous month when the zone's month changes. First run only records the month. */
  roll(nowMs: number): { rolled: boolean; archived: number } {
    const next = this.currentKey(nowMs);
    const prev = this.state();
    if (!prev) {
      this.setState(next);
      return { rolled: false, archived: 0 };
    }
    if (prev === next) return { rolled: false, archived: 0 };
    const archived = this.archiveSeason(prev, nowMs);
    if (this.config.reset === "hard") this.hardReset();
    this.setState(next);
    return { rolled: true, archived };
  }

  noteXp(
    conversationId: string,
    userId: string,
    username: string | undefined,
    delta: number,
    nowMs: number,
  ): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    const season = this.currentKey(nowMs);
    const handle = cleanHandle(username);
    this.db
      .prepare(
        `INSERT INTO ops_season_scores (season, conversation_id, user_id, username, xp, grow_best)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(season, conversation_id, user_id) DO UPDATE SET
           xp = MAX(0, ops_season_scores.xp + excluded.xp),
           username = COALESCE(excluded.username, ops_season_scores.username)`,
      )
      .run(season, conversationId, userId, handle, Math.trunc(delta));
  }

  noteGrow(
    conversationId: string,
    userId: string,
    label: string | undefined,
    length: number,
    nowMs: number,
  ): void {
    if (!Number.isFinite(length)) return;
    const season = this.currentKey(nowMs);
    const handle = cleanHandle(label);
    this.db
      .prepare(
        `INSERT INTO ops_season_scores (season, conversation_id, user_id, username, xp, grow_best)
         VALUES (?, ?, ?, ?, 0, ?)
         ON CONFLICT(season, conversation_id, user_id) DO UPDATE SET
           grow_best = MAX(ops_season_scores.grow_best, excluded.grow_best),
           username = COALESCE(excluded.username, ops_season_scores.username)`,
      )
      .run(season, conversationId, userId, handle, Math.trunc(length));
  }

  leaders(conversationId: string, nowMs: number, limit: number): ScoreRow[] {
    return this.db
      .prepare(
        `SELECT conversation_id, user_id, username, xp, grow_best
         FROM ops_season_scores
         WHERE season = ? AND conversation_id = ? AND (xp > 0 OR grow_best != 0)
         ORDER BY xp DESC, grow_best DESC, user_id ASC
         LIMIT ?`,
      )
      .all(this.currentKey(nowMs), conversationId, limit) as ScoreRow[];
  }

  leadersAll(nowMs: number, limit: number): ScoreRow[] {
    return this.db
      .prepare(
        `SELECT conversation_id, user_id, username, xp, grow_best
         FROM ops_season_scores
         WHERE season = ? AND (xp > 0 OR grow_best != 0)
         ORDER BY xp DESC, grow_best DESC, user_id ASC
         LIMIT ?`,
      )
      .all(this.currentKey(nowMs), limit) as ScoreRow[];
  }

  hall(conversationId: string | undefined, limit: number): { season: string; username: string | null; xp: number; conversationId: string }[] {
    const rows = (
      conversationId
        ? this.db
            .prepare(
              `SELECT season, conversation_id, username, xp FROM ops_season_archive
               WHERE conversation_id = ? AND rank = 1
               ORDER BY season DESC
               LIMIT ?`,
            )
            .all(conversationId, limit)
        : this.db
            .prepare(
              `SELECT season, conversation_id, username, xp FROM ops_season_archive
               WHERE rank = 1
               ORDER BY season DESC, xp DESC
               LIMIT ?`,
            )
            .all(limit)
    ) as { season: string; conversation_id: string; username: string | null; xp: number }[];
    return rows.map((row) => ({
      season: row.season,
      username: row.username,
      xp: row.xp,
      conversationId: row.conversation_id,
    }));
  }

  formatLeaders(conversationId: string, nowMs: number, limit: number): string {
    const season = this.currentKey(nowMs);
    const rows = this.leaders(conversationId, nowMs, limit);
    if (rows.length === 0) return `Season ${season}\nNo scores yet. !top is the lifetime XP list.`;
    return `Season ${season}\n${rows.map((row, index) => formatScore(index + 1, row, false)).join("\n")}`;
  }

  formatAll(nowMs: number, limit: number): string {
    const season = this.currentKey(nowMs);
    const rows = this.leadersAll(nowMs, limit);
    if (rows.length === 0) return `Season ${season}\nNo scores yet.`;
    return `Season ${season} (all groups)\n${rows.map((row, index) => formatScore(index + 1, row, true)).join("\n")}`;
  }

  /** Archive the current month and clear its board. Hard also zeros lifetime XP and grow length. */
  manualReset(nowMs: number, mode: "soft" | "hard"): { season: string; archived: number } {
    const season = this.currentKey(nowMs);
    const archived = this.archiveSeason(season, nowMs);
    this.db.prepare("DELETE FROM ops_season_scores WHERE season = ?").run(season);
    if (mode === "hard") this.hardReset();
    return { season, archived };
  }

  formatHall(conversationId: string | undefined, limit: number, crossGroup: boolean): string {
    const rows = this.hall(conversationId, limit);
    if (rows.length === 0) return "Hall of fame is empty.";
    return rows
      .map((row) => {
        const where = crossGroup ? ` (${maskGroup(row.conversationId)})` : "";
        return `${row.season}  ${displayHandle(row.username ?? undefined)}${where}  ${row.xp} xp`;
      })
      .join("\n");
  }

  private archiveSeason(season: string, nowMs: number): number {
    const rows = this.db
      .prepare(
        `SELECT conversation_id, user_id, username, xp, grow_best
         FROM ops_season_scores
         WHERE season = ?
         ORDER BY conversation_id, xp DESC, grow_best DESC, user_id ASC`,
      )
      .all(season) as ScoreRow[];
    const insert = this.db.prepare(
      `INSERT INTO ops_season_archive (
         season, conversation_id, user_id, username, xp, grow_best, rank, archived_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(season, conversation_id, user_id) DO NOTHING`,
    );
    let archived = 0;
    let lastConversation = "";
    let rank = 0;
    const write = this.db.transaction(() => {
      for (const row of rows) {
        if (row.conversation_id !== lastConversation) {
          lastConversation = row.conversation_id;
          rank = 0;
        }
        rank += 1;
        if (rank > 10) continue;
        const info = insert.run(
          season,
          row.conversation_id,
          row.user_id,
          row.username,
          row.xp,
          row.grow_best,
          rank,
          nowMs,
        );
        archived += info.changes;
      }
    });
    write();
    return archived;
  }

  private hardReset(): void {
    this.db.prepare(`UPDATE user_xp SET xp = 0`).run();
    this.db.prepare(`UPDATE grow_sizes SET length = 0`).run();
  }

  private state(): string | undefined {
    const row = this.db
      .prepare(`SELECT value FROM ops_season_state WHERE key = 'current'`)
      .get() as { value: string } | undefined;
    return row?.value;
  }

  private setState(value: string): void {
    this.db
      .prepare(
        `INSERT INTO ops_season_state (key, value) VALUES ('current', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(value);
  }
}

function cleanHandle(value: string | undefined): string | null {
  const name = value?.replace(/^@/, "").trim();
  if (!name || /^\d+$/.test(name)) return null;
  return name.slice(0, 32);
}

function formatScore(rank: number, row: ScoreRow, withGroup: boolean): string {
  const where = withGroup ? ` (${maskGroup(row.conversation_id)})` : "";
  return `${rank}. ${displayHandle(row.username ?? undefined)}${where} — ${row.xp} xp, best ${row.grow_best}`;
}

export function attachSeasons(store: Store, config: SeasonConfig): Seasons {
  const seasons = new Seasons(store.db, config);
  seasons.roll(Date.now());
  const hook: StoreSeasonHook = {
    onXp: (conversationId, userId, username, delta, nowMs) => {
      try {
        seasons.noteXp(conversationId, userId, username, delta, nowMs);
      } catch {
        // Season rows are extra. A failure must not block the XP write.
      }
    },
    onGrow: (conversationId, userId, label, length, nowMs) => {
      try {
        seasons.noteGrow(conversationId, userId, label, length, nowMs);
      } catch {
        // Same as XP: the grow row is already saved.
      }
    },
  };
  store.setSeasonHook(hook);
  return seasons;
}
