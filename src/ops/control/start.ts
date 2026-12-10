import { log } from "../../log.js";
import type { TelegramSender } from "../telegram.js";
import { deliver, readUpdates, TelegramClient, type TelegramUpdate } from "./api.js";
import { REFUSAL_TEXT, RateWindow, gateIncoming } from "./auth.js";
import { CallbackStore } from "./callbacks.js";
import type { ControlConfig } from "./config.js";
import { createControlHooks, morningText, readNotice, updateHistoryAlerts, type ControlContext } from "./hooks.js";
import { acquirePidLock } from "./lock.js";
import { monitorTick } from "./monitor.js";
import type { StreamAlertMemory } from "./stream-alert.js";
import type { AlertGate } from "./policy.js";
import { createControlPanel } from "./panel.js";
import type { QuietHours } from "./quiet.js";
import { controlSetting, ensureControlSchema, putControlSetting } from "./schema.js";
import type { Incoming } from "./types.js";

export interface ControlStart {
  config: ControlConfig;
  sender: TelegramSender;
  gate: AlertGate;
  quiet: QuietHours;
  context: ControlContext;
  fetchImpl?: typeof fetch;
}

/** Long-polls Telegram when the control token is set, and pushes alerts through `sender`. */
export function startTelegramControl(input: ControlStart): { stop(): void } {
  const panelOn = input.config.enabled && Boolean(input.config.token);
  if (!panelOn && !input.sender.enabled) return { stop() {} };
  const lock = acquirePidLock(input.config.lockPath);
  if (!lock) {
    log.info("Telegram control panel is already running.");
    return { stop() {} };
  }
  ensureControlSchema(input.context.store.db);
  const stopFlag = { stopped: false };
  const controller = new AbortController();
  const keyBaseline = { count: -1 };
  const streamAlert: StreamAlertMemory = { alerted: false };
  const timer = input.sender.enabled
    ? setInterval(() => {
        void monitorTick(monitorDeps(input, keyBaseline, streamAlert)).catch(() => undefined);
      }, 30_000)
    : undefined;
  timer?.unref?.();
  if (input.sender.enabled) void monitorTick(monitorDeps(input, keyBaseline, streamAlert)).catch(() => undefined);

  if (panelOn && input.config.token) {
    const client = new TelegramClient(input.config.token, input.fetchImpl);
    void client.deleteWebhook().catch(() => undefined);
    void client.setCommands().catch(() => undefined);
    void poll(client, input, controller.signal, stopFlag).catch(() => undefined);
    log.info("Telegram control panel is on.");
  } else if (!panelOn) {
    log.info("Telegram control panel is off.");
  }

  return {
    stop() {
      stopFlag.stopped = true;
      controller.abort();
      if (timer) clearInterval(timer);
      lock.release();
    },
  };
}

async function poll(
  client: TelegramClient,
  input: ControlStart,
  signal: AbortSignal,
  stopFlag: { stopped: boolean },
): Promise<void> {
  const db = input.context.store.db;
  const hooks = createControlHooks(input.context);
  const callbacks = new CallbackStore(() => input.context.now?.() ?? Date.now());
  const panel = createControlPanel(hooks, callbacks);
  const allowed = new Set(input.config.allowedUserIds);
  const rate = new RateWindow(30, 60_000);
  const refusals = refusalStore(db);
  const inflight = new Set<Promise<void>>();
  let offset = Number(controlSetting(db, "telegram_offset") ?? "0");
  if (!Number.isFinite(offset) || offset < 0) offset = 0;

  while (!stopFlag.stopped && !signal.aborted) {
    const page = await client.getUpdates(offset, signal);
    if (page.stop === "unauthorized") {
      log.info("Telegram control panel rejected the token.");
      return;
    }
    if (page.stop === "conflict") {
      log.info("Telegram control panel stopped because another poller is connected.");
      return;
    }
    if (!page.ok) {
      await sleep(2_000, signal);
      continue;
    }
    for (const update of readUpdates(page.result)) {
      while (inflight.size >= MAX_INFLIGHT) {
        await Promise.race(inflight);
      }
      offset = update.update_id + 1;
      putControlSetting(db, "telegram_offset", String(offset));
      let job: Promise<void>;
      job = dispatch(client, update, { allowed, rate, refusals, panel, hooks })
        .catch(() => {
          log.info("Telegram control panel skipped one update.");
        })
        .finally(() => {
          inflight.delete(job);
        });
      inflight.add(job);
    }
  }
}

const MAX_INFLIGHT = 8;

async function dispatch(
  client: TelegramClient,
  update: TelegramUpdate,
  tools: {
    allowed: ReadonlySet<string>;
    rate: RateWindow;
    refusals: { has(id: string): boolean; add(id: string): void };
    panel: ReturnType<typeof createControlPanel>;
    hooks: ReturnType<typeof createControlHooks>;
  },
): Promise<void> {
  const callbackId = update.callback_query?.id;
  const incoming = normalize(update);
  if (!incoming) {
    if (callbackId) await client.answer(callbackId);
    return;
  }
  const now = Date.now();
  const decision = gateIncoming({
    userId: incoming.userId,
    chatId: incoming.chatId,
    chatType: incoming.chatType,
    allowed: tools.allowed,
    refused: tools.refusals.has(incoming.userId),
    rateOk: tools.rate.ok(incoming.userId, now),
  });
  if (decision === "ignore") {
    if (incoming.callbackId) await client.answer(incoming.callbackId);
    return;
  }
  if (decision === "refuse") {
    if (incoming.callbackId) await client.answer(incoming.callbackId);
    tools.refusals.add(incoming.userId);
    tools.hooks.audit("refused");
    await client.sendMessage(incoming.chatId, REFUSAL_TEXT);
    return;
  }
  if (decision === "slow") {
    if (incoming.callbackId) await client.answer(incoming.callbackId);
    if (tools.rate.noteSlow(incoming.userId, now)) await client.sendMessage(incoming.chatId, "Slow down.");
    return;
  }
  let answered = false;
  const ack = async (text?: string) => {
    if (answered || !incoming.callbackId) return;
    answered = true;
    await client.answer(incoming.callbackId, text);
  };
  const result = await tools.panel.handle(incoming, incoming.kind === "callback" ? ack : undefined);
  if (incoming.kind === "callback" && !answered) await ack(result.answer);
  await deliver(client, incoming.chatId, result, answered ? undefined : incoming.callbackId);
  await result.afterSend?.();
}

function normalize(update: TelegramUpdate): (Incoming & { chatType: string; callbackId?: string }) | undefined {
  if (update.callback_query) {
    const from = update.callback_query.from?.id;
    const chat = update.callback_query.message?.chat;
    if (typeof from !== "number" || typeof chat?.id !== "number") return undefined;
    return {
      kind: "callback",
      userId: String(from),
      chatId: String(chat.id),
      chatType: chat.type ?? "",
      ...(update.callback_query.data !== undefined ? { data: update.callback_query.data } : {}),
      ...(update.callback_query.message?.message_id !== undefined
        ? { messageId: update.callback_query.message.message_id }
        : {}),
      ...(update.callback_query.id ? { callbackId: update.callback_query.id } : {}),
    };
  }
  const message = update.message;
  const from = message?.from?.id;
  const chat = message?.chat;
  if (typeof from !== "number" || typeof chat?.id !== "number") return undefined;
  return {
    kind: "message",
    userId: String(from),
    chatId: String(chat.id),
    chatType: chat.type ?? "",
    ...(message?.text !== undefined ? { text: message.text } : {}),
    ...(message?.message_id !== undefined ? { messageId: message.message_id } : {}),
  };
}

function monitorDeps(input: ControlStart, keyBaseline: { count: number }, streamAlert: StreamAlertMemory) {
  const ctx = input.context;
  return {
    now: () => ctx.now?.() ?? Date.now(),
    timeZone: input.config.timezone,
    morningHour: input.config.morningHour,
    morningEnabled: input.config.morningEnabled,
    noEventMs: input.config.noEventMinutes * 60_000,
    lastEventAt: () => ctx.activity.lastEventAt(),
    stream: () => ctx.streamHealth(),
    streamAlert,
    keyFailures: () => ctx.keys()?.fetchesFailed,
    keyBaseline,
    notice: () => readNotice(input.config),
    history: () => updateHistoryAlerts(input.config.root, ctx.env),
    report: () => morningText(ctx, ctx.now?.() ?? Date.now()),
    gate: input.gate,
    send: (text: string) => input.sender.send(text),
    db: ctx.store.db,
  };
}

function refusalStore(db: ControlContext["store"]["db"]): { has(id: string): boolean; add(id: string): void } {
  ensureControlSchema(db);
  return {
    has(id: string) {
      return Boolean(db.prepare("SELECT 1 FROM control_refusals WHERE user_id = ?").get(id));
    },
    add(id: string) {
      db.prepare(
        "INSERT INTO control_refusals (user_id, refused_at_ms) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING",
      ).run(id, Date.now());
    },
  };
}

/** Wait, and drop the abort listener when the timer finishes so a long outage does not pile them up. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort);
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return abortableDelay(ms, signal);
}
