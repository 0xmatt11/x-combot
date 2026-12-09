import fs from "node:fs";
import path from "node:path";
import { readBuildVersion } from "../bot/status.js";
import type { Store } from "../store.js";
import { OpsActivity } from "./activity.js";
import { OpsAlerts } from "./alerts.js";
import { renderStatusBoard, type StatusBoard } from "./board.js";
import type { OpsConfig } from "./config.js";
import { listenDashboard, type DashboardHttp } from "./dashboard-http.js";
import { runDigestSweep } from "./digest.js";
import { diskUsage } from "./disk.js";
import { displayHandle, redactLine } from "./redact.js";
import { Seasons } from "./seasons.js";
import { writePrivateJson } from "./snapshot.js";
import { selfHealTick, writeRecoveryMarker, type HealState } from "./watchdog.js";

export interface OpsRuntime {
  stop(): void;
}

/**
 * Timers for the status file, optional localhost page, digests, disk alerts,
 * and the self-heal check. Stopping clears the timers. It does not start another process.
 */
export async function startOpsRuntime(input: {
  config: OpsConfig;
  activity: OpsActivity;
  alerts: OpsAlerts;
  store: Store;
  startedAtMs: number;
  diskPath: string;
  recoveryPath: string;
  streamLabel: () => string;
  tokenExpiresAt: () => number | undefined;
  seasons?: Seasons;
  authorized: (conversationId: string) => boolean;
  send: (conversationId: string, text: string) => Promise<void>;
  canary: () => Promise<boolean>;
  reconnect: () => void;
  exit: (code: number) => void;
}): Promise<OpsRuntime> {
  const timers: ReturnType<typeof setInterval>[] = [];
  const heal: HealState = {};
  let http: DashboardHttp | undefined;
  let logOffset = 0;

  const board = (): StatusBoard => buildBoard(input);
  const writeBoard = () => {
    if (!input.config.dashboardEnabled) return;
    const snapshot = board();
    snapshot.logTail = snapshot.logTail.map((line) => redactLine(line));
    writePrivateJson(input.config.statusPath, snapshot);
  };

  const every = (ms: number, fn: () => Promise<void> | void) => {
    const timer = setInterval(() => {
      void Promise.resolve(fn()).catch(() => undefined);
    }, ms);
    timer.unref?.();
    timers.push(timer);
  };

  if (input.config.dashboardEnabled) writeBoard();
  every(input.config.dashboardRefreshMs, writeBoard);
  every(60_000, async () => {
    const usage = diskUsage(input.diskPath);
    if (usage) await input.alerts.disk(usage.usedPercent);
    if (input.seasons) input.seasons.roll(Date.now());
    await runDigestSweep({
      db: input.store.db,
      nowMs: Date.now(),
      timeZone: input.config.timezone,
      enabled: input.config.digestEnabled,
      dailyHour: input.config.digestDailyHour,
      weeklyWeekday: input.config.digestWeeklyWeekday,
      weeklyHour: input.config.digestWeeklyHour,
      authorized: input.authorized,
      send: input.send,
      mirror: input.config.digestTelegram
        ? (text) => input.alerts.digestMirror(text)
        : undefined,
    });
    await selfHealTick(heal, {
      enabled: input.config.watchdogEnabled,
      now: () => Date.now(),
      lastEventAt: () => input.activity.lastEventAt(),
      quietMs: input.config.watchdogQuietMs,
      graceMs: input.config.watchdogGraceMs,
      exitCode: input.config.watchdogExitCode,
      canary: input.canary,
      reconnect: input.reconnect,
      writeRecovery: () => writeRecoveryMarker(input.recoveryPath, Date.now()),
      exit: input.exit,
      onSelfHeal: () => input.alerts.selfHeal(),
    });
  });
  every(15_000, async () => {
    scanLog(input.config.logPath, input.activity, input.alerts, () => logOffset, (next) => {
      logOffset = next;
    });
  });

  if (input.config.dashboardHttp) {
    http = await listenDashboard({
      host: input.config.dashboardHost,
      port: input.config.dashboardPort,
      token: input.config.dashboardToken,
      render: () => renderStatusBoard(board()),
    });
  }

  return {
    stop() {
      for (const timer of timers) clearInterval(timer);
      void http?.close();
    },
  };
}

function buildBoard(input: {
  config: OpsConfig;
  activity: OpsActivity;
  startedAtMs: number;
  diskPath: string;
  streamLabel: () => string;
  tokenExpiresAt: () => number | undefined;
  seasons?: Seasons;
}): StatusBoard {
  const nowMs = Date.now();
  const build = readBuildVersion();
  const hall = input.seasons
    ? input.seasons.hall(undefined, 5).map(
        (row) => `${row.season}  ${displayHandle(row.username ?? undefined)}  ${row.xp} xp`,
      )
    : [];
  return {
    nowMs,
    timezone: input.config.timezone,
    startedAtMs: input.startedAtMs,
    version: build.version,
    sha: build.sha,
    stream: input.streamLabel(),
    lastEventAtMs: input.activity.lastEventAt(),
    tokenExpiresAtMs: input.tokenExpiresAt(),
    groups: input.activity.groups(),
    commands: input.activity.topCommands(),
    recentErrors: input.activity.errorCount(nowMs),
    disk: diskUsage(input.diskPath),
    hall,
    logTail: input.activity.logTail(),
  };
}

export function scanLog(
  logPath: string,
  activity: OpsActivity,
  alerts: OpsAlerts,
  offset: () => number,
  setOffset: (next: number) => void,
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(logPath);
  } catch {
    return;
  }
  let start = offset();
  if (stat.size < start) start = 0;
  if (start === 0 && stat.size > 64_000) start = stat.size - 64_000;
  if (stat.size === start) return;
  const fd = fs.openSync(logPath, "r");
  try {
    const length = stat.size - start;
    const buffer = Buffer.alloc(Math.min(length, 64_000));
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    setOffset(start + read);
    const text = buffer.subarray(0, read).toString("utf8");
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const redacted = lines.map((line) => redactLine(line));
    activity.setLogTail([...activity.logTail(), ...redacted]);
    const now = Date.now();
    for (const line of redacted) {
      if (/\bERROR\b/.test(line)) {
        activity.noteError(now);
        void alerts.error(line);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function statusPathBeside(databasePath: string): string {
  if (databasePath === ":memory:") return path.join("data", "status-board.json");
  return path.join(path.dirname(databasePath), "status-board.json");
}

export function recoveryPathBeside(databasePath: string): string {
  if (databasePath === ":memory:") return path.join("data", "ops-recovery.json");
  return path.join(path.dirname(databasePath), "ops-recovery.json");
}
