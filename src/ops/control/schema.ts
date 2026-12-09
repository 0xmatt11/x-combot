import type { Database } from "better-sqlite3";

/** Tables owned by the control panel. Created at startup. Tokens are not stored here. */
export function ensureControlSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS control_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS control_request_state (
      request_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS control_refusals (
      user_id TEXT PRIMARY KEY,
      refused_at_ms INTEGER NOT NULL
    );
  `);
}

export function controlSetting(db: Database, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM control_settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function putControlSetting(db: Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO control_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function deleteControlSetting(db: Database, key: string): void {
  db.prepare("DELETE FROM control_settings WHERE key = ?").run(key);
}
