import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/store.js";
import {
  savedWelcomeCatchupMs,
  selectChatPollInterval,
  WELCOME_CATCHUP_SETTING_KEY,
  welcomeCatchupEffect,
} from "../src/chat/welcome-catchup.js";
import { controlSetting } from "../src/ops/control/schema.js";
import { OpsActivity } from "../src/ops/activity.js";
import { deliver, editNeedsNewMessage, TelegramClient } from "../src/ops/control/api.js";
import { REFUSAL_TEXT, gateIncoming } from "../src/ops/control/auth.js";
import { CallbackStore } from "../src/ops/control/callbacks.js";
import { parseAllowedUserIds, resolveControlConfig, type ControlHints } from "../src/ops/control/config.js";
import { listRequestQueue, newcomerCountSince, recentJoins, setRequestStatus } from "../src/ops/control/data.js";
import { createControlHooks, type ControlContext } from "../src/ops/control/hooks.js";
import {
  fetchOpenPulls,
  fetchUndeployed,
  GITHUB_LOOKUP_MS,
  imagineStatusLine,
  logTail,
  publicUnreleasedNotes,
  readLogWindow,
  safeGithubUrl,
} from "../src/ops/control/info.js";
import { monitorTick } from "../src/ops/control/monitor.js";
import { createControlPanel } from "../src/ops/control/panel.js";
import { AlertGate, fitNewestLines, formatAudit, outboundText, severityForOpsText } from "../src/ops/control/policy.js";
import { QuietHours, inQuietHours, untilTomorrow } from "../src/ops/control/quiet.js";
import { OPERATOR_RESTART_EXIT_CODE, requestProcessRestart, restartMode } from "../src/ops/control/restart.js";
import { abortableDelay, startTelegramControl } from "../src/ops/control/start.js";
import type { StreamAlertMemory } from "../src/ops/control/stream-alert.js";
import type { ControlHooks, Incoming, PanelResult } from "../src/ops/control/types.js";
import { updaterStateDir, UPDATER_MISSING, queueRollbackRequest, queueUpdateRequest, setUpdaterPin } from "../src/ops/control/updater.js";
import { requestToTrigger, takeNextRequest } from "../src/update/requests.js";
import { loadState } from "../src/update/state.js";
import { dayKey, zonedParts } from "../src/ops/time.js";
import { manualBackupCommand } from "../src/ops/backup.js";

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
    welcome: () => "Welcome check\nEvery 5 minutes.",
    setWelcome: (input) => `welcome ${input}`,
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
    expect(labels.flat()).toContain("Welcome check");
    for (const row of labels.slice(0, -1)) expect(row).toHaveLength(2);
  });

  it("shows the welcome check and saves a new interval from a preset or a typed length", async () => {
    const saved: string[] = [];
    const callbacks = new CallbackStore(() => 1_700_000_000_000);
    const panel = createControlPanel(
      baseHooks({
        welcome: () => "Welcome check\nRunning every 5 minutes, the YAML default (activity.poll_interval_ms).",
        setWelcome: (input) => {
          if (input === "10 seconds" || input === "20 minutes" || input === "5") {
            return "Send a length from 30 seconds to 15 minutes. For example, 90 seconds or 2 minutes.";
          }
          saved.push(input);
          return `Catch-up is ${input}. The next check uses it.`;
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const screen = await panel.handle(tap("5", button(home, "Welcome check")));
    expect(screen.text).toMatch(/Running every 5 minutes/);
    expect(screen.text).toMatch(/YAML default/);
    const minute = button(screen, "1 minute");
    expect(minute).toMatch(/^d~a\.welcome~s\.welcome~v\.1m~u\.5$/);

    const set = await panel.handle(tap("5", minute));
    expect(saved).toEqual(["1m"]);
    expect(set.text).toMatch(/Catch-up is 1m/);
    expect(set.text).toMatch(/Running every 5 minutes/);

    const restarted = createControlPanel(
      baseHooks({
        welcome: () => "Welcome check\nRunning every 1 minute, set from this menu.",
        setWelcome: (input) => {
          saved.push(input);
          return `Catch-up is ${input}.`;
        },
      }),
      new CallbackStore(() => 1_700_000_000_000),
    );
    const again = await restarted.handle(tap("5", minute));
    expect(again.text).toMatch(/Running every 1 minute/);
    expect(saved).toEqual(["1m", "1m"]);

    const custom = await panel.handle(tap("5", button(screen, "Custom")));
    expect(custom.text).toMatch(/90 seconds or 2 minutes/);
    expect(custom.text).toMatch(/30 seconds to 15 minutes/);
    const typed = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "2 minutes" });
    expect(saved).toContain("2 minutes");
    expect(typed.text).toMatch(/Catch-up is 2 minutes/);

    await panel.handle(tap("5", button(typed, "Custom")));
    const rejected = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "10 seconds" });
    expect(rejected.text).toMatch(/30 seconds to 15 minutes/);
    expect(saved).not.toContain("10 seconds");
  });

  it("confirms a welcome preset in the tap, marks it, and confirms the same tap again", async () => {
    const store = new Store(":memory:");
    const applied: number[] = [];
    const hooks = createControlHooks({
      ...context(store, []),
      welcomeCatchup: {
        yamlMs: 300_000,
        envMs: 300_000,
        activityOn: true,
        apply(ms) {
          applied.push(ms);
          return welcomeCatchupEffect({ activityOn: true, pollerReady: true });
        },
      },
    });
    const panel = createControlPanel(hooks, new CallbackStore(() => 1_700_000_000_000));
    try {
      const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
      const screen = await panel.handle(tap("5", button(home, "Welcome check")));
      expect(screen.text).toMatch(/CHAT_POLL_INTERVAL_MS/);
      expect(button(screen, "✓ Use default")).toMatch(/^d~a\.welcome~s\.welcome~v\.default~u\.5$/);
      const two = button(screen, "2 minutes");
      expect(two).toMatch(/^d~a\.welcome~s\.welcome~v\.2m~u\.5$/);

      const acks: (string | undefined)[] = [];
      const first = await panel.handle(tap("5", two), async (text) => {
        acks.push(text);
      });
      expect(applied).toEqual([120_000]);
      expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("120000");
      expect(
        selectChatPollInterval({
          activityOn: true,
          envMs: 300_000,
          savedMs: 120_000,
          yamlMs: 300_000,
          primaryMs: 12_000,
        }),
      ).toBe(120_000);
      expect(acks).toEqual([first.answer]);
      expect(first.answer).toMatch(/Catch-up is 2 minutes/);
      expect(first.answer).toMatch(/The next check uses it/);
      expect(first.answer).toMatch(/CHAT_POLL_INTERVAL_MS is not running/);
      expect(first.answer).toMatch(/Tap Back to leave this screen/);
      expect(first.text).toMatch(/Catch-up is 2 minutes/);
      expect(first.text).toMatch(/set from this menu/);
      expect(first.text).toMatch(/not the interval that runs/);
      expect(first.text).toMatch(/Tap Back to leave this screen/);
      expect(first.text?.endsWith("Tap Back to leave this screen.")).toBe(true);
      expect(button(first, "✓ 2 minutes")).toBe(two);
      expect(() => button(first, "2 minutes")).toThrow(/missing button/);
      expect(button(first, "Use default")).toMatch(/v\.default/);

      const againAcks: (string | undefined)[] = [];
      const second = await panel.handle(tap("5", button(first, "✓ 2 minutes")), async (text) => {
        againAcks.push(text);
      });
      expect(second.text).toBe(first.text);
      expect(second.answer).toBe(first.answer);
      expect(againAcks).toEqual([first.answer]);
      expect(button(second, "✓ 2 minutes")).toBe(two);
      expect(applied).toEqual([120_000, 120_000]);

      const customAcks: (string | undefined)[] = [];
      const custom = await panel.handle(tap("5", button(second, "Custom")), async (text) => {
        customAcks.push(text);
      });
      expect(customAcks).toEqual([custom.answer]);
      expect(custom.answer).toMatch(/Send a custom length/);
      expect(custom.answer).toMatch(/Tap Cancel to go back/);
      expect(custom.text).toMatch(/90 seconds or 2 minutes/);
      expect(custom.text).toMatch(/Tap Cancel to go back/);

      const typed = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "90 seconds" });
      expect(typed.text).toMatch(/Catch-up is 90 seconds/);
      expect(typed.text).toMatch(/The next check uses it/);
      expect(typed.text).toMatch(/CHAT_POLL_INTERVAL_MS is not running/);
      expect(typed.text).toMatch(/Tap Back to leave this screen/);
      expect(button(typed, "✓ Custom")).toMatch(/^w~b\.welcome~k\.welcome~u\.5$/);
      expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("90000");

      const clearedAcks: (string | undefined)[] = [];
      const cleared = await panel.handle(tap("5", button(typed, "Use default")), async (text) => {
        clearedAcks.push(text);
      });
      expect(clearedAcks).toEqual([cleared.answer]);
      expect(cleared.answer).toMatch(/Cleared the saved interval/);
      expect(cleared.answer).toMatch(/The next check uses CHAT_POLL_INTERVAL_MS \(every 5 minutes\)/);
      expect(cleared.answer).toMatch(/Tap Back to leave this screen/);
      expect(cleared.text).toMatch(/Tap Back to leave this screen/);
      expect(button(cleared, "✓ Use default")).toBeTruthy();
      expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBeUndefined();

      const clearedAgain = await panel.handle(tap("5", button(cleared, "✓ Use default")));
      expect(clearedAgain.text).toBe(cleared.text);
      expect(clearedAgain.answer).toBe(cleared.answer);
      expect(applied).toEqual([120_000, 120_000, 90_000, 300_000, 300_000]);
    } finally {
      store.close();
    }
  });

  it("confirms a live welcome preset without claiming an environment override", async () => {
    const store = new Store(":memory:");
    const applied: number[] = [];
    const hooks = createControlHooks({
      ...context(store, []),
      welcomeCatchup: {
        yamlMs: 300_000,
        activityOn: true,
        apply(ms) {
          applied.push(ms);
          return "live";
        },
      },
    });
    const panel = createControlPanel(hooks, new CallbackStore(() => 1_700_000_000_000));
    try {
      const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
      const screen = await panel.handle(tap("5", button(home, "Welcome check")));
      const set = await panel.handle(tap("5", button(screen, "2 minutes")));
      expect(applied).toEqual([120_000]);
      expect(set.answer).toMatch(/Catch-up is 2 minutes/);
      expect(set.answer).toMatch(/next check uses it/);
      expect(set.answer).not.toMatch(/CHAT_POLL_INTERVAL_MS/);
      expect(set.text).toMatch(/Tap Back to leave this screen/);
      expect(set.text).toMatch(/set from this menu/);
      expect(button(set, "✓ 2 minutes")).toMatch(/^d~a\.welcome~s\.welcome~v\.2m~u\.5$/);
    } finally {
      store.close();
    }
  });
});

describe("welcome check persistence", () => {
  it("stores the interval in the database and the next process reads it back", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "x-combot-welcome-db-"));
    roots.push(dir);
    const file = path.join(dir, "bot.sqlite");
    const store = new Store(file);
    const applied: number[] = [];
    const hooks = createControlHooks({
      ...context(store, []),
      welcomeCatchup: {
        yamlMs: 300_000,
        activityOn: true,
        apply(ms) {
          applied.push(ms);
          return "live";
        },
      },
    });
    expect(hooks.welcome()).toMatch(/5 minutes/);
    expect(hooks.welcome()).toMatch(/YAML default/);
    expect(hooks.welcome()).toMatch(/restart is not required/i);
    expect(hooks.setWelcome("10 seconds")).toMatch(/30 seconds to 15 minutes/);
    expect(hooks.setWelcome("5")).toMatch(/^Send a number and a unit/);
    expect(hooks.setWelcome("20 minutes")).toMatch(/15 minutes/);
    expect(applied).toEqual([]);
    expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBeUndefined();

    expect(hooks.setWelcome("1 minute")).toMatch(/Catch-up is 1 minute/);
    expect(hooks.setWelcome("1 minute")).toMatch(/next check uses it/);
    expect(applied).toEqual([60_000, 60_000]);
    expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("60000");
    store.close();

    const again = new Store(file);
    const saved = savedWelcomeCatchupMs(controlSetting(again.db, WELCOME_CATCHUP_SETTING_KEY));
    expect(
      selectChatPollInterval({
        activityOn: true,
        savedMs: saved,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(60_000);
    const reopened = createControlHooks({
      ...context(again, []),
      welcomeCatchup: {
        yamlMs: 300_000,
        activityOn: true,
        apply: () => "live",
      },
    });
    expect(reopened.welcome()).toMatch(/set from this menu/);
    expect(reopened.welcome()).toMatch(/1 minute/);

    const appliedOver: number[] = [];
    const overridden = createControlHooks({
      ...context(again, []),
      welcomeCatchup: {
        yamlMs: 300_000,
        envMs: 45_000,
        activityOn: true,
        apply(ms) {
          appliedOver.push(ms);
          return welcomeCatchupEffect({ activityOn: true, pollerReady: true });
        },
      },
    });
    expect(overridden.welcome()).toMatch(/1 minute/);
    expect(overridden.welcome()).toMatch(/set from this menu/);
    expect(overridden.welcome()).toMatch(/45 seconds/);
    expect(overridden.welcome()).not.toMatch(/wins over this menu/);
    const savedOverEnv = overridden.setWelcome("2 minutes");
    expect(savedOverEnv).toMatch(/Catch-up is 2 minutes/);
    expect(savedOverEnv).toMatch(/The next check uses it/);
    expect(savedOverEnv).not.toMatch(/removed and the bot restarts/);
    expect(appliedOver).toEqual([120_000]);
    expect(controlSetting(again.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("120000");
    expect(welcomeCatchupEffect({ activityOn: true, pollerReady: true })).toBe("live");

    const inactive = createControlHooks({
      ...context(again, []),
      welcomeCatchup: {
        yamlMs: 300_000,
        activityOn: false,
        apply() {
          return welcomeCatchupEffect({ activityOn: false, pollerReady: true });
        },
      },
    });
    expect(inactive.welcome()).toMatch(/Activity is off/);
    expect(inactive.setWelcome("default")).toMatch(/restart/);
    expect(controlSetting(again.db, WELCOME_CATCHUP_SETTING_KEY)).toBeUndefined();
    again.close();
  });

  it("answers only an allowed owner and ignores a welcome button from anyone else", async () => {
    const store = new Store(":memory:");
    const base = context(store, []);
    const applied: number[] = [];
    const messages: string[] = [];
    const queue = createUpdateQueue();
    const telegramFetch: typeof fetch = async (url, init) => {
      const method = String(url).split("/").pop()?.split("?")[0] ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "editMessageText" || method === "sendMessage") messages.push(String(body.text ?? ""));
      if (method !== "getUpdates") {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      const batch = await queue.take(init?.signal);
      return new Response(JSON.stringify({ ok: true, result: batch }), { status: 200 });
    };
    const panel = startTelegramControl({
      config: resolveControlConfig(
        { TELEGRAM_CONTROL_BOT_TOKEN: "123:test", TELEGRAM_CONTROL_ALLOWED_USER_IDS: "42" },
        hints(base.config.root),
      ),
      sender: { enabled: false, send: async () => false },
      gate: new AlertGate(base.quiet, 60_000, () => Date.now()),
      quiet: base.quiet,
      fetchImpl: telegramFetch,
      context: {
        ...base,
        welcomeCatchup: {
          yamlMs: 300_000,
          activityOn: true,
          apply(ms) {
            applied.push(ms);
            return "live" as const;
          },
        },
      },
    });
    try {
      queue.push({
        update_id: 1,
        message: { message_id: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "/menu" },
      });
      await waitFor(() => messages.some((text) => text.includes("x-combot control")));
      const sent = messages.length;
      queue.push(callbackUpdate(2, "open-welcome", "n~s.welcome~u.42"));
      await waitFor(() => messages.length > sent && messages.some((text) => text.includes("Welcome check")));
      expect(messages.some((text) => text.includes("YAML default"))).toBe(true);
      queue.push(callbackUpdate(3, "set-minute", "d~a.welcome~s.welcome~v.1m~u.42"));
      await waitFor(() => applied.length === 1 && messages.some((text) => text.includes("Catch-up is 1 minute")));
      expect(applied).toEqual([60_000]);
      expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("60000");

      const before = messages.length;
      queue.push({
        update_id: 4,
        callback_query: {
          id: "cb-stranger",
          from: { id: 7 },
          data: "d~a.welcome~s.welcome~v.30s~u.7",
          message: { message_id: 3, chat: { id: 7, type: "private" } },
        },
      });
      await waitFor(() => messages.length > before);
      expect(messages.at(-1)).toBe(REFUSAL_TEXT);
      expect(applied).toEqual([60_000]);
      expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("60000");
    } finally {
      panel.stop();
      store.close();
    }
  }, 15_000);

  it("still confirms a repeated welcome preset when Telegram rejects the unchanged edit", async () => {
    const store = new Store(":memory:");
    const base = context(store, []);
    const applied: number[] = [];
    const answers: { id: string; text?: string }[] = [];
    const edits: { text: string; buttons: string[] }[] = [];
    const sends: string[] = [];
    const seen = new Set<string>();
    const queue = createUpdateQueue();
    const telegramFetch: typeof fetch = async (url, init) => {
      const method = String(url).split("/").pop()?.split("?")[0] ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "answerCallbackQuery") {
        answers.push({
          id: String(body.callback_query_id ?? ""),
          ...(typeof body.text === "string" ? { text: body.text } : {}),
        });
      }
      if (method === "editMessageText") {
        const text = String(body.text ?? "");
        const markup = body.reply_markup as { inline_keyboard?: { text?: string }[][] } | undefined;
        const buttons = (markup?.inline_keyboard ?? []).flat().map((item) => String(item.text ?? ""));
        edits.push({ text, buttons });
        const repeat = text.includes("Tap Back to leave this screen.") && seen.has(text);
        seen.add(text);
        if (repeat) {
          return new Response(JSON.stringify({ ok: false, description: "Bad Request: message is not modified" }), {
            status: 400,
          });
        }
      }
      if (method === "sendMessage") sends.push(String(body.text ?? ""));
      if (method !== "getUpdates") {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      const batch = await queue.take(init?.signal);
      return new Response(JSON.stringify({ ok: true, result: batch }), { status: 200 });
    };
    const panel = startTelegramControl({
      config: resolveControlConfig(
        { TELEGRAM_CONTROL_BOT_TOKEN: "123:test", TELEGRAM_CONTROL_ALLOWED_USER_IDS: "42" },
        hints(base.config.root),
      ),
      sender: { enabled: false, send: async () => false },
      gate: new AlertGate(base.quiet, 60_000, () => Date.now()),
      quiet: base.quiet,
      fetchImpl: telegramFetch,
      context: {
        ...base,
        welcomeCatchup: {
          yamlMs: 300_000,
          envMs: 300_000,
          activityOn: true,
          apply(ms) {
            applied.push(ms);
            return welcomeCatchupEffect({ activityOn: true, pollerReady: true });
          },
        },
      },
    });
    try {
      queue.push({
        update_id: 1,
        message: { message_id: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "/menu" },
      });
      await waitFor(() => sends.some((text) => text.includes("x-combot control")));
      queue.push(callbackUpdate(2, "open-welcome", "n~s.welcome~u.42"));
      await waitFor(() => edits.some((edit) => edit.text.includes("Welcome check")));
      queue.push(callbackUpdate(3, "set-two", "d~a.welcome~s.welcome~v.2m~u.42"));
      await waitFor(() => answers.some((answer) => answer.text?.includes("Catch-up is 2 minutes")));
      queue.push(callbackUpdate(4, "set-two-again", "d~a.welcome~s.welcome~v.2m~u.42"));
      await waitFor(() => edits.filter((edit) => edit.text.includes("Tap Back to leave this screen.")).length >= 2);
      await new Promise((resolve) => setTimeout(resolve, 40));

      const first = answers.find((answer) => answer.id === "set-two");
      const second = answers.find((answer) => answer.id === "set-two-again");
      expect(first?.text).toMatch(/Catch-up is 2 minutes/);
      expect(first?.text).toMatch(/The next check uses it/);
      expect(first?.text).toMatch(/CHAT_POLL_INTERVAL_MS is not running/);
      expect(first?.text).toMatch(/Tap Back to leave this screen/);
      expect(second?.text).toBe(first?.text);
      const confirmed = edits.filter((edit) => edit.text.includes("Tap Back to leave this screen."));
      expect(confirmed[0]?.buttons).toContain("✓ 2 minutes");
      expect(confirmed[1]?.text).toBe(confirmed[0]?.text);
      expect(confirmed[1]?.buttons).toEqual(confirmed[0]?.buttons);
      expect(sends.filter((text) => text.includes("Tap Back"))).toEqual([]);
      expect(answers.find((answer) => answer.id === "open-welcome")?.text).toBeUndefined();
      expect(applied).toEqual([120_000, 120_000]);
      expect(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY)).toBe("120000");
    } finally {
      panel.stop();
      store.close();
    }
  }, 15_000);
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
    expect(expired.text).toMatch(/fresh menu/);
    expect(button(expired, "Status")).toBeTruthy();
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
    expect(raw.text).toMatch(/fresh menu/);
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const updates = await panel.handle(tap("5", button(home, "Updates")));
    const stolen = await panel.handle(tap("9", button(updates, "Restart bot")));
    expect(stolen.answer).toMatch(/not valid/);
    expect(stolen.text).toMatch(/fresh menu/);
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

  it("starts the unit through sudo -n and the installed helper", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-sudo-restart-"));
    roots.push(root);
    const record = path.join(root, "record");
    const sudo = path.join(root, "sudo");
    const helper = path.join(root, "xcombot-service-ctl");
    writeFileSync(
      sudo,
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "${record}"\nif [ "$3" = "is-active" ]; then exit 1; fi\nexit 0\n`,
    );
    writeFileSync(helper, "#!/bin/sh\nexit 0\n");
    chmodSync(sudo, 0o755);
    chmodSync(helper, 0o755);
    execFileSync(process.execPath, [path.join("scripts", "control-restart.cjs"), sudo, "-n", helper], {
      env: { ...process.env, XCOMBOT_CONTROL_RESTART_POLL_MS: "10", XCOMBOT_CONTROL_RESTART_ATTEMPTS: "3" },
    });
    const text = readFileSync(record, "utf8");
    expect(text).toContain("-n");
    expect(text).toContain("is-active");
    expect(text).toContain("start");

    const calls: string[][] = [];
    const exits: number[] = [];
    await requestProcessRestart({
      root,
      env: {},
      existsImpl: (file) => file === "/usr/local/sbin/xcombot-service-ctl",
      spawnImpl: recordingSpawn(calls, () => 0),
      exit: (code) => exits.push(code),
    });
    expect(exits).toEqual([]);
    expect(calls[0]).toEqual(["/usr/bin/sudo", "-n", "/usr/local/sbin/xcombot-service-ctl", "is-active"]);
    expect(calls.some((argv) => argv.at(-1) === "stop")).toBe(true);
    expect(calls.some((argv) => argv[0] === process.execPath && argv.includes("-n"))).toBe(true);

    const local: string[][] = [];
    await requestProcessRestart({
      root,
      env: { XCOMBOT_UPDATE_SYSTEMCTL: "/usr/bin/sudo -n /usr/local/sbin/xcombot-service-ctl" },
      existsImpl: () => false,
      spawnImpl: recordingSpawn(local, () => 0),
      exit: () => undefined,
    });
    expect(local[0]?.[0]).toBe("/usr/bin/sudo");

    const exitsOnly: number[] = [];
    await requestProcessRestart({
      root: path.join(root, "missing"),
      env: {},
      existsImpl: () => false,
      spawnImpl: recordingSpawn([], () => 0),
      exit: (code) => exitsOnly.push(code),
    });
    expect(exitsOnly).toEqual([OPERATOR_RESTART_EXIT_CODE]);

    const customCalls: string[][] = [];
    const customExits: number[] = [];
    await requestProcessRestart({
      root,
      env: { XCOMBOT_UPDATE_SYSTEMCTL: "/usr/local/bin/custom-wrapper" },
      existsImpl: () => true,
      spawnImpl: recordingSpawn(customCalls, () => 0),
      exit: (code) => customExits.push(code),
    });
    expect(customExits).toEqual([OPERATOR_RESTART_EXIT_CODE]);
    expect(customCalls).toEqual([]);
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

describe("telegram control stale menus, logs, and the poll loop", () => {
  it("keeps a menu button after other taps, hours later, and a restart", async () => {
    let now = 1_700_000_000_000;
    const callbacks = new CallbackStore(() => now);
    const panel = createControlPanel(baseHooks({ logs: () => "LOG-SCREEN" }), callbacks);
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const logsId = button(home, "Logs");
    for (let i = 0; i < 600; i += 1) callbacks.put("5", { op: "exec", args: { n: String(i) } }, true);
    now += 5 * 60 * 60_000;
    const same = await panel.handle(tap("5", logsId));
    expect(same.text).toContain("LOG-SCREEN");

    const restarted = createControlPanel(
      baseHooks({ logs: () => "LOG-SCREEN" }),
      new CallbackStore(() => now),
    );
    const again = await restarted.handle(tap("5", logsId));
    expect(again.text).toContain("LOG-SCREEN");
    expect(again.answer).toBeUndefined();

    const stale = await restarted.handle(tap("5", "ab".repeat(8)));
    expect(stale.answer).toMatch(/not valid/);
    expect(stale.text).toMatch(/fresh menu/);
    expect(button(stale, "Status")).toBeTruthy();
  });

  it("acks a callback before a slow screen finishes", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const callbacks = new CallbackStore(() => 1);
    const panel = createControlPanel(
      baseHooks({
        approvals: async () => {
          order.push("screen");
          await gate;
          return { text: "pending updates", canApprove: false };
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    let settled = false;
    const pending = panel
      .handle(tap("5", button(home, "Approvals")), async (text) => {
        order.push(`ack:${text ?? ""}`);
      })
      .then((view) => {
        settled = true;
        return view;
      });
    await waitFor(() => order[0] === "ack:");
    expect(settled).toBe(false);
    release();
    const view = await pending;
    expect(view.text).toContain("pending updates");
    expect(order[0]).toBe("ack:");
  });

  it("keeps a text prompt when the acknowledgement is still in flight", async () => {
    let releaseAck: () => void = () => undefined;
    const ackGate = new Promise<void>((resolve) => {
      releaseAck = resolve;
    });
    const quietHours: string[] = [];
    const callbacks = new CallbackStore(() => 1_700_000_000_000);
    const panel = createControlPanel(
      baseHooks({
        setQuiet: (start, end) => {
          quietHours.push(`${start} ${end}`);
          return `quiet ${start} ${end}`;
        },
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const quiet = await panel.handle(tap("5", button(home, "Quiet hours")));
    const pending = panel.handle(tap("5", button(quiet, "Custom")), async () => {
      await ackGate;
    });
    const text = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "22 7" });
    releaseAck();
    await pending;
    expect(quietHours).toEqual(["22 7"]);
    expect(text.text).toMatch(/quiet 22 7/);
  });

  it("keeps the newest log lines and the console mode line", async () => {
    const lines = Array.from({ length: 80 }, (_, index) => {
      const label = `event-${String(index).padStart(3, "0")}`;
      return `${label} ${"word ".repeat(12)}end`;
    });
    const fitted = fitNewestLines(lines.join("\n"), "Console mode: log.");
    expect(fitted.length).toBeLessThanOrEqual(3500);
    expect(fitted).toContain("event-079");
    expect(fitted).toContain("Console mode: log.");
    expect(fitted).not.toContain("event-000");

    const callbacks = new CallbackStore(() => 1);
    const panel = createControlPanel(
      baseHooks({
        logs: () => lines.join("\n"),
        searchLogs: (word) => lines.filter((line) => line.includes(word)).join("\n") || "No matches.",
        tty: () => ({ text: "Console mode: log.", canToggle: true }),
        setTty: () => "Console mode is log. The monitor switches within a few seconds.",
      }),
      callbacks,
    );
    const home = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "/menu" });
    const screen = await panel.handle(tap("5", button(home, "Logs")));
    expect(screen.text).toContain("event-079");
    expect(screen.text).toContain("Console mode: log.");
    expect(screen.text).not.toContain("event-000");
    expect(screen.text!.length).toBeLessThanOrEqual(3500);

    const switched = await panel.handle(tap("5", button(screen, "Log")));
    expect(switched.text).toMatch(/monitor switches/);
    expect(switched.text).toContain("Console mode: log.");
    expect(switched.text).toContain("event-079");
    expect(switched.text).not.toContain("event-000");
    expect(switched.text!.length).toBeLessThanOrEqual(3500);

    const waiting = await panel.handle(tap("5", button(screen, "Search")));
    const found = await panel.handle({ kind: "message", userId: "5", chatId: "5", text: "event-079" });
    expect(waiting.text).toMatch(/search/i);
    expect(found.text).toContain("event-079");
    expect(found.text).toContain("Console mode: log.");
    expect(found.text).not.toContain("event-000");
  });

  it("acknowledges a tap immediately and does not block the next one", async () => {
    const store = new Store(":memory:");
    const sent: string[] = [];
    const base = context(store, sent);
    let releaseGithub: () => void = () => undefined;
    const githubGate = new Promise<void>((resolve) => {
      releaseGithub = resolve;
    });
    let githubCalls = 0;
    const githubFetch: typeof fetch = async () => {
      githubCalls += 1;
      await githubGate;
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    const methods: string[] = [];
    const edits: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const queue = createUpdateQueue();
    const telegramFetch: typeof fetch = async (url, init) => {
      const method = String(url).split("/").pop()?.split("?")[0] ?? "";
      methods.push(method);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "editMessageText" || method === "sendMessage") {
        edits.push(String(body.text ?? ""));
        bodies.push(body);
      }
      if (method !== "getUpdates") {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      const batch = await queue.take(init?.signal);
      return new Response(JSON.stringify({ ok: true, result: batch }), { status: 200 });
    };
    const panel = startTelegramControl({
      config: resolveControlConfig(
        { TELEGRAM_CONTROL_BOT_TOKEN: "123:test", TELEGRAM_CONTROL_ALLOWED_USER_IDS: "42" },
        hints(base.config.root),
      ),
      sender: { enabled: false, send: async () => false },
      gate: new AlertGate(base.quiet, 60_000, () => Date.now()),
      quiet: base.quiet,
      fetchImpl: telegramFetch,
      context: { ...base, fetchImpl: githubFetch },
    });
    try {
      queue.push({
        update_id: 1,
        message: { message_id: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "/menu" },
      });
      await waitFor(() => edits.some((text) => text.includes("x-combot control")));
      const sentBody = bodies.find((body) => String(body.text ?? "").includes("x-combot control"));
      expect(sentBody).toBeTruthy();
      const approvals = keyboardData(sentBody, "Approvals");
      const status = keyboardData(sentBody, "Status");
      const before = methods.filter((method) => method === "answerCallbackQuery").length;
      queue.push(callbackUpdate(2, "slow", approvals), callbackUpdate(3, "fast", status));
      await waitFor(
        () =>
          methods.filter((method) => method === "answerCallbackQuery").length >= before + 2 &&
          edits.some((text) => text.startsWith("Status:")),
      );
      expect(githubCalls).toBeGreaterThan(0);
      expect(edits.some((text) => text.includes("Open pull requests"))).toBe(false);
      releaseGithub();
      await waitFor(() => edits.some((text) => text.includes("Open pull requests")));
    } finally {
      releaseGithub();
      panel.stop();
      store.close();
    }
  }, 15_000);

  it("answers a callback from someone who is not allowed", async () => {
    const store = new Store(":memory:");
    const base = context(store, []);
    const answered: string[] = [];
    const messages: string[] = [];
    const queue = createUpdateQueue();
    const telegramFetch: typeof fetch = async (url, init) => {
      const method = String(url).split("/").pop()?.split("?")[0] ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "answerCallbackQuery") answered.push(String(body.callback_query_id ?? ""));
      if (method === "sendMessage") messages.push(String(body.text ?? ""));
      if (method !== "getUpdates") {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      const batch = await queue.take(init?.signal);
      return new Response(JSON.stringify({ ok: true, result: batch }), { status: 200 });
    };
    const panel = startTelegramControl({
      config: resolveControlConfig(
        { TELEGRAM_CONTROL_BOT_TOKEN: "123:test", TELEGRAM_CONTROL_ALLOWED_USER_IDS: "42" },
        hints(base.config.root),
      ),
      sender: { enabled: false, send: async () => false },
      gate: new AlertGate(base.quiet, 60_000, () => Date.now()),
      quiet: base.quiet,
      fetchImpl: telegramFetch,
      context: base,
    });
    try {
      queue.push({
        update_id: 1,
        callback_query: {
          id: "cb-stranger",
          from: { id: 7 },
          data: "n~s.home~u.7",
          message: { message_id: 3, chat: { id: 7, type: "private" } },
        },
      });
      await waitFor(() => answered.includes("cb-stranger"));
      expect(messages.some((text) => text.includes("private"))).toBe(true);
    } finally {
      panel.stop();
      store.close();
    }
  }, 15_000);

  it("does not send a second copy when the edit did not change, and logs API failures without the token", async () => {
    const same: string[] = [];
    await deliver(fakeClient(same, { ok: false, status: 400, description: "Bad Request: message is not modified" }), "5", {
      text: "hello",
      editMessageId: 3,
    });
    expect(same).toEqual([]);
    const replaced: string[] = [];
    await deliver(fakeClient(replaced, { ok: false, status: 400, description: "Bad Request: message to edit not found" }), "5", {
      text: "hello",
      editMessageId: 3,
    });
    expect(replaced).toEqual(["send"]);
    expect(editNeedsNewMessage({ ok: false, status: 0 })).toBe(false);

    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (line?: unknown) => {
      warnings.push(String(line));
    };
    try {
      const token = "123:abc";
      const client = new TelegramClient(token, async () => {
        return new Response(
          JSON.stringify({
            ok: false,
            description: `Bad Request near ${token} https://api.telegram.org/bot${token}/sendMessage`,
          }),
          { status: 400 },
        );
      });
      await client.sendMessage("5", "hi");
      const client2 = new TelegramClient(token, async () => {
        throw new TypeError("fetch failed https://api.telegram.org/bot123:abc/getUpdates");
      });
      await client2.getUpdates(0, AbortSignal.timeout(1_000));
    } finally {
      console.warn = original;
    }
    const logged = warnings.join("\n");
    expect(logged).toContain("sendMessage");
    expect(logged).toContain("400");
    expect(logged).toContain("getUpdates failed (0: TypeError)");
    expect(logged).not.toContain("123:abc");
    expect(logged).not.toContain("api.telegram.org");
  });

  it("runs the approvals lookups together and bounds each one", async () => {
    expect(GITHUB_LOOKUP_MS).toBeLessThanOrEqual(3_000);
    let active = 0;
    let max = 0;
    const fetchImpl: typeof fetch = async () => {
      active += 1;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    const store = new Store(":memory:");
    const base = context(store, []);
    mkdirSync(path.join(base.config.root, "scripts"));
    writeFileSync(path.join(base.config.root, "scripts", "xcombot-update.ts"), "export {}\n");
    const stateDir = path.join(base.config.root, ".xcombot-updater");
    mkdirSync(stateDir);
    writeFileSync(
      path.join(stateDir, "state.json"),
      JSON.stringify({
        version: 1,
        branch: "main",
        currentSha: "a".repeat(40),
        bad: [],
        history: [],
        builds: [],
        announcedShas: [],
        announcedGroups: {},
      }),
    );
    const hooks = createControlHooks({ ...base, fetchImpl });
    const view = await hooks.approvals();
    expect(max).toBeGreaterThan(1);
    expect(view.text).toContain("Open pull requests");
    store.close();

    const started = Date.now();
    await expect(
      fetchOpenPulls("0xmatt11/x-combot", (_url, init) => {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }),
    ).rejects.toThrow(/aborted/);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(500);
    expect(elapsed).toBeLessThan(7_000);
    await expect(fetchUndeployed("0xmatt11/x-combot", "abc1234", fetchImpl)).resolves.toBeTruthy();
  }, 12_000);

  it("runs backup through the sudo helper and does not page when it cannot start", async () => {
    expect(manualBackupCommand("/usr/local/sbin/xcombot-backup.sh", () => false)).toBe(
      "/usr/local/sbin/xcombot-backup.sh",
    );
    expect(manualBackupCommand("/usr/local/sbin/xcombot-backup.sh", (file) => file.endsWith("xcombot-backup"))).toBe(
      "/usr/bin/sudo -n /usr/local/sbin/xcombot-backup",
    );
    expect(manualBackupCommand("/bin/true", () => true)).toBe("/bin/true");
    expect(manualBackupCommand("/opt/custom/xcombot-backup.sh", () => true)).toBe("/opt/custom/xcombot-backup.sh");

    const store = new Store(":memory:");
    const alerts: string[] = [];
    const calls: string[][] = [];
    const hooks = createControlHooks({
      ...context(store, []),
      backupCommand: "/usr/local/sbin/xcombot-backup.sh",
      backupTimeoutMs: 5_000,
      onBackupFailed: () => alerts.push("critical"),
      fileExists: (file) => file === "/usr/local/sbin/xcombot-backup",
      spawnImpl: ((file: string, args?: readonly string[]) => {
        calls.push([file, ...(args ?? [])]);
        const child = new EventEmitter() as ChildProcess;
        const stderr = new PassThrough();
        child.stderr = stderr;
        child.kill = () => true;
        queueMicrotask(() => {
          stderr.end();
          child.emit("close", 0, null);
        });
        return child;
      }) as typeof spawn,
    });
    expect(await hooks.runBackup()).toBe("Backup finished.");
    expect(calls[0]).toEqual(["/usr/bin/sudo", "-n", "/usr/local/sbin/xcombot-backup"]);
    expect(alerts).toEqual([]);

    const denied = createControlHooks({
      ...context(store, []),
      backupCommand: "/usr/local/sbin/xcombot-backup.sh",
      backupTimeoutMs: 5_000,
      onBackupFailed: () => alerts.push("critical"),
      fileExists: () => false,
    });
    const line = await denied.runBackup();
    expect(line).toMatch(/not allowed/);
    expect(alerts).toEqual([]);

    const failed = createControlHooks({
      ...context(store, []),
      backupCommand: "/bin/false",
      backupTimeoutMs: 5_000,
      onBackupFailed: () => alerts.push("critical"),
      fileExists: () => false,
    });
    expect(await failed.runBackup()).toBe("Backup failed.");
    expect(alerts).toEqual(["critical"]);
    store.close();
  });

  it("says when the console mode will show up on the monitor", () => {
    const store = new Store(":memory:");
    const base = context(store, []);
    const hooks = createControlHooks({ ...base, unitExists: () => true });
    expect(hooks.setTty("log")).toMatch(/within a few seconds/);
    expect(readFileSync(base.config.consoleModePath, "utf8")).toContain("log");
    store.close();
  });
});

function recordingSpawn(records: string[][], codeFor: (args: string[]) => number): typeof spawn {
  return ((file: string, args?: readonly string[]) => {
    const argv = [...(args ?? [])];
    records.push([file, ...argv]);
    const child = new EventEmitter() as ChildProcess;
    child.unref = () => child;
    child.kill = () => true;
    const code = codeFor(argv);
    queueMicrotask(() => child.emit("close", code, null));
    return child;
  }) as typeof spawn;
}

function createUpdateQueue(): {
  push(...updates: Record<string, unknown>[]): void;
  take(signal?: AbortSignal | null): Promise<Record<string, unknown>[]>;
} {
  const inbound: Record<string, unknown>[] = [];
  let notify: (() => void) | undefined;
  return {
    push(...updates) {
      inbound.push(...updates);
      const wake = notify;
      notify = undefined;
      wake?.();
    },
    async take(signal) {
      while (inbound.length === 0 && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          if (inbound.length > 0 || signal?.aborted) {
            resolve();
            return;
          }
          const wake = () => {
            notify = undefined;
            resolve();
          };
          notify = wake;
          signal?.addEventListener("abort", wake, { once: true });
        });
      }
      if (signal?.aborted && inbound.length === 0) return [];
      return inbound.splice(0);
    },
  };
}

function callbackUpdate(id: number, callbackId: string, data: string): Record<string, unknown> {
  return {
    update_id: id,
    callback_query: {
      id: callbackId,
      from: { id: 42 },
      data,
      message: { message_id: 9, chat: { id: 42, type: "private" } },
    },
  };
}

function keyboardData(body: Record<string, unknown> | undefined, label: string): string {
  const markup = body?.reply_markup as { inline_keyboard?: { text?: string; callback_data?: string }[][] } | undefined;
  for (const row of markup?.inline_keyboard ?? []) {
    for (const button of row) {
      if (button.text === label && button.callback_data) return button.callback_data;
    }
  }
  throw new Error(`missing button ${label}`);
}

function fakeClient(sends: string[], edited: { ok: boolean; status: number; description?: string }): TelegramClient {
  return {
    answer: async () => ({ ok: true, status: 200 }),
    editMessage: async () => edited,
    sendMessage: async () => {
      sends.push("send");
      return { ok: true, status: 200 };
    },
  } as unknown as TelegramClient;
}

async function waitFor(predicate: () => boolean, ms = 4_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error("timed out waiting for the control panel");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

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
