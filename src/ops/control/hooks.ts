import type { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { MediaCaption } from "../../types.js";
import type { Store } from "../../store.js";
import { isGroupConversation } from "../../x/client.js";
import { readBuildVersion } from "../../bot/status.js";
import { formatReadyNotification } from "../../bot/notifications.js";
import { readImagineToggle, writeImagineToggle } from "../../bot/imagine-toggle.js";
import { log } from "../../log.js";
import type { OpsActivity } from "../activity.js";
import { backupChatLine, manualBackupCommand, runExternalBackup } from "../backup.js";
import { Seasons } from "../seasons.js";
import type { ControlConfig } from "./config.js";
import {
  canPostToGroup,
  groupLabel,
  listKnownGroups,
  listRequestQueue,
  messageCountSince,
  newcomerCountSince,
  recentJoins,
  recentMembers,
  requestById,
  setRequestStatus,
} from "./data.js";
import {
  buildMorningReport,
  dashboardUnitInstalled,
  describeLatestBackup,
  fetchOpenPulls,
  fetchUndeployed,
  formatControlStatus,
  formatKeysLine,
  imagineStatusLine,
  LOG_SEARCH_BYTES,
  LOG_TAIL_BYTES,
  logSearch,
  logTail,
  readLogWindow,
  parseConsoleMode,
  publicUnreleasedNotes,
  readOpsNotice,
  readProcVitals,
  readSecurityStatus,
  releasePreviewText,
} from "./info.js";
import { formatAudit, type AlertSeverity } from "./policy.js";
import type { QuietHours } from "./quiet.js";
import { requestProcessRestart } from "./restart.js";
import { controlSetting, deleteControlSetting, putControlSetting } from "./schema.js";
import {
  confirmWelcomeCatchup,
  describeWelcomeCatchup,
  parseWelcomeCatchupInput,
  resolveWelcomeCatchup,
  savedWelcomeCatchupMs,
  WELCOME_CATCHUP_SETTING_KEY,
  type WelcomeCatchupEffect,
} from "../../chat/welcome-catchup.js";
import type { StreamSignal } from "./stream-alert.js";
import { textHash, queueRollbackRequest, queueUpdateRequest, readUpdater, setUpdaterAnnounce, setUpdaterPin, UPDATER_MISSING } from "./updater.js";
import type { ControlHooks } from "./types.js";

export interface ControlContext {
  config: ControlConfig;
  env: NodeJS.ProcessEnv;
  store: Store;
  quiet: QuietHours;
  activity: OpsActivity;
  startedAtMs: number;
  streamLabel(): string;
  streamHealth(): StreamSignal;
  tokenExpiresAt(): number | undefined;
  reauthNeeded(): boolean;
  keys():
    | { fetchesOk?: number; fetchesFailed?: number; cachedUsers?: number; backoffMs?: number }
    | undefined;
  authorized(conversationId: string): boolean;
  sendGroup(conversationId: string, text: string, caption?: MediaCaption): Promise<unknown>;
  exit(code: number): void;
  seasonsEnabled: boolean;
  seasonReset: "soft" | "hard";
  backupCommand: string;
  backupTimeoutMs: number;
  diskPath: string;
  profileConfigured: boolean;
  cdpConfigured: boolean;
  onBackupFailed(): void;
  /**
   * Welcome catch-up interval. Absent only in tests that never open that screen.
   * `apply` persists nothing. It updates the running poller when Activity is on.
   */
  welcomeCatchup?: {
    yamlMs: number;
    envMs?: number;
    activityOn: boolean;
    apply(ms: number): WelcomeCatchupEffect;
  };
  fetchImpl?: typeof fetch;
  unitExists?: (file: string) => boolean;
  fileExists?: (file: string) => boolean;
  spawnImpl?: typeof spawn;
  now?: () => number;
  gapMs?: number;
}

export function createControlHooks(ctx: ControlContext): ControlHooks {
  const now = () => ctx.now?.() ?? Date.now();
  let after: (() => void | Promise<void>) | undefined;
  const db = ctx.store.db;

  const seasons = () =>
    ctx.seasonsEnabled
      ? new Seasons(db, { timezone: ctx.config.timezone, reset: ctx.seasonReset })
      : undefined;

  return {
    now,
    audit(action, detail) {
      log.info(formatAudit(action, detail));
    },
    consumeAfter() {
      const fn = after;
      after = undefined;
      return fn;
    },
    status() {
      const build = readBuildVersion();
      return formatControlStatus({
        nowMs: now(),
        startedAtMs: ctx.startedAtMs,
        ...(build.version ? { version: build.version } : {}),
        ...(build.sha ? { sha: build.sha } : {}),
        reauth: ctx.reauthNeeded(),
        stream: ctx.streamLabel(),
        lastEventAtMs: ctx.activity.lastEventAt(),
        keysLine: formatKeysLine(ctx.keys()),
        tokenExpiresAtMs: ctx.tokenExpiresAt(),
      });
    },
    async approvals() {
      const updater = readUpdater(ctx.config.root, ctx.env);
      const [commits, pulls] = await Promise.all([
        updater.installed
          ? fetchUndeployed(ctx.config.githubRepo, updater.sha, ctx.fetchImpl).catch(() => ({
              lines: ["Undeployed commits could not be read."],
              count: 0,
            }))
          : Promise.resolve({ lines: [UPDATER_MISSING], count: 0 }),
        fetchOpenPulls(ctx.config.githubRepo, ctx.fetchImpl).catch(
          () => "Open pull requests could not be read.",
        ),
      ]);
      return {
        text: `Pending updates\n${commits.lines.join("\n")}\n\nOpen pull requests\n${pulls}`,
        canApprove: commits.count > 0,
      };
    },
    requests() {
      return listRequestQueue(db).map((item) => ({
        id: String(item.id),
        label: item.summary.slice(0, 40),
      }));
    },
    requestText(id) {
      const item = requestById(db, numberId(id));
      if (!item) return undefined;
      return {
        text: `${item.summary}\nStatus: ${item.status}\n${groupLabel(item.conversationId)}`,
        status: item.status,
      };
    },
    setRequest(id, status) {
      const ok = setRequestStatus(db, numberId(id), status, now());
      return ok ? `Marked ${status}.` : "That request is gone.";
    },
    async ship(id) {
      const item = requestById(db, numberId(id));
      if (!item) return "That request is gone.";
      if (!canPostToGroup(item.conversationId, ctx.authorized)) return "That group is not authorized.";
      const summary = item.summary.slice(0, 120);
      try {
        if (item.username) {
          const notice = formatReadyNotification(item.username, {
            text: `your request shipped: ${summary}`,
          });
          await ctx.sendGroup(item.conversationId, notice.text, notice.caption);
        } else {
          await ctx.sendGroup(item.conversationId, "A requested feature shipped.");
        }
      } catch {
        return "Could not tag the requester.";
      }
      setRequestStatus(db, item.id, "shipped", now());
      return item.username ? "Marked shipped and tagged in the group." : "Marked shipped.";
    },
    release() {
      return releaseView(ctx).text;
    },
    setAnnounce(on) {
      putControlSetting(db, "announce_on", on ? "1" : "0");
      const updater = readUpdater(ctx.config.root, ctx.env);
      if (!updater.installed) return on ? "Announcements are on. Updater not installed." : "Announcements are off. Updater not installed.";
      return setUpdaterAnnounce(ctx.config.root, ctx.env, on);
    },
    approveRelease() {
      putControlSetting(db, "announce_on", "1");
      const updater = readUpdater(ctx.config.root, ctx.env);
      if (updater.installed) setUpdaterAnnounce(ctx.config.root, ctx.env, true);
      return updater.installed
        ? "Announcements are on. The updater posts this after a healthy update."
        : "Saved. Updater not installed, so this is not posted to groups.";
    },
    skipRelease() {
      putControlSetting(db, "announce_skip", releaseView(ctx).hash);
      return "Skipped.";
    },
    setReleaseText(text) {
      const clean = text.trim();
      if (!clean) return "Send the replacement text.";
      putControlSetting(db, "announce_text", clean.slice(0, 1000));
      deleteControlSetting(db, "announce_skip");
      return "Saved the replacement text.";
    },
    groups() {
      return groupRows(ctx).map((row) => ({
        id: row.id,
        label: groupLabel(row.id),
        count: row.count,
      }));
    },
    groupText(id) {
      const group = safeGroup(id);
      if (!group) return undefined;
      const row = groupRows(ctx).find((item) => item.id === group);
      const settings = ctx.store.getSettings(group);
      const digest = settings?.digest_daily || settings?.digest_weekly ? "on" : "off";
      return `${groupLabel(group)}\nMessages: ${row?.count ?? 0}\nDigest: ${digest}`;
    },
    members(id) {
      const group = safeGroup(id);
      if (!group) return [];
      return recentMembers(db, group);
    },
    newcomers(id) {
      const group = safeGroup(id);
      if (!group) return "That group is not available.";
      const lines = recentJoins(db, group);
      return lines.length > 0 ? lines.join("\n") : "No recent joins.";
    },
    leaderboard(id) {
      const group = safeGroup(id);
      const board = seasons();
      if (!group || !board) return "Season boards are off.";
      return board.formatLeaders(group, now(), 10);
    },
    seasonText(id) {
      const group = safeGroup(id);
      const board = seasons();
      if (!group || !board) return "Season boards are off.";
      return board.formatLeaders(group, now(), 10);
    },
    toggleDigest(id) {
      const group = safeGroup(id);
      if (!group) return "That group is not available.";
      const settings = ctx.store.getSettings(group);
      const on = !(settings?.digest_daily || settings?.digest_weekly);
      ctx.store.patchSettings(group, { digest_daily: on, digest_weekly: on });
      return on ? "Digest is on for this group." : "Digest is off for this group.";
    },
    mute(group, user) {
      const ids = memberIds(group, user);
      if (!ids) return "That member is not available.";
      ctx.store.mute(ids.group, ids.user, now() + 60 * 60_000, "control-mute");
      return "Muted for 1 hour.";
    },
    kick(group, user) {
      const ids = memberIds(group, user);
      if (!ids) return "That member is not available.";
      ctx.store.mute(ids.group, ids.user, now() + 30 * 24 * 60 * 60_000, "control-kick");
      return "Soft-muted for 30 days. X cannot remove members.";
    },
    ban(group, user) {
      const ids = memberIds(group, user);
      if (!ids) return "That member is not available.";
      ctx.store.mute(ids.group, ids.user, Date.UTC(2099, 0, 1), "control-ban");
      return "Soft-muted until you unmute them. X cannot remove members.";
    },
    resetSeason(mode) {
      const board = seasons();
      if (!board) return "Season boards are off.";
      const result = board.manualReset(now(), mode);
      return mode === "hard"
        ? `Hard reset for ${result.season}. Lifetime XP was cleared.`
        : `Season ${result.season} was reset. Lifetime XP stays.`;
    },
    async broadcast(target, text) {
      const body = text.trim().slice(0, 500);
      if (!body) return "Nothing to send.";
      const ids = target === "all" ? allGroups(ctx) : [target];
      let sent = 0;
      for (const id of ids) {
        if (!canPostToGroup(id, ctx.authorized)) continue;
        try {
          await ctx.sendGroup(id, body);
        } catch {
          return `Sent to ${sent} group(s), then stopped.`;
        }
        sent += 1;
        if ((ctx.gapMs ?? 200) > 0 && sent < ids.length) {
          await new Promise((resolve) => setTimeout(resolve, ctx.gapMs ?? 200));
        }
      }
      return `Sent to ${sent} group(s).`;
    },
    security() {
      return readSecurityStatus({
        ...(ctx.config.securityCommand ? { command: ctx.config.securityCommand } : {}),
        diskPath: ctx.diskPath,
      });
    },
    backups() {
      return `${describeLatestBackup(ctx.config.backupDir)}\n\n${readProcVitals(ctx.diskPath)}`;
    },
    async runBackup() {
      const result = await runExternalBackup({
        command: manualBackupCommand(ctx.backupCommand, ctx.fileExists ?? fs.existsSync),
        timeoutMs: ctx.backupTimeoutMs,
        ...(ctx.spawnImpl ? { spawnImpl: ctx.spawnImpl } : {}),
      });
      if (!result.ok && !result.permission) ctx.onBackupFailed();
      return backupChatLine(result);
    },
    logs() {
      return logTail(readLogWindow(ctx.config.logPath, LOG_TAIL_BYTES), 50);
    },
    searchLogs(keyword) {
      return logSearch(readLogWindow(ctx.config.logPath, LOG_SEARCH_BYTES), keyword, 20);
    },
    imagine() {
      const state = readImagineToggle(ctx.config.imagineTogglePath, now());
      return imagineStatusLine({
        image: state.image,
        video: state.video,
        profileConfigured: ctx.profileConfigured,
        cdpConfigured: ctx.cdpConfigured,
      });
    },
    toggleImagine(which) {
      const state = readImagineToggle(ctx.config.imagineTogglePath, now());
      writeImagineToggle(ctx.config.imagineTogglePath, {
        image: which === "image" ? !state.image : state.image,
        video: which === "video" ? !state.video : state.video,
        updatedAt: new Date(now()).toISOString(),
      });
      const next = readImagineToggle(ctx.config.imagineTogglePath, now());
      return imagineStatusLine({
        image: next.image,
        video: next.video,
        profileConfigured: ctx.profileConfigured,
        cdpConfigured: ctx.cdpConfigured,
      });
    },
    quiet() {
      return ctx.quiet.describe(now());
    },
    setQuiet(start, end) {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) {
        return "Send two hours from 0 to 23.";
      }
      ctx.quiet.setHours(start, end);
      return ctx.quiet.describe(now());
    },
    clearQuiet() {
      ctx.quiet.clearHours();
      return ctx.quiet.describe(now());
    },
    muteAlerts(which) {
      if (which !== "1h" && which !== "4h" && which !== "tomorrow") return "Pick 1 hour, 4 hours, or until tomorrow.";
      const until = ctx.quiet.mute(which, now());
      return `Alerts muted until ${new Date(until).toISOString()}.`;
    },
    clearAlertMute() {
      ctx.quiet.clearMute();
      return ctx.quiet.describe(now());
    },
    welcome() {
      return welcomeText(ctx, db);
    },
    setWelcome(input) {
      const catchup = ctx.welcomeCatchup;
      if (!catchup) return "Welcome check is not available in this process.";
      const trimmed = input.trim();
      if (trimmed.toLowerCase() === "default") {
        deleteControlSetting(db, WELCOME_CATCHUP_SETTING_KEY);
        const next = resolveWelcomeCatchup({ envMs: catchup.envMs, yamlMs: catchup.yamlMs });
        return confirmWelcomeCatchup(
          "clear",
          next.appliedMs,
          catchup.apply(next.appliedMs),
          catchup.yamlMs,
          catchup.envMs,
        );
      }
      const parsed = parseWelcomeCatchupInput(trimmed);
      if (!parsed.ok) return parsed.message;
      putControlSetting(db, WELCOME_CATCHUP_SETTING_KEY, String(parsed.ms));
      return confirmWelcomeCatchup(
        "set",
        parsed.ms,
        catchup.apply(parsed.ms),
        catchup.yamlMs,
        catchup.envMs,
      );
    },
    updates() {
      const updater = readUpdater(ctx.config.root, ctx.env);
      if (!updater.installed) return "Updater not installed\nRestart is still available.";
      return [
        updater.version ? `Version ${updater.version}` : "Version n/a",
        updater.sha ? `Commit ${updater.sha.slice(0, 7)}` : "",
        updater.paused ? "Automatic updates are paused." : "Automatic updates are on.",
        updater.announceOn ? "Announcements are on." : "Announcements are off.",
      ]
        .filter(Boolean)
        .join("\n");
    },
    pauseUpdates() {
      return setUpdaterPin(ctx.config.root, ctx.env, true, new Date(now()));
    },
    resumeUpdates() {
      return setUpdaterPin(ctx.config.root, ctx.env, false, new Date(now()));
    },
    rollbackChoices() {
      const updater = readUpdater(ctx.config.root, ctx.env);
      if (!updater.installed) return [];
      return updater.versions.length > 0 ? updater.versions : [{ label: "Previous", ref: "" }];
    },
    queueUpdate() {
      return queueUpdateRequest(ctx.config.root, ctx.env, new Date(now())).message;
    },
    queueRollback(ref) {
      return queueRollbackRequest(ctx.config.root, ctx.env, ref, new Date(now())).message;
    },
    restart() {
      after = () => {
        void requestProcessRestart({ root: ctx.config.root, exit: ctx.exit, env: ctx.env });
      };
      return "Restarting. The supervisor starts the bot again. The host is not rebooted.";
    },
    tty() {
      const installed = dashboardUnitInstalled(ctx.unitExists);
      const mode = currentMode(ctx);
      if (!installed) return { text: `Console unit is not installed. Mode: ${mode}.`, canToggle: false };
      return { text: `Console mode: ${mode}.`, canToggle: true };
    },
    setTty(mode) {
      const parsed = parseConsoleMode(mode);
      if (!parsed) return "Mode must be dashboard or log.";
      if (!dashboardUnitInstalled(ctx.unitExists)) return "Console unit is not installed.";
      fs.mkdirSync(path.dirname(ctx.config.consoleModePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(ctx.config.consoleModePath, `${parsed}\n`, { mode: 0o600 });
      return `Console mode is ${parsed}. The monitor switches within a few seconds. If it stays on the old view, restart the console unit once.`;
    },
  };
}

export function morningText(ctx: ControlContext, nowMs: number): string {
  const since = nowMs - 24 * 60 * 60_000;
  const build = readBuildVersion();
  const requests = listRequestQueue(ctx.store.db)
    .slice(0, 3)
    .map((item) => item.summary.slice(0, 80));
  return buildMorningReport({
    uptimeMs: nowMs - ctx.startedAtMs,
    messages: countMessages(ctx, since),
    errors: ctx.activity.errorCount(nowMs),
    newcomers: newcomerCountSince(ctx.store.db, since),
    requests,
    ...(build.version ? { version: build.version } : {}),
    ...(build.sha ? { sha: build.sha } : {}),
  });
}

export function updateHistoryAlerts(root: string, env: NodeJS.ProcessEnv): {
  fingerprint: string;
  text: string;
  severity: AlertSeverity;
}[] {
  return readUpdater(root, env).history.slice(0, 8).map((entry) => ({
    fingerprint: `${entry.at}|${entry.sha}|${entry.result}|${entry.action}`,
    text: historyLine(entry.result, entry.action, entry.version),
    severity: entry.result === "failed" ? "critical" : "normal",
  }));
}

export function readNotice(config: ControlConfig): string {
  return readOpsNotice(config.noticePath);
}

function welcomeText(ctx: ControlContext, db: ControlContext["store"]["db"]): string {
  const catchup = ctx.welcomeCatchup;
  if (!catchup) return "Welcome check is not available in this process.";
  return describeWelcomeCatchup({
    yamlMs: catchup.yamlMs,
    envMs: catchup.envMs,
    savedMs: savedWelcomeCatchupMs(controlSetting(db, WELCOME_CATCHUP_SETTING_KEY)),
    activityOn: catchup.activityOn,
  });
}

function releaseView(ctx: ControlContext): { text: string; hash: string } {
  let markdown = "";
  try {
    markdown = fs.readFileSync(path.join(ctx.config.root, "CHANGELOG.md"), "utf8");
  } catch {
    markdown = "";
  }
  const override = controlSetting(ctx.store.db, "announce_text")?.trim();
  const notes = override || publicUnreleasedNotes(markdown).map((line) => `• ${line}`).join("\n");
  const hash = textHash(notes);
  const stored = controlSetting(ctx.store.db, "announce_on");
  const updater = readUpdater(ctx.config.root, ctx.env);
  const announceOn = stored === "0" ? false : stored === "1" ? true : updater.announceOn;
  return {
    hash,
    text: releasePreviewText({
      changelog: markdown,
      ...(override ? { override } : {}),
      skippedHash: controlSetting(ctx.store.db, "announce_skip"),
      previewHash: hash,
      announceOn,
      installed: updater.installed,
    }),
  };
}

function historyLine(result: string, action: string, version: string): string {
  const label = /^v?\d+\.\d+\.\d+$/.test(version) ? ` v${version.replace(/^v/, "")}` : "";
  if (result === "failed") return `Update failed${label}.`;
  if (result === "rolled-back" || action === "rollback") return `Update rolled back${label}.`;
  return `Update applied${label}.`;
}

function groupRows(ctx: ControlContext): { id: string; count: number }[] {
  const stored = listKnownGroups(ctx.store.db);
  if (stored.length > 0) return stored;
  return ctx.activity
    .groups()
    .filter((row) => isGroupConversation(row.id))
    .map((row) => ({ id: row.id, count: row.count }));
}

function allGroups(ctx: ControlContext): string[] {
  const ids = new Set<string>();
  for (const row of listKnownGroups(ctx.store.db)) ids.add(row.id);
  for (const id of ctx.store.listChatAuthorizations()) {
    if (isGroupConversation(id)) ids.add(id);
  }
  for (const row of ctx.activity.groups()) {
    if (isGroupConversation(row.id)) ids.add(row.id);
  }
  return [...ids].slice(0, 30);
}

function countMessages(ctx: ControlContext, sinceMs: number): number {
  const named = ctx.store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_history_messages'")
    .get();
  if (named) return messageCountSince(ctx.store.db, sinceMs);
  return ctx.activity.groups().reduce((sum, row) => sum + row.count, 0);
}

function currentMode(ctx: ControlContext): "dashboard" | "log" {
  try {
    const file = parseConsoleMode(fs.readFileSync(ctx.config.consoleModePath, "utf8"));
    if (file) return file;
  } catch {
    // The mode file is optional.
  }
  return parseConsoleMode(ctx.env.X_COMBOT_TTY_MODE) ?? "dashboard";
}

function safeGroup(id: string): string | undefined {
  if (!id || id.length > 80 || /[\s\r\n]/.test(id)) return undefined;
  if (!isGroupConversation(id)) return undefined;
  return id;
}

function safeUser(id: string): string | undefined {
  return /^[1-9]\d{0,24}$/.test(id) ? id : undefined;
}

function memberIds(group: string, user: string): { group: string; user: string } | undefined {
  const conversation = safeGroup(group);
  const member = safeUser(user);
  if (!conversation || !member) return undefined;
  return { group: conversation, user: member };
}

function numberId(id: string): number {
  if (!/^[1-9]\d{0,9}$/.test(id)) return -1;
  return Number(id);
}
