import { DEFAULT_ACTIVITY_CONFIG } from "../config.js";

/** Stored in `control_settings`. Milliseconds, as a decimal integer. */
export const WELCOME_CATCHUP_SETTING_KEY = "welcome_catchup_ms";

/**
 * Fastest interval the menu will save.
 * Each check lists events for every tracked group. 30 seconds is slower than
 * the no-Activity poll (12 seconds) and is the floor that still lets the owner
 * go under a minute without turning the backup check into a tight loop.
 */
export const WELCOME_CATCHUP_MIN_MS = 30_000;

/**
 * Slowest interval the menu will save.
 * A missed join waits up to one interval. 15 minutes still welcomes someone
 * during the same conversation. Longer would leave catch-up effectively off.
 * There is no off switch.
 */
export const WELCOME_CATCHUP_MAX_MS = 15 * 60_000;

export type WelcomeCatchupSource = "env" | "menu" | "yaml";
export type WelcomeCatchupEffect = "live" | "inactive";

export interface WelcomeCatchupResolved {
  appliedMs: number;
  source: WelcomeCatchupSource;
  /** In-range menu value, including when the env var is the one in use. */
  savedMs?: number;
  envMs?: number;
  yamlMs: number;
}

const UNIT =
  /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes)$/i;

export function formatWelcomeDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return `${ms} ms`;
  if (ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  }
  if (ms % 1_000 === 0) {
    const seconds = ms / 1_000;
    return seconds === 1 ? "1 second" : `${seconds} seconds`;
  }
  return `${Math.floor(ms)} ms`;
}

export function welcomeCatchupPrompt(): string {
  return `Send how often to check for a missed join, for example 90 seconds or 2 minutes. The range is ${formatWelcomeDuration(WELCOME_CATCHUP_MIN_MS)} to ${formatWelcomeDuration(WELCOME_CATCHUP_MAX_MS)}.`;
}

export function welcomeCatchupInRange(ms: number): boolean {
  return Number.isInteger(ms) && ms >= WELCOME_CATCHUP_MIN_MS && ms <= WELCOME_CATCHUP_MAX_MS;
}

/**
 * A usable `CHAT_POLL_INTERVAL_MS`. Non-numeric and non-positive values are
 * ignored. A value outside the menu range is still used when no menu value is
 * saved: the env var is not clamped.
 */
export function envWelcomeCatchupMs(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw) || raw < 1) return undefined;
  return Math.floor(raw);
}

/** A stored menu value inside the menu range. Anything else is ignored. */
export function savedWelcomeCatchupMs(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const ms = Number(raw);
  return welcomeCatchupInRange(ms) ? ms : undefined;
}

export function parseWelcomeCatchupInput(
  text: string,
): { ok: true; ms: number } | { ok: false; message: string } {
  const range = `Send a length from ${formatWelcomeDuration(WELCOME_CATCHUP_MIN_MS)} to ${formatWelcomeDuration(WELCOME_CATCHUP_MAX_MS)}. For example, 90 seconds or 2 minutes.`;
  const match = UNIT.exec(text.trim());
  if (!match?.[1] || !match[2]) {
    return {
      ok: false,
      message: `Send a number and a unit, for example 90 seconds or 2 minutes. ${range}`,
    };
  }
  const amount = Number(match[1]);
  const ms = match[2].toLowerCase().startsWith("m") ? amount * 60_000 : amount * 1_000;
  if (!welcomeCatchupInRange(ms)) return { ok: false, message: range };
  return { ok: true, ms };
}

/**
 * Activity catch-up interval.
 * A saved menu value wins, then `CHAT_POLL_INTERVAL_MS`, then `activity.poll_interval_ms`.
 * With no saved menu value, the env var and the YAML default keep their previous order.
 */
export function resolveWelcomeCatchup(input: {
  envMs?: number;
  savedMs?: number;
  yamlMs: number;
}): WelcomeCatchupResolved {
  const yamlMs =
    Number.isFinite(input.yamlMs) && input.yamlMs >= 1
      ? Math.floor(input.yamlMs)
      : DEFAULT_ACTIVITY_CONFIG.poll_interval_ms;
  const envMs = envWelcomeCatchupMs(input.envMs);
  const savedMs = input.savedMs !== undefined && welcomeCatchupInRange(input.savedMs) ? input.savedMs : undefined;
  if (savedMs !== undefined) {
    return {
      appliedMs: savedMs,
      source: "menu",
      savedMs,
      ...(envMs !== undefined ? { envMs } : {}),
      yamlMs,
    };
  }
  if (envMs !== undefined) {
    return { appliedMs: envMs, source: "env", envMs, yamlMs };
  }
  return { appliedMs: yamlMs, source: "yaml", yamlMs };
}

/**
 * Interval passed to the chat poller.
 * With Activity on, this is the welcome catch-up (menu, then env, then YAML).
 * With Activity off, the menu value is not the running poll: the env var, or
 * the regular interval, is.
 */
export function selectChatPollInterval(input: {
  activityOn: boolean;
  envMs?: number;
  savedMs?: number;
  yamlMs: number;
  primaryMs: number;
}): number {
  const envMs = envWelcomeCatchupMs(input.envMs);
  if (!input.activityOn) return envMs ?? input.primaryMs;
  return resolveWelcomeCatchup({
    envMs,
    savedMs: input.savedMs,
    yamlMs: input.yamlMs,
  }).appliedMs;
}

export function welcomeCatchupEffect(input: {
  activityOn: boolean;
  pollerReady: boolean;
}): WelcomeCatchupEffect {
  if (!input.activityOn || !input.pollerReady) return "inactive";
  return "live";
}

/**
 * Apply `ms` to the running poller when Activity is on.
 * The caller passes the interval that should run: the menu value, or the
 * env/YAML fallback after the menu value is cleared.
 */
export function commitWelcomeCatchup(
  poller: { setIntervalMs(ms: number, lockIdle?: boolean): void } | undefined,
  ms: number,
  input: { activityOn: boolean },
): WelcomeCatchupEffect {
  const effect = welcomeCatchupEffect({
    activityOn: input.activityOn,
    pollerReady: poller !== undefined,
  });
  if (effect === "live" && poller) poller.setIntervalMs(ms, true);
  return effect;
}

export function describeWelcomeCatchup(input: {
  yamlMs: number;
  envMs?: number;
  savedMs?: number;
  activityOn: boolean;
}): string {
  const resolved = resolveWelcomeCatchup(input);
  const lines = [
    "Welcome check",
    "If the live Activity stream misses a join, this is how long the bot waits before the catch-up poll reads it and sends the welcome.",
  ];
  if (!input.activityOn) {
    if (resolved.source === "menu") {
      lines.push(`Saved interval: ${formatWelcomeDuration(resolved.appliedMs)} (saved in this menu).`);
    } else if (resolved.source === "env") {
      lines.push(
        `Interval when Activity is on: ${formatWelcomeDuration(resolved.appliedMs)} from CHAT_POLL_INTERVAL_MS.`,
      );
    } else {
      lines.push(`Saved interval: ${formatWelcomeDuration(resolved.yamlMs)} (the YAML default).`);
    }
    lines.push(
      "Activity is off, so this backup check is not the poll that is running. Joins are read on the regular chat poll.",
      "After Activity is turned on, restart once. The interval above is then used on the next check.",
    );
    if (resolved.envMs !== undefined && resolved.source === "menu") {
      lines.push(
        `CHAT_POLL_INTERVAL_MS is ${formatWelcomeDuration(resolved.envMs)}. It is not used while a menu value is saved.`,
      );
    }
  } else if (resolved.source === "menu") {
    lines.push(
      `Running every ${formatWelcomeDuration(resolved.appliedMs)}, set from this menu.`,
      "A new value is used on the next check. A rate-limit wait already in progress is left alone. A restart is not required.",
    );
    if (resolved.envMs !== undefined) {
      lines.push(
        `CHAT_POLL_INTERVAL_MS is ${formatWelcomeDuration(resolved.envMs)}. It is not the interval that runs while a menu value is saved. Use default returns to it.`,
      );
    }
  } else if (resolved.source === "env") {
    lines.push(
      `Running every ${formatWelcomeDuration(resolved.appliedMs)} from CHAT_POLL_INTERVAL_MS.`,
      "No menu value is saved, so that variable is the interval. A value you save here is used on the next check. Use default returns to this variable.",
    );
  } else {
    lines.push(
      `Running every ${formatWelcomeDuration(resolved.appliedMs)}, the YAML default (activity.poll_interval_ms).`,
      "A new value is used on the next check. A rate-limit wait already in progress is left alone. A restart is not required.",
    );
  }
  lines.push(
    `YAML default: ${formatWelcomeDuration(resolved.yamlMs)}.`,
    `You can set ${formatWelcomeDuration(WELCOME_CATCHUP_MIN_MS)} to ${formatWelcomeDuration(WELCOME_CATCHUP_MAX_MS)}.`,
    "Shorter than that reads every group's events too often. Longer leaves a missed welcome waiting too long. There is no off switch.",
  );
  return lines.join("\n");
}

export function confirmWelcomeCatchup(
  action: "set" | "clear",
  ms: number,
  effect: WelcomeCatchupEffect,
  yamlMs: number,
  envMs?: number,
): string {
  const label = formatWelcomeDuration(ms);
  const yamlLabel = formatWelcomeDuration(yamlMs);
  const envApplied = envWelcomeCatchupMs(envMs);
  if (action === "clear") {
    if (effect === "live") {
      if (envApplied !== undefined) {
        return `Cleared the saved interval. The next check uses CHAT_POLL_INTERVAL_MS (every ${formatWelcomeDuration(envApplied)}).`;
      }
      return `Back to the YAML default (${yamlLabel}). The next check uses it.`;
    }
    if (envApplied !== undefined) {
      return `Cleared the saved interval. CHAT_POLL_INTERVAL_MS (every ${formatWelcomeDuration(envApplied)}) is used when Activity is on, after a restart.`;
    }
    return `Cleared the saved interval. The YAML default is ${yamlLabel}. It is used when Activity is on, after a restart.`;
  }
  if (effect === "live") {
    const running = `Catch-up is ${label}. The next check uses it.`;
    return envApplied !== undefined ? `${running} CHAT_POLL_INTERVAL_MS is not running.` : running;
  }
  return `Saved ${label}. Activity is off, so this starts after Activity is turned on and the bot restarts.`;
}

/** Preset labels on the welcome screen, in menu order. */
export const WELCOME_PRESET_LABELS = [
  "30 seconds",
  "1 minute",
  "2 minutes",
  "5 minutes",
  "10 minutes",
  "15 minutes",
] as const;

export type WelcomePresetLabel = (typeof WELCOME_PRESET_LABELS)[number];
/** `default` is no saved menu value. `custom` is a saved length that is not a preset. */
export type WelcomeMenuSelection = WelcomePresetLabel | "custom" | "default";

const PRESET_LABELS = new Set<string>(WELCOME_PRESET_LABELS);

/**
 * Which welcome button matches the saved menu value described on the screen.
 * Undefined when `description` is not the welcome screen.
 * The mark follows the saved choice. With no saved choice, Use default is marked,
 * including when `CHAT_POLL_INTERVAL_MS` is the interval.
 */
export function welcomeMenuSelection(description: string): WelcomeMenuSelection | undefined {
  const saved =
    /Saved menu value: ([^.]+)\./.exec(description)?.[1] ??
    /Running every ([^,]+), set from this menu\./.exec(description)?.[1] ??
    /Saved interval: ([^(]+?) \(saved in this menu\)\./.exec(description)?.[1];
  if (saved) {
    const label = saved.trim();
    if (PRESET_LABELS.has(label)) return label as WelcomePresetLabel;
    return "custom";
  }
  const screen =
    description.includes("YAML default") ||
    description.includes("CHAT_POLL_INTERVAL_MS") ||
    description.includes("Activity is off");
  return screen ? "default" : undefined;
}

/** Shown under a saved choice, next to the existing Back button. */
export const WELCOME_BACK_PROMPT = "Tap Back to leave this screen.";

/** Shown on the custom-length prompt, next to Cancel. */
export const WELCOME_CANCEL_PROMPT = "Tap Cancel to go back.";

/**
 * Callback toast. Telegram keeps 200 characters; the client sends 180.
 * The screen still shows the full confirmation and the back prompt when this is shortened.
 */
export function welcomeChoicePopup(confirmation: string): string {
  const combined = `${confirmation} ${WELCOME_BACK_PROMPT}`;
  if (combined.length <= 180) return combined;
  return confirmation.slice(0, 180);
}

export function welcomeCustomPopup(): string {
  return `Send a custom length. ${WELCOME_CANCEL_PROMPT}`;
}
