import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/store.js";
import { OpsActivity } from "../src/ops/activity.js";
import { TelegramClient } from "../src/ops/control/api.js";
import { REFUSAL_TEXT, gateIncoming } from "../src/ops/control/auth.js";
import { CallbackStore } from "../src/ops/control/callbacks.js";
import { parseAllowedUserIds, resolveControlConfig, type ControlHints } from "../src/ops/control/config.js";
import { listRequestQueue, newcomerCountSince, recentJoins, setRequestStatus } from "../src/ops/control/data.js";
import { createControlHooks, type ControlContext } from "../src/ops/control/hooks.js";
import { imagineStatusLine, logTail, publicUnreleasedNotes, readLogWindow, safeGithubUrl } from "../src/ops/control/info.js";
import { monitorTick } from "../src/ops/control/monitor.js";
import { createControlPanel } from "../src/ops/control/panel.js";
import { AlertGate, formatAudit, outboundText, severityForOpsText } from "../src/ops/control/policy.js";
import { QuietHours, inQuietHours, untilTomorrow } from "../src/ops/control/quiet.js";
import { OPERATOR_RESTART_EXIT_CODE, restartMode } from "../src/ops/control/restart.js";
import { abortableDelay } from "../src/ops/control/start.js";
import type { StreamAlertMemory } from "../src/ops/control/stream-alert.js";
import type { ControlHooks, Incoming, PanelResult } from "../src/ops/control/types.js";
import { updaterStateDir, UPDATER_MISSING, queueRollbackRequest, queueUpdateRequest, setUpdaterPin } from "../src/ops/control/updater.js";
import { requestToTrigger, takeNextRequest } from "../src/update/requests.js";
import { loadState } from "../src/update/state.js";
import { dayKey, zonedParts } from "../src/ops/time.js";
import { mkdirSync, readdirSync } from "node:fs";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hints(root: string): ControlHints {
  return {
    root,
    timezone: "UTC",
    dedupeMs: 600_000,
    logPath: path.join(root, "bot.log"),
    imagineTogglePath: path.join(root, "imagine-toggle.json"),
    noticePath: path.join(root, "ops-notice"),
    lockPath: path.join(root, "telegram-control.lock"),
    consoleModePath: path.join(root, "console-mode"),
  };
}

function baseHooks(partial: Partial<ControlHooks> = {}): ControlHooks {
  const hooks: ControlHooks = {
    now: () => 1_700_000_000_000,
    audit: () => undefined,
    consumeAfter: () => undefined,
    status: () => "status",
    approvals: async () => ({ text: "none", canApprove: false }),
    requests: () => [],
    requestText: () => undefined,
    setRequest: () => "marked",
    ship: async () => "shipped",
    release: () => "notes",
    setAnnounce: () => "announcements",
    approveRelease: () => "approved",
    skipRelease: () => "skipped",
    setReleaseText: () => "saved",
    groups: () => [],
    groupText: () => "group",
    members: () => [],
    newcomers: () => "none",
    leaderboard: () => "board",
    seasonText: () => "season",
    toggleDigest: () => "digest",
    mute: () => "muted",
    kick: () => "kicked",
    ban: () => "banned",
    resetSeason: () => "reset",
    broadcast: async () => "sent",
    security: async () => "security",
    backups: () => "backups",
    runBackup: async () => "backup",
    logs: () => "logs",
    searchLogs: () => "search",
    imagine: () => "imagine",
    toggleImagine: () => "toggled",
    quiet: () => "quiet",
    setQuiet: () => "quiet set",
    clearQuiet: () => "quiet off",
    muteAlerts: () => "muted alerts",
    clearAlertMute: () => "unmuted",
    updates: () => "Updater not installed\nRestart is still available.",
    pauseUpdates: () => "paused",
    resumeUpdates: () => "resumed",
    rollbackChoices: () => [],
    queueUpdate: () => UPDATER_MISSING,
    queueRollback: () => UPDATER_MISSING,
    restart: () => "restarting",
    tty: () => ({ text: "console", canToggle: false }),
    setTty: () => "tty",
  };
  return { ...hooks, ...partial };
}

function button(result: PanelResult, label: string): string {
  for (const row of result.keyboard ?? []) {
    for (const item of row) {
      if (item.text === label && item.data) return item.data;
    }
  }
  throw new Error(`missing button ${label}`);
}

function tap(userId: string, data: string): Incoming {
  return { kind: "callback", userId, chatId: userId, data, messageId: 7 };
}

describe("telegram control menu", () => {
  it("does not offer another bot, and keeps the other rows in pairs", async () => {
    const callbacks = new CallbackStore(() => 1);
    const panel = createControlPanel(baseHooks(), callbacks);
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const labels = (home.keyboard ?? []).map((row) => row.map((item) => item.text));
    expect(labels.flat()).not.toContain("Ask Hermes");
    expect(labels.at(-1)).toEqual(["Help"]);
    for (const row of labels.slice(0, -1)) expect(row).toHaveLength(2);
  });
});

describe("telegram control auth", () => {
  it("allows only a private chat from a numeric id", () => {
    const allowed = new Set(["42"]);
    expect(
      gateIncoming({ userId: "42", chatId: "42", chatType: "private", allowed, refused: false, rateOk: true }),
    ).toBe("allow");
    expect(
      gateIncoming({ userId: "42", chatId: "99", chatType: "group", allowed, refused: false, rateOk: true }),
    ).toBe("ignore");
    expect(
      gateIncoming({ userId: "7", chatId: "7", chatType: "private", allowed, refused: false, rateOk: true }),
    ).toBe("refuse");
    expect(
      gateIncoming({ userId: "7", chatId: "7", chatType: "private", allowed, refused: true, rateOk: true }),
    ).toBe("ignore");
    expect(
      gateIncoming({ userId: "7", chatId: "7", chatType: "group", allowed, refused: false, rateOk: true }),
    ).toBe("ignore");
    expect(
      gateIncoming({ userId: "42", chatId: "42", chatType: "private", allowed, refused: false, rateOk: false }),
    ).toBe("slow");
    expect(REFUSAL_TEXT).toMatch(/private/i);
  });

  it("rejects usernames and stays off without a token", () => {
    expect(() => parseAllowedUserIds("owner", true)).toThrow(/numeric/);
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-control-"));
    roots.push(root);
    expect(resolveControlConfig({}, hints(root)).enabled).toBe(false);
    const on = resolveControlConfig(
      { TELEGRAM_CONTROL_BOT_TOKEN: "123:abc", TELEGRAM_CONTROL_ALLOWED_USER_IDS: "42,43" },
      hints(root),
    );
    expect(on.enabled).toBe(true);
    expect(on.allowedUserIds).toEqual(["42", "43"]);
  });
});

describe("telegram control confirm and callbacks", () => {
  it("does not restart until the confirm button, and that button expires", async () => {
    const calls: string[] = [];
    let now = 1_700_000_000_000;
    const callbacks = new CallbackStore(() => now);
    const panel = createControlPanel(
      baseHooks({
        now: () => now,
        restart: () => {
          calls.push("restart");
          return "Restarting.";
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/start" });
    const updates = await panel.handle(tap("5", button(home, "Updates")));
    const ask = await panel.handle(tap("5", button(updates, "Restart bot")));
    expect(calls).toEqual([]);
    expect(ask.text).toMatch(/Restart the bot/);
    expect(ask.text).toMatch(/not rebooted/);
    const confirmId = button(ask, "Confirm");
    expect(confirmId).toMatch(/^[a-f0-9]{16}$/);
    expect(confirmId).not.toBe("restart");
    now += 61_000;
    const expired = await panel.handle(tap("5", confirmId));
    expect(expired.answer).toMatch(/expired/);
    expect(calls).toEqual([]);

    now += 1_000;
    const again = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const updatesAgain = await panel.handle(tap("5", button(again, "Updates")));
    const askAgain = await panel.handle(tap("5", button(updatesAgain, "Restart bot")));
    const ran = await panel.handle(tap("5", button(askAgain, "Confirm")));
    expect(calls).toEqual(["restart"]);
    expect(ran.text).toMatch(/Restarting/);
    const second = await panel.handle(tap("5", button(askAgain, "Confirm")));
    expect(second.answer).toMatch(/not valid|expired/);
    expect(calls).toEqual(["restart"]);
  });

  it("rejects raw commands and another user's button", async () => {
    const calls: string[] = [];
    const callbacks = new CallbackStore(() => 1_700_000_000_000);
    const panel = createControlPanel(
      baseHooks({
        restart: () => {
          calls.push("restart");
          return "no";
        },
      }),
      callbacks,
    );
    const raw = await panel.handle(tap("5", "restart"));
    expect(raw.answer).toMatch(/not valid/);
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const updates = await panel.handle(tap("5", button(home, "Updates")));
    const stolen = await panel.handle(tap("9", button(updates, "Restart bot")));
    expect(stolen.answer).toMatch(/not valid/);
    expect(calls).toEqual([]);
  });

  it("holds a broadcast until confirm", async () => {
    const sent: string[] = [];
    const callbacks = new CallbackStore(() => 1_700_000_000_000);
    const panel = createControlPanel(
      baseHooks({
        groups: () => [{ id: "999", label: "group 0999", count: 2 }],
        broadcast: async (target, text) => {
          sent.push(`${target}:${text}`);
          return "sent";
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/start" });
    const screen = await panel.handle(tap("5", button(home, "Broadcast")));
    const wait = await panel.handle(tap("5", button(screen, "All groups")));
    expect(wait.text).toMatch(/not posted/);
    expect(sent).toEqual([]);
    const draft = await panel.handle({
      kind: "message",
      userId: "5",
      chatId: "5",
      text: "hello team",
    });
    expect(sent).toEqual([]);
    expect(draft.text).toMatch(/hello team/);
    await panel.handle(tap("5", button(draft, "Confirm")));
    expect(sent).toEqual(["all:hello team"]);
  });

  it("asks before a kick", async () => {
    const calls: string[] = [];
    const callbacks = new CallbackStore(() => 1_700_000_000_000);
    const panel = createControlPanel(
      baseHooks({
        groups: () => [{ id: "999", label: "group 0999", count: 1 }],
        groupText: () => "group 0999",
        members: () => [{ id: "77", label: "member 0077" }],
        kick: () => {
          calls.push("kick");
          return "soft-muted";
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const groups = await panel.handle(tap("5", button(home, "Groups")));
    const group = await panel.handle(tap("5", button(groups, "group 0999 · 1")));
    const members = await panel.handle(tap("5", button(group, "Kick")));
    const ask = await panel.handle(tap("5", button(members, "member 0077")));
    expect(calls).toEqual([]);
    expect(ask.text).toMatch(/Soft-mute/);
    await panel.handle(tap("5", button(ask, "Confirm")));
    expect(calls).toEqual(["kick"]);
  });
});

describe("telegram control alerts", () => {
  it("dedupes, keeps critical alerts in quiet hours, and mutes everything", () => {
    const db = new Database(":memory:");
    const quiet = new QuietHours(db, "UTC", 8);
    let now = Date.UTC(2026, 0, 2, 12, 0, 0);
    const gate = new AlertGate(quiet, 10 * 60_000, () => now);
    expect(inQuietHours(12, 22, 7)).toBe(false);
    expect(inQuietHours(23, 22, 7)).toBe(true);
    expect(inQuietHours(6, 22, 7)).toBe(true);
    expect(gate.decide("disk", "normal")).toBe("send");
    gate.commit("disk");
    expect(gate.decide("disk", "normal")).toBe("deduped");
    now += 11 * 60_000;
    expect(gate.decide("disk", "normal")).toBe("send");

    quiet.setHours(22, 7);
    now = Date.UTC(2026, 0, 2, 23, 10, 0);
    expect(zonedParts(now, "UTC").hour).toBe(23);
    expect(gate.decide("events", "normal")).toBe("quiet");
    expect(gate.decide("reauth", "critical")).toBe("send");
    expect(severityForOpsText("x-combot needs a new login. It will wait instead of restarting.")).toBe(
      "critical",
    );
    expect(severityForOpsText("Repeated error (3 in the window): boom")).toBe("normal");

    quiet.mute("1h", now);
    expect(gate.decide("reauth-2", "critical")).toBe("muted");
    expect(gate.blocks("normal")).toBe(true);
    const tomorrow = untilTomorrow(now, "UTC", 8);
    expect(dayKey(tomorrow, "UTC")).not.toBe(dayKey(now, "UTC"));
    expect(zonedParts(tomorrow, "UTC").hour).toBe(8);
    db.close();
  });
});

describe("stream outage alert", () => {
  const start = Date.UTC(2026, 0, 2, 12);

  it("defaults to 180 minutes and treats 0 as off", () => {
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-minutes-"));
    roots.push(root);
    expect(resolveControlConfig({}, hints(root)).noEventMinutes).toBe(180);
    expect(resolveControlConfig({ OPS_ALERT_NO_EVENT_MINUTES: "0" }, hints(root)).noEventMinutes).toBe(0);
    expect(resolveControlConfig({ OPS_ALERT_NO_EVENT_MINUTES: "20" }, hints(root)).noEventMinutes).toBe(20);
    expect(() => resolveControlConfig({ OPS_ALERT_NO_EVENT_MINUTES: "1441" }, hints(root))).toThrow(/0 to 1440/);
  });

  it("stays quiet while the stream is connected, then alerts once per outage", async () => {
    const sent: string[] = [];
    const memory = { alerted: false };
    const db = new Database(":memory:");
    const quiet = new QuietHours(db, "UTC", 8);
    let now = start;
    let signal: { state: "connected" | "down"; lastKeepaliveAt?: number; fault?: boolean } = {
      state: "connected",
      lastKeepaliveAt: start,
    };
    const tick = () =>
      monitorTick({
        now: () => now,
        timeZone: "UTC",
        morningHour: 8,
        morningEnabled: false,
        noEventMs: 180 * 60_000,
        lastEventAt: () => start,
        stream: () => signal,
        streamAlert: memory,
        keyFailures: () => 0,
        keyBaseline: { count: 0 },
        notice: () => "",
        history: () => [],
        report: () => "",
        gate: new AlertGate(quiet, 11 * 60_000, () => now),
        send: async (text) => {
          sent.push(text);
          return true;
        },
        db,
      });

    for (const minutes of [20, 31, 42]) {
      now = start + minutes * 60_000;
      signal = { state: "connected", lastKeepaliveAt: now };
      await tick();
    }
    expect(sent).toEqual([]);

    signal = { state: "down", fault: true };
    now = start + 50 * 60_000;
    await tick();
    expect(sent).toEqual([]);
    now = start + 50 * 60_000 + 180 * 60_000;
    await tick();
    now = start + 50 * 60_000 + 191 * 60_000;
    await tick();
    expect(sent).toEqual(["X connection is down."]);

    signal = { state: "connected", lastKeepaliveAt: now };
    await tick();
    expect(sent).toEqual(["X connection is down.", "X connection is back to normal."]);

    signal = { state: "down", fault: true };
    await tick();
    now += 180 * 60_000;
    await tick();
    expect(sent).toEqual([
      "X connection is down.",
      "X connection is back to normal.",
      "X connection is down.",
    ]);
    db.close();
  });

  it("alerts on a dead keepalive even when chat events are fresh, and not on event age alone", async () => {
    const sent: string[] = [];
    const memory = { alerted: false };
    let now = start + 180 * 60_000;
    const db = new Database(":memory:");
    await monitorTick({
      now: () => now,
      timeZone: "UTC",
      morningHour: 8,
      morningEnabled: false,
      noEventMs: 180 * 60_000,
      lastEventAt: () => now,
      stream: () => ({ state: "connected", lastKeepaliveAt: start }),
      streamAlert: memory,
      keyFailures: () => 0,
      keyBaseline: { count: 0 },
      notice: () => "",
      history: () => [],
      report: () => "",
      gate: new AlertGate(new QuietHours(db, "UTC", 8), 60_000, () => now),
      send: async (text) => {
        sent.push(text);
        return true;
      },
      db,
    });
    expect(sent).toEqual(["X connection has no keepalive."]);

    const silent: string[] = [];
    await monitorTick({
      now: () => now,
      timeZone: "UTC",
      morningHour: 8,
      morningEnabled: false,
      noEventMs: 180 * 60_000,
      lastEventAt: () => start,
      stream: () => ({ state: "unknown" }),
      streamAlert: { alerted: false },
      keyFailures: () => 0,
      keyBaseline: { count: 0 },
      notice: () => "",
      history: () => [],
      report: () => "",
      gate: new AlertGate(new QuietHours(db, "UTC", 8), 60_000, () => now),
      send: async (text) => {
        silent.push(text);
        return true;
      },
      db,
    });
    expect(silent).toEqual([]);

    const faulted: string[] = [];
    await monitorTick({
      now: () => now,
      timeZone: "UTC",
      morningHour: 8,
      morningEnabled: false,
      noEventMs: 180 * 60_000,
      lastEventAt: () => start,
      stream: () => ({ state: "unknown", fault: true }),
      streamAlert: { alerted: false },
      keyFailures: () => 0,
      keyBaseline: { count: 0 },
      notice: () => "",
      history: () => [],
      report: () => "",
      gate: new AlertGate(new QuietHours(db, "UTC", 8), 60_000, () => now),
      send: async (text) => {
        faulted.push(text);
        return true;
      },
      db,
    });
    expect(faulted).toEqual(["X connection is down."]);
    db.close();
  });

  it("holds the outage and the recovery during quiet hours, and sends nothing when disabled", async () => {
    const db = new Database(":memory:");
    const quiet = new QuietHours(db, "UTC", 8);
    quiet.setHours(0, 23);
    const sent: string[] = [];
    const memory: StreamAlertMemory = { alerted: false };
    let now = start;
    let down = true;
    const tick = () =>
      monitorTick({
        now: () => now,
        timeZone: "UTC",
        morningHour: 8,
        morningEnabled: false,
        noEventMs: 180 * 60_000,
        lastEventAt: () => start,
        stream: () => (down ? { state: "down", fault: true } : { state: "connected", lastKeepaliveAt: now }),
        streamAlert: memory,
        keyFailures: () => 0,
        keyBaseline: { count: 0 },
        notice: () => "",
        history: () => [],
        report: () => "",
        gate: new AlertGate(quiet, 60_000, () => now),
        send: async (text) => {
          sent.push(text);
          return true;
        },
        db,
      });
    now = start + 180 * 60_000;
    await tick();
    down = false;
    await tick();
    expect(sent).toEqual([]);

    quiet.clearHours();
    down = true;
    memory.alerted = false;
    delete memory.unhealthySince;
    await tick();
    now += 180 * 60_000;
    await tick();
    expect(sent).toEqual(["X connection is down."]);

    const off: string[] = [];
    await monitorTick({
      now: () => now + 24 * 60 * 60_000,
      timeZone: "UTC",
      morningHour: 8,
      morningEnabled: false,
      noEventMs: 0,
      lastEventAt: () => start,
      stream: () => ({ state: "down", fault: true }),
      streamAlert: { alerted: false },
      keyFailures: () => 0,
      keyBaseline: { count: 0 },
      notice: () => "",
      history: () => [],
      report: () => "",
      gate: new AlertGate(new QuietHours(db, "UTC", 8), 60_000, () => now),
      send: async (text) => {
        off.push(text);
        return true;
      },
      db,
    });
    expect(off).toEqual([]);
    db.close();
  });
});

describe("telegram control redaction", () => {
  it("removes tokens from panel text and the audit line", () => {
    const token = "bot123:ABCDEFGHIJKLMNOPQRSTUVWXYZabcd";
    const line = outboundText(`failed ${token} Bearer abcdefghijklmnopqrstuvwxyz012345`);
    expect(line).not.toContain("ABCDEFGHIJKLMNOP");
    expect(line).not.toContain("Bearer abcdef");
    expect(line).toContain("[redacted]");
    const audit = formatAudit("restart", "token=supersecretvalue1234567890abcdef");
    expect(audit).not.toContain("supersecretvalue");
    expect(audit.startsWith("control restart")).toBe(true);
    const log = logTail(`[INFO] using ${token}\nplain line`, 50);
    expect(log).not.toContain(token);
    expect(log).toContain("plain line");
  });
});

describe("telegram control updater bridge", () => {
  it("says the updater is missing until the request-file script exists", () => {
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-upd-"));
    roots.push(root);
    expect(queueUpdateRequest(root, {}).message).toBe(UPDATER_MISSING);
    mkdirSync(path.join(root, "scripts"));
    writeFileSync(path.join(root, "scripts", "xcombot-update.ts"), "export {}\n");
    const queued = queueUpdateRequest(root, {}, new Date("2026-01-02T03:04:05.000Z"));
    expect(queued.ok).toBe(true);
    const dir = path.join(root, ".xcombot-updater", "requests");
    const fileName = readdirSync(dir)[0];
    expect(fileName).toBeTruthy();
    const body = JSON.parse(readFileSync(path.join(dir, fileName ?? ""), "utf8")) as {
      action: string;
      source: string;
    };
    expect(body.action).toBe("update-now");
    expect(body.source).toBe("chat");
    expect(JSON.stringify(body)).not.toMatch(/bot\d+:/);
    expect(queueRollbackRequest(root, {}, "not a version").ok).toBe(false);
    expect(queueRollbackRequest(root, {}, "1.1.0").ok).toBe(true);
    expect(setUpdaterPin(root, {}, true)).toMatch(/paused/i);
    const stateDir = updaterStateDir(root, {});
    expect(stateDir).toBeTruthy();
    const update = takeNextRequest(stateDir ?? "");
    expect(update?.action).toBe("update-now");
    expect(update?.source).toBe("chat");
    expect(requestToTrigger(update!).kind).toBe("update-now");
    const rollback = takeNextRequest(stateDir ?? "");
    expect(rollback?.action).toBe("rollback");
    expect(rollback?.ref).toBe("1.1.0");
    expect(requestToTrigger(rollback!).kind).toBe("rollback");
    expect(loadState(stateDir ?? "").pin?.reason).toMatch(/owner/i);
  });
});

describe("telegram control notes and links", () => {
  it("keeps public changelog lines and github links", () => {
    const notes = publicUnreleasedNotes(
      "## Unreleased\n\n### Public\n\n- Owner menu\n\n### Internal\n\n- token path\n\n## v1.0.0\n\n### Public\n\n- Old\n",
    );
    expect(notes).toEqual(["Owner menu"]);
    expect(safeGithubUrl("https://github.com/0xmatt11/x-combot/pull/1", "0xmatt11/x-combot")).toMatch(/pull\/1$/);
    expect(safeGithubUrl("http://github.com/0xmatt11/x-combot/pull/1", "0xmatt11/x-combot")).toBeUndefined();
    expect(safeGithubUrl("https://example.com/0xmatt11/x-combot", "0xmatt11/x-combot")).toBeUndefined();
    const status = imagineStatusLine({
      image: true,
      video: false,
      profileConfigured: true,
      cdpConfigured: false,
    });
    expect(status).toMatch(/not opened/i);
    expect(status).toMatch(/does not call the billed image API/);
    expect(status).not.toMatch(/api\.x\.ai/);
  });
});

describe("telegram control restart", () => {
  it("uses exit 77 unless the service helper reports the unit active", () => {
    expect(OPERATOR_RESTART_EXIT_CODE).toBe(77);
    expect(restartMode(false, true)).toBe("exit");
    expect(restartMode(true, false)).toBe("exit");
    expect(restartMode(true, true)).toBe("systemd");
    const source = readFileSync(path.join("scripts", "control-restart.cjs"), "utf8");
    expect(source).not.toMatch(/\breboot\b|\bshutdown\b|\bpoweroff\b/);
  });

  it("starts the unit only through the helper after it is inactive", () => {
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-restart-"));
    roots.push(root);
    const record = path.join(root, "record");
    const helper = path.join(root, "xcombot-service-ctl");
    writeFileSync(
      helper,
      `#!/bin/sh\necho "$1" >> "${record}"\nif [ "$1" = "is-active" ]; then exit 1; fi\nexit 0\n`,
    );
    chmodSync(helper, 0o755);
    execFileSync(process.execPath, [path.join("scripts", "control-restart.cjs"), helper], {
      env: { ...process.env, XCOMBOT_CONTROL_RESTART_POLL_MS: "10", XCOMBOT_CONTROL_RESTART_ATTEMPTS: "3" },
    });
    const text = readFileSync(record, "utf8");
    expect(text).toContain("is-active");
    expect(text).toContain("start");
    expect(() =>
      execFileSync(process.execPath, [path.join("scripts", "control-restart.cjs"), "/bin/true"]),
    ).toThrow();
  });
});

describe("telegram control transport", () => {
  it("polls getUpdates and does not open a port", async () => {
    const seen: string[] = [];
    const client = new TelegramClient("1:test", async (url, init) => {
      seen.push(`${init?.method ?? ""} ${String(url).split("/").pop()}`);
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    });
    const page = await client.getUpdates(0, AbortSignal.timeout(1_000));
    expect(page.ok).toBe(true);
    expect(seen).toEqual(["POST getUpdates"]);
  });
});

describe("telegram control requests", () => {
  it("stores build, later, and reject, and tags the requester when shipped", async () => {
    const store = new Store(":memory:");
    store.addFeatureRequest(
      "999",
      "77",
      JSON.stringify({ summary: "Add a bell", requester: { id: "77", username: "ada" } }),
      "2026-01-01T00:00:00.000Z",
    );
    const row = store.db.prepare("SELECT id FROM feature_requests").get() as { id: number };
    expect(listRequestQueue(store.db).map((item) => item.summary)).toEqual(["Add a bell"]);
    expect(setRequestStatus(store.db, row.id, "build", 1)).toBe(true);
    expect(listRequestQueue(store.db)[0]?.status).toBe("build");
    const sent: string[] = [];
    const hooks = createControlHooks(context(store, sent));
    expect(await hooks.ship(String(row.id))).toMatch(/tagged/);
    expect(sent[0]).toMatch(/^@ada /);
    expect(sent[0]).toMatch(/shipped/);
    expect(listRequestQueue(store.db)).toEqual([]);
    store.addFeatureRequest("999", "77", JSON.stringify({ summary: "Later idea" }), "2026-01-02T00:00:00.000Z");
    const later = store.db.prepare("SELECT MAX(id) AS id FROM feature_requests").get() as { id: number };
    hooks.setRequest(String(later.id), "rejected");
    expect(listRequestQueue(store.db).some((item) => item.id === later.id)).toBe(false);
    store.close();
  });
});

describe("telegram control review fixes", () => {
  it("includes members added to an existing group", () => {
    const store = new Store(":memory:");
    store.db
      .prepare(
        `INSERT INTO chat_history_membership
           (conversation_id, event_id, kind, subject_id, subject_label, ts_ms)
         VALUES ('999', 'e1', 'add', '77', 'ada', 5)`,
      )
      .run();
    expect(newcomerCountSince(store.db, 0)).toBe(1);
    expect(recentJoins(store.db, "999").join(" ")).toMatch(/@ada/);
    store.close();
  });

  it("drops a text prompt when Cancel is pressed", async () => {
    const edits: string[] = [];
    const callbacks = new CallbackStore(() => 1_700_000_000_000);
    const panel = createControlPanel(
      baseHooks({
        setReleaseText: (text) => {
          edits.push(text);
          return "saved";
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const notes = await panel.handle(tap("5", button(home, "Release notes")));
    const waiting = await panel.handle(tap("5", button(notes, "Edit")));
    expect(waiting.text).toMatch(/replacement/);
    await panel.handle(tap("5", button(waiting, "Cancel")));
    await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "not the announcement" });
    expect(edits).toEqual([]);
  });

  it("reads only the end of a long log", () => {
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-log-"));
    roots.push(root);
    const file = path.join(root, "bot.log");
    writeFileSync(file, `HEAD-ONLY-LINE\n${"m".repeat(1000)}\nTAIL-ONLY-LINE\n`);
    const window = readLogWindow(file, 80);
    expect(window).toContain("TAIL-ONLY-LINE");
    expect(window).not.toContain("HEAD-ONLY-LINE");
    expect(logTail(window, 50)).toContain("TAIL-ONLY-LINE");
  });

  it("removes the abort listener when a retry delay finishes", async () => {
    const controller = new AbortController();
    await abortableDelay(5, controller.signal);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("alerts on the first public_keys failure of a new process", async () => {
    const baseline = { count: -1 };
    const first = await keyTick(1, baseline);
    const again = await keyTick(1, baseline);
    const restarted = await keyTick(1, { count: -1 });
    expect(first).toBe(1);
    expect(again).toBe(0);
    expect(restarted).toBe(1);
  });
});

async function keyTick(failed: number, baseline: { count: number }): Promise<number> {
  const db = new Database(":memory:");
  const quiet = new QuietHours(db, "UTC", 8);
  const gate = new AlertGate(quiet, 60_000, () => Date.UTC(2026, 0, 2, 12));
  const sent: string[] = [];
  await monitorTick({
    now: () => Date.UTC(2026, 0, 2, 12),
    timeZone: "UTC",
    morningHour: 3,
    morningEnabled: false,
    noEventMs: 60_000,
    lastEventAt: () => Date.UTC(2026, 0, 2, 12),
    keyFailures: () => failed,
    keyBaseline: baseline,
    notice: () => "",
    history: () => [],
    report: () => "",
    gate,
    send: async (text) => {
      sent.push(text);
      return true;
    },
    db,
  });
  db.close();
  return sent.length;
}

function context(store: Store, sent: string[]): ControlContext {
  const root = mkdtempSync(path.join(tmpdir(), "x-combot-hook-"));
  roots.push(root);
  return {
    config: resolveControlConfig({}, hints(root)),
    env: {},
    store,
    quiet: new QuietHours(store.db, "UTC", 8),
    activity: new OpsActivity(0),
    startedAtMs: 0,
    streamLabel: () => "connected",
    streamHealth: () => ({ state: "connected", lastKeepaliveAt: Date.now() }),
    tokenExpiresAt: () => undefined,
    reauthNeeded: () => false,
    keys: () => undefined,
    authorized: () => true,
    sendGroup: async (_id, text) => {
      sent.push(text);
    },
    exit: () => undefined,
    seasonsEnabled: false,
    seasonReset: "soft",
    backupCommand: "true",
    backupTimeoutMs: 1_000,
    diskPath: root,
    profileConfigured: false,
    cdpConfigured: false,
    onBackupFailed: () => undefined,
    gapMs: 0,
  };
}
