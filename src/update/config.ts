import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

export interface UpdateConfig {
  root: string;
  stateDir: string;
  buildsDir: string;
  branch: string;
  remoteUrl?: string;
  keepBuilds: number;
  minFreeBuild: number;
  minFreeReuse: number;
  healthTimeoutMs: number;
  healthPollMs: number;
  allowNonFastForward: boolean;
  requireStream: "auto" | "on" | "off";
  serviceName: string;
  /** Executable plus fixed arguments. Empty means `systemctl` and the service name. */
  serviceCtl: string[];
  logFile: string;
  botLog: string;
  heartbeatFile: string;
  overlayDir?: string;
  dryRun: boolean;
  announceGapMs: number;
  announceMaxGroups: number;
}

const MB = 1024 * 1024;

/**
 * Fill unset variables from the checkout env file.
 * Values already in the environment win, including ones set by the service unit.
 */
export function applyEnvFile(file: string, env: NodeJS.ProcessEnv): void {
  if (!fs.existsSync(file)) return;
  const parsed = dotenv.parse(fs.readFileSync(file));
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined) env[key] = value;
  }
}

export function resolveUpdatePaths(root: string, stateDir?: string): { root: string; stateDir: string } {
  const resolvedRoot = path.resolve(root);
  const fromArg = stateDir?.trim();
  const fromEnv = process.env.XCOMBOT_UPDATE_STATE_DIR?.trim();
  const dir = fromArg
    ? path.resolve(fromArg)
    : fromEnv
      ? path.resolve(fromEnv)
      : path.join(resolvedRoot, ".xcombot-updater");
  if (dir === path.join(resolvedRoot, "data") || dir.startsWith(`${path.join(resolvedRoot, "data")}${path.sep}`)) {
    throw new Error("Updater state must not live inside data/.");
  }
  return { root: resolvedRoot, stateDir: dir };
}

export function loadUpdateConfig(env: NodeJS.ProcessEnv = process.env, root = process.cwd()): UpdateConfig {
  const paths = resolveUpdatePaths(root, env.XCOMBOT_UPDATE_STATE_DIR);
  const builds = env.XCOMBOT_UPDATE_BUILDS_DIR?.trim()
    ? path.resolve(env.XCOMBOT_UPDATE_BUILDS_DIR)
    : path.join(paths.stateDir, "builds");
  return {
    root: paths.root,
    stateDir: paths.stateDir,
    buildsDir: builds,
    branch: env.XCOMBOT_UPDATE_BRANCH?.trim() || "main",
    remoteUrl: env.XCOMBOT_UPDATE_REMOTE_URL?.trim() || undefined,
    keepBuilds: positiveInt(env.XCOMBOT_UPDATE_KEEP, 5),
    minFreeBuild: positiveInt(env.XCOMBOT_UPDATE_MIN_FREE_MB, 1536) * MB,
    minFreeReuse: positiveInt(env.XCOMBOT_UPDATE_MIN_FREE_REUSE_MB, 768) * MB,
    healthTimeoutMs: positiveInt(env.XCOMBOT_UPDATE_HEALTH_TIMEOUT_SEC, 120) * 1000,
    healthPollMs: positiveInt(env.XCOMBOT_UPDATE_HEALTH_POLL_SEC, 3) * 1000,
    allowNonFastForward: bool(env.XCOMBOT_UPDATE_ALLOW_NON_FF),
    requireStream: streamMode(env.XCOMBOT_UPDATE_REQUIRE_STREAM),
    serviceName: env.XCOMBOT_UPDATE_SERVICE?.trim() || "x-combot.service",
    serviceCtl: splitCtl(env.XCOMBOT_UPDATE_SYSTEMCTL),
    logFile: abs(paths.root, env.XCOMBOT_UPDATE_LOG?.trim() || "logs/updater.log"),
    botLog: abs(paths.root, env.XCOMBOT_UPDATE_BOT_LOG?.trim() || "logs/bot.log"),
    heartbeatFile: env.XCOMBOT_UPDATE_HEARTBEAT?.trim() || "/tmp/x-combot.heartbeat",
    overlayDir: env.XCOMBOT_UPDATE_OVERLAY?.trim() ? path.resolve(env.XCOMBOT_UPDATE_OVERLAY) : undefined,
    dryRun: bool(env.XCOMBOT_UPDATE_DRY_RUN),
    announceGapMs: positiveInt(env.XCOMBOT_ANNOUNCE_GAP_MS, 2000),
    announceMaxGroups: positiveInt(env.XCOMBOT_ANNOUNCE_MAX_GROUPS, 30),
  };
}

function abs(root: string, value: string): string {
  return path.isAbsolute(value) ? value : path.join(root, value);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

function bool(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function streamMode(raw: string | undefined): "auto" | "on" | "off" {
  const value = raw?.trim().toLowerCase();
  if (value === "on" || value === "true" || value === "1") return "on";
  if (value === "off" || value === "false" || value === "0") return "off";
  return "auto";
}

function splitCtl(raw: string | undefined): string[] {
  const text = raw?.trim();
  if (!text) return [];
  return text.split(/\s+/).filter(Boolean);
}
