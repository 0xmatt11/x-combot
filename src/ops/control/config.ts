import path from "node:path";

/**
 * Private Telegram control panel. Off unless TELEGRAM_CONTROL_BOT_TOKEN is set.
 * User ids come only from the environment. A non-numeric id fails startup.
 */

export interface ControlConfig {
  enabled: boolean;
  token?: string;
  allowedUserIds: readonly string[];
  timezone: string;
  morningHour: number;
  morningEnabled: boolean;
  noEventMinutes: number;
  dedupeMs: number;
  githubRepo: string;
  noticePath: string;
  backupDir?: string;
  securityCommand?: string;
  hermesUsername?: string;
  quietStart?: number;
  quietEnd?: number;
  root: string;
  logPath: string;
  imagineTogglePath: string;
  lockPath: string;
  consoleModePath: string;
}

export interface ControlHints {
  root: string;
  timezone: string;
  dedupeMs: number;
  logPath: string;
  imagineTogglePath: string;
  noticePath: string;
  lockPath: string;
  consoleModePath: string;
}

const DEFAULT_REPO = "0xmatt11/x-combot";

export function parseAllowedUserIds(raw: string | undefined, required: boolean): string[] {
  const parts = (raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    if (required) {
      throw new Error("TELEGRAM_CONTROL_ALLOWED_USER_IDS must list at least one numeric id");
    }
    return [];
  }
  for (const part of parts) {
    if (!/^[1-9]\d{0,19}$/.test(part)) {
      throw new Error("TELEGRAM_CONTROL_ALLOWED_USER_IDS must be comma-separated numeric ids");
    }
  }
  return [...new Set(parts)];
}

/** Public Telegram username. A bad value is ignored so a typo cannot point at the wrong bot. */
export function parseHermesUsername(raw: string | undefined): string | undefined {
  const name = raw?.trim().replace(/^@+/, "");
  if (!name) return undefined;
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name)) return undefined;
  return name;
}

export function parseGithubRepo(raw: string | undefined): string {
  const value = raw?.trim() || DEFAULT_REPO;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error("OPS_GITHUB_REPOSITORY must look like owner/name");
  }
  return value;
}

export function resolveControlConfig(env: NodeJS.ProcessEnv, hints: ControlHints): ControlConfig {
  const token = env.TELEGRAM_CONTROL_BOT_TOKEN?.trim() || undefined;
  const allowedUserIds = token ? parseAllowedUserIds(env.TELEGRAM_CONTROL_ALLOWED_USER_IDS, true) : [];
  const enabled = Boolean(token && allowedUserIds.length > 0);
  const quiet = hourPair(env.OPS_QUIET_START_HOUR, env.OPS_QUIET_END_HOUR);
  return {
    enabled,
    ...(token ? { token } : {}),
    allowedUserIds,
    timezone: hints.timezone,
    morningHour: hour(env.OPS_MORNING_REPORT_HOUR, 8),
    morningEnabled: envFlag(env.OPS_MORNING_REPORT_ENABLED, true),
    noEventMinutes: whole(env.OPS_ALERT_NO_EVENT_MINUTES, 20, 1, 1440),
    dedupeMs: hints.dedupeMs,
    githubRepo: parseGithubRepo(env.OPS_GITHUB_REPOSITORY),
    noticePath: env.OPS_NOTICE_PATH?.trim() || hints.noticePath,
    ...(env.OPS_BACKUP_DIR?.trim() ? { backupDir: env.OPS_BACKUP_DIR.trim() } : {}),
    ...(env.OPS_SECURITY_STATUS_COMMAND?.trim()
      ? { securityCommand: env.OPS_SECURITY_STATUS_COMMAND.trim() }
      : {}),
    ...(parseHermesUsername(env.HERMES_TELEGRAM_USERNAME)
      ? { hermesUsername: parseHermesUsername(env.HERMES_TELEGRAM_USERNAME) }
      : {}),
    ...(quiet ? { quietStart: quiet.start, quietEnd: quiet.end } : {}),
    root: hints.root,
    logPath: hints.logPath,
    imagineTogglePath: hints.imagineTogglePath,
    lockPath: hints.lockPath,
    consoleModePath: hints.consoleModePath,
  };
}

export function controlPaths(databasePath: string, root = process.cwd()): {
  noticePath: string;
  lockPath: string;
  consoleModePath: string;
} {
  const dir = databasePath === ":memory:" ? path.join(root, "data") : path.dirname(databasePath);
  return {
    noticePath: path.join(dir, "ops-notice"),
    lockPath: path.join(dir, "telegram-control.lock"),
    consoleModePath: path.join(dir, "console-mode"),
  };
}

function hour(raw: string | undefined, fallback: number): number {
  return whole(raw, fallback, 0, 23);
}

function whole(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim();
  if (!text) return fallback;
  if (!/^\d+$/.test(text)) throw new Error("A control-panel hour or minute count must be a whole number");
  const parsed = Number(text);
  if (parsed < min || parsed > max) {
    throw new Error(`A control-panel number must be from ${min} to ${max}`);
  }
  return parsed;
}

function hourPair(
  startRaw: string | undefined,
  endRaw: string | undefined,
): { start: number; end: number } | undefined {
  const startText = startRaw?.trim();
  const endText = endRaw?.trim();
  if (!startText && !endText) return undefined;
  return { start: hour(startText, 0), end: hour(endText, 0) };
}

function envFlag(raw: string | undefined, fallback: boolean): boolean {
  const text = raw?.trim().toLowerCase();
  if (!text) return fallback;
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  throw new Error("OPS_MORNING_REPORT_ENABLED must be true or false");
}
