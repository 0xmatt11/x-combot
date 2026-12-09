/**
 * Ops feature switches. Safe defaults: alerts off, digests off, HTTP off.
 * Tokens and chat ids are read only from the environment, never from the YAML file,
 * so a committed config cannot carry them.
 */

export const DEFAULT_TIMEZONE = "America/New_York";
export const SELF_HEAL_EXIT_CODE = 76;
export const DASHBOARD_TOKEN_MIN = 16;

export interface OpsConfig {
  timezone: string;
  /** Write the local status file for the console screen. Not a network service. */
  dashboardEnabled: boolean;
  dashboardRefreshMs: number;
  /** Off unless this is true AND `dashboardToken` is set. Binds loopback only. */
  dashboardHttp: boolean;
  dashboardHost: string;
  dashboardPort: number;
  dashboardToken?: string;
  statusPath: string;
  logPath: string;
  diskUsedPercent: number;
  telegramToken?: string;
  telegramChatId?: string;
  alertDedupeMs: number;
  alertErrorThreshold: number;
  alertErrorWindowMs: number;
  summarizeEnabled: boolean;
  summarizeMaxMessages: number;
  summarizeMaxChars: number;
  catchupHours: number;
  searchEnabled: boolean;
  searchLimit: number;
  quotesEnabled: boolean;
  quoteListLimit: number;
  watchdogEnabled: boolean;
  watchdogQuietMs: number;
  watchdogGraceMs: number;
  watchdogExitCode: number;
  backupCommand: string;
  backupTimeoutMs: number;
  digestEnabled: boolean;
  digestDailyHour: number;
  /** 1 = Monday … 7 = Sunday. */
  digestWeeklyWeekday: number;
  digestWeeklyHour: number;
  digestTelegram: boolean;
  seasonsEnabled: boolean;
  seasonReset: "soft" | "hard";
}

export interface OpsPathHints {
  statusPath?: string;
  logPath?: string;
}

function fileValue(file: Record<string, unknown> | undefined, key: string): unknown {
  return file?.[key];
}

function boolValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}

function intValue(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be true or false`);
}

function envInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return parsed;
}

function envText(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  return raw ? raw : fallback;
}

/** Present only when the env var is non-empty. Never taken from the config file. */
function envSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw ? raw : undefined;
}

export function defaultOpsConfig(hints: OpsPathHints = {}): OpsConfig {
  return {
    timezone: DEFAULT_TIMEZONE,
    dashboardEnabled: true,
    dashboardRefreshMs: 5_000,
    dashboardHttp: false,
    dashboardHost: "127.0.0.1",
    dashboardPort: 8765,
    statusPath: hints.statusPath ?? "data/status-board.json",
    logPath: hints.logPath ?? "logs/bot.log",
    diskUsedPercent: 85,
    alertDedupeMs: 10 * 60_000,
    alertErrorThreshold: 3,
    alertErrorWindowMs: 5 * 60_000,
    summarizeEnabled: true,
    summarizeMaxMessages: 40,
    summarizeMaxChars: 6_000,
    catchupHours: 12,
    searchEnabled: true,
    searchLimit: 5,
    quotesEnabled: true,
    quoteListLimit: 8,
    watchdogEnabled: true,
    watchdogQuietMs: 20 * 60_000,
    watchdogGraceMs: 3 * 60_000,
    watchdogExitCode: SELF_HEAL_EXIT_CODE,
    backupCommand: "/usr/local/sbin/xcombot-backup.sh",
    backupTimeoutMs: 120_000,
    digestEnabled: false,
    digestDailyHour: 8,
    digestWeeklyWeekday: 1,
    digestWeeklyHour: 9,
    digestTelegram: false,
    seasonsEnabled: true,
    seasonReset: "soft",
  };
}

/**
 * YAML supplies non-secret switches. Env overrides those.
 * `TELEGRAM_ALERT_*` and `OPS_DASHBOARD_TOKEN` come only from env.
 */
export function resolveOps(
  file: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = {},
  hints: OpsPathHints = {},
): OpsConfig {
  const base = defaultOpsConfig(hints);
  const timezone = envText(env, "OPS_TIMEZONE", stringOr(fileValue(file, "timezone"), base.timezone));
  const resetRaw = envText(
    env,
    "OPS_SEASON_RESET",
    stringOr(fileValue(file, "season_reset"), base.seasonReset),
  ).toLowerCase();
  if (resetRaw !== "soft" && resetRaw !== "hard") {
    throw new Error("OPS_SEASON_RESET must be soft or hard");
  }
  const host = envText(
    env,
    "OPS_DASHBOARD_HOST",
    stringOr(fileValue(file, "dashboard_host"), base.dashboardHost),
  );
  return {
    timezone,
    dashboardEnabled: envBool(
      env,
      "OPS_DASHBOARD_ENABLED",
      boolValue(fileValue(file, "dashboard_enabled"), base.dashboardEnabled),
    ),
    dashboardRefreshMs: envInt(
      env,
      "OPS_DASHBOARD_REFRESH_MS",
      intValue(fileValue(file, "dashboard_refresh_ms"), base.dashboardRefreshMs, 1_000, 3_600_000),
      1_000,
      3_600_000,
    ),
    dashboardHttp: envBool(
      env,
      "OPS_DASHBOARD_HTTP",
      boolValue(fileValue(file, "dashboard_http"), base.dashboardHttp),
    ),
    dashboardHost: host,
    dashboardPort: envInt(
      env,
      "OPS_DASHBOARD_PORT",
      intValue(fileValue(file, "dashboard_port"), base.dashboardPort, 1, 65_535),
      1,
      65_535,
    ),
    dashboardToken: envSecret(env, "OPS_DASHBOARD_TOKEN"),
    statusPath: envText(env, "OPS_STATUS_PATH", hints.statusPath ?? base.statusPath),
    logPath: envText(env, "OPS_LOG_PATH", env.X_COMBOT_LOG?.trim() || hints.logPath || base.logPath),
    diskUsedPercent: envInt(
      env,
      "OPS_DISK_USED_PERCENT",
      intValue(fileValue(file, "disk_used_percent"), base.diskUsedPercent, 1, 99),
      1,
      99,
    ),
    telegramToken: envSecret(env, "TELEGRAM_ALERT_BOT_TOKEN"),
    telegramChatId: envSecret(env, "TELEGRAM_ALERT_CHAT_ID"),
    alertDedupeMs: envInt(
      env,
      "OPS_ALERT_DEDUPE_MS",
      intValue(fileValue(file, "alert_dedupe_ms"), base.alertDedupeMs, 1_000, 86_400_000),
      1_000,
      86_400_000,
    ),
    alertErrorThreshold: envInt(
      env,
      "OPS_ALERT_ERROR_THRESHOLD",
      intValue(fileValue(file, "alert_error_threshold"), base.alertErrorThreshold, 2, 100),
      2,
      100,
    ),
    alertErrorWindowMs: envInt(
      env,
      "OPS_ALERT_ERROR_WINDOW_MS",
      intValue(fileValue(file, "alert_error_window_ms"), base.alertErrorWindowMs, 1_000, 86_400_000),
      1_000,
      86_400_000,
    ),
    summarizeEnabled: envBool(
      env,
      "OPS_SUMMARIZE_ENABLED",
      boolValue(fileValue(file, "summarize_enabled"), base.summarizeEnabled),
    ),
    summarizeMaxMessages: envInt(
      env,
      "OPS_SUMMARIZE_MAX_MESSAGES",
      intValue(fileValue(file, "summarize_max_messages"), base.summarizeMaxMessages, 1, 200),
      1,
      200,
    ),
    summarizeMaxChars: envInt(
      env,
      "OPS_SUMMARIZE_MAX_CHARS",
      intValue(fileValue(file, "summarize_max_chars"), base.summarizeMaxChars, 200, 20_000),
      200,
      20_000,
    ),
    catchupHours: envInt(
      env,
      "OPS_CATCHUP_HOURS",
      intValue(fileValue(file, "catchup_hours"), base.catchupHours, 1, 168),
      1,
      168,
    ),
    searchEnabled: envBool(
      env,
      "OPS_SEARCH_ENABLED",
      boolValue(fileValue(file, "search_enabled"), base.searchEnabled),
    ),
    searchLimit: envInt(
      env,
      "OPS_SEARCH_LIMIT",
      intValue(fileValue(file, "search_limit"), base.searchLimit, 1, 10),
      1,
      10,
    ),
    quotesEnabled: envBool(
      env,
      "OPS_QUOTES_ENABLED",
      boolValue(fileValue(file, "quotes_enabled"), base.quotesEnabled),
    ),
    quoteListLimit: envInt(
      env,
      "OPS_QUOTE_LIST_LIMIT",
      intValue(fileValue(file, "quote_list_limit"), base.quoteListLimit, 1, 20),
      1,
      20,
    ),
    watchdogEnabled: envBool(
      env,
      "OPS_WATCHDOG_ENABLED",
      boolValue(fileValue(file, "watchdog_enabled"), base.watchdogEnabled),
    ),
    watchdogQuietMs: envInt(
      env,
      "OPS_WATCHDOG_QUIET_MS",
      intValue(fileValue(file, "watchdog_quiet_ms"), base.watchdogQuietMs, 5_000, 86_400_000),
      5_000,
      86_400_000,
    ),
    watchdogGraceMs: envInt(
      env,
      "OPS_WATCHDOG_GRACE_MS",
      intValue(fileValue(file, "watchdog_grace_ms"), base.watchdogGraceMs, 1_000, 3_600_000),
      1_000,
      3_600_000,
    ),
    watchdogExitCode: envInt(
      env,
      "OPS_SELF_HEAL_EXIT_CODE",
      intValue(fileValue(file, "watchdog_exit_code"), base.watchdogExitCode, 1, 125),
      1,
      125,
    ),
    backupCommand: envText(
      env,
      "OPS_BACKUP_COMMAND",
      stringOr(fileValue(file, "backup_command"), base.backupCommand),
    ),
    backupTimeoutMs: envInt(
      env,
      "OPS_BACKUP_TIMEOUT_MS",
      intValue(fileValue(file, "backup_timeout_ms"), base.backupTimeoutMs, 1_000, 600_000),
      1_000,
      600_000,
    ),
    digestEnabled: envBool(
      env,
      "OPS_DIGEST_ENABLED",
      boolValue(fileValue(file, "digest_enabled"), base.digestEnabled),
    ),
    digestDailyHour: envInt(
      env,
      "OPS_DIGEST_DAILY_HOUR",
      intValue(fileValue(file, "digest_daily_hour"), base.digestDailyHour, 0, 23),
      0,
      23,
    ),
    digestWeeklyWeekday: envInt(
      env,
      "OPS_DIGEST_WEEKLY_WEEKDAY",
      intValue(fileValue(file, "digest_weekly_weekday"), base.digestWeeklyWeekday, 1, 7),
      1,
      7,
    ),
    digestWeeklyHour: envInt(
      env,
      "OPS_DIGEST_WEEKLY_HOUR",
      intValue(fileValue(file, "digest_weekly_hour"), base.digestWeeklyHour, 0, 23),
      0,
      23,
    ),
    digestTelegram: envBool(
      env,
      "OPS_DIGEST_TELEGRAM",
      boolValue(fileValue(file, "digest_telegram"), base.digestTelegram),
    ),
    seasonsEnabled: envBool(
      env,
      "OPS_SEASONS_ENABLED",
      boolValue(fileValue(file, "seasons_enabled"), base.seasonsEnabled),
    ),
    seasonReset: resetRaw,
  };
}

function stringOr(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed : fallback;
}

export function alertsConfigured(config: OpsConfig): boolean {
  return Boolean(config.telegramToken && config.telegramChatId);
}
