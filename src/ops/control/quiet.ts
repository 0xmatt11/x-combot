import type { Database } from "better-sqlite3";
import { zonedParts, dayKey } from "../time.js";
import {
  controlSetting,
  deleteControlSetting,
  ensureControlSchema,
  putControlSetting,
} from "./schema.js";

/** `start === end` means quiet hours are off. A window may cross midnight. */
export function inQuietHours(hour: number, start: number, end: number): boolean {
  if (!Number.isInteger(hour) || !Number.isInteger(start) || !Number.isInteger(end)) return false;
  if (start < 0 || start > 23 || end < 0 || end > 23) return false;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/** Next calendar day in `timeZone`, at `hour` (within the first minute). */
export function untilTomorrow(nowMs: number, timeZone: string, hour: number): number {
  const today = dayKey(nowMs, timeZone);
  const target = ((hour % 24) + 24) % 24;
  for (let step = 1; step <= 48 * 60; step += 1) {
    const ms = nowMs + step * 60_000;
    if (dayKey(ms, timeZone) === today) continue;
    if (zonedParts(ms, timeZone).hour === target) return ms;
  }
  return nowMs + 24 * 60 * 60_000;
}

export type MuteChoice = "1h" | "4h" | "tomorrow";

export function muteDeadline(nowMs: number, choice: MuteChoice, timeZone: string, morningHour: number): number {
  if (choice === "1h") return nowMs + 60 * 60_000;
  if (choice === "4h") return nowMs + 4 * 60 * 60_000;
  return untilTomorrow(nowMs, timeZone, morningHour);
}

/**
 * Quiet hours and alert mutes. The first env pair is the default until the owner changes it.
 * Clearing quiet hours sticks across restarts.
 */
export class QuietHours {
  constructor(
    private readonly db: Database,
    private readonly timeZone: string,
    private readonly morningHour: number,
    private readonly envHours?: { start: number; end: number },
  ) {
    ensureControlSchema(db);
  }

  decision(nowMs: number, severity: "critical" | "normal", ignoreQuiet = false): "send" | "quiet" | "muted" {
    const mute = this.muteUntil();
    if (mute !== undefined && nowMs < mute) return "muted";
    if (ignoreQuiet || severity === "critical") return "send";
    const hours = this.hours();
    if (!hours) return "send";
    const hour = zonedParts(nowMs, this.timeZone).hour;
    return inQuietHours(hour, hours.start, hours.end) ? "quiet" : "send";
  }

  hours(): { start: number; end: number } | undefined {
    if (controlSetting(this.db, "quiet_off") === "1") return undefined;
    const storedStart = controlSetting(this.db, "quiet_start");
    const storedEnd = controlSetting(this.db, "quiet_end");
    if (storedStart !== undefined && storedEnd !== undefined) {
      const start = Number(storedStart);
      const end = Number(storedEnd);
      if (Number.isInteger(start) && Number.isInteger(end)) return { start, end };
    }
    return this.envHours;
  }

  setHours(start: number, end: number): void {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) {
      return;
    }
    deleteControlSetting(this.db, "quiet_off");
    putControlSetting(this.db, "quiet_start", String(start));
    putControlSetting(this.db, "quiet_end", String(end));
  }

  clearHours(): void {
    putControlSetting(this.db, "quiet_off", "1");
    deleteControlSetting(this.db, "quiet_start");
    deleteControlSetting(this.db, "quiet_end");
  }

  mute(choice: MuteChoice, nowMs: number): number {
    const until = muteDeadline(nowMs, choice, this.timeZone, this.morningHour);
    putControlSetting(this.db, "mute_until", String(until));
    return until;
  }

  clearMute(): void {
    deleteControlSetting(this.db, "mute_until");
  }

  muteUntil(): number | undefined {
    const raw = controlSetting(this.db, "mute_until");
    if (!raw || !/^\d+$/.test(raw)) return undefined;
    return Number(raw);
  }

  describe(nowMs: number): string {
    const hours = this.hours();
    const quiet = hours
      ? `Quiet hours ${pad(hours.start)}:00–${pad(hours.end)}:00 (${this.timeZone}). Only critical alerts are sent.`
      : "Quiet hours are off.";
    const mute = this.muteUntil();
    const muted = mute !== undefined && nowMs < mute ? `Alerts muted until ${new Date(mute).toISOString()}.` : "Alerts are not muted.";
    return `${quiet}\n${muted}`;
  }
}

function pad(hour: number): string {
  return String(hour).padStart(2, "0");
}
