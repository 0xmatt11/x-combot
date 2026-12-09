import type { Database } from "better-sqlite3";
import { dayKey, zonedParts } from "../time.js";
import { textHash } from "./updater.js";
import { controlSetting, putControlSetting } from "./schema.js";
import type { AlertGate, AlertSeverity } from "./policy.js";
import { outboundText } from "./policy.js";
import { planStreamAlert, type StreamAlertMemory, type StreamSignal } from "./stream-alert.js";

export interface MonitorDeps {
  now(): number;
  timeZone: string;
  morningHour: number;
  morningEnabled: boolean;
  noEventMs: number;
  lastEventAt(): number | undefined;
  /** Absent when this process cannot see the activity stream. */
  stream?(): StreamSignal | undefined;
  /** Kept across ticks so one outage sends one alert. */
  streamAlert?: StreamAlertMemory;
  keyFailures(): number | undefined;
  /** Process-local. A restart starts at -1 so the first failure in the new process still alerts. */
  keyBaseline: { count: number };
  notice(): string;
  history(): { fingerprint: string; text: string; severity: AlertSeverity }[];
  report(): string;
  gate: AlertGate;
  send(text: string): Promise<boolean>;
  db: Database;
}

/** Pushes the alerts that the chat process can see. Each kind is deduped. */
export async function monitorTick(deps: MonitorDeps): Promise<void> {
  await events(deps);
  await keys(deps);
  await notice(deps);
  await history(deps);
  await morning(deps);
}

async function events(deps: MonitorDeps): Promise<void> {
  const memory = deps.streamAlert ?? { alerted: false };
  const planned = planStreamAlert({
    now: deps.now(),
    thresholdMs: deps.noEventMs,
    signal: deps.stream?.(),
    lastEventAt: deps.lastEventAt(),
    hold: deps.gate.blocks("normal"),
    memory,
  });
  if (!planned.text) {
    assignStreamAlert(memory, planned.memory);
    return;
  }
  const ok = await deps.send(outboundText(planned.text));
  if (!ok) {
    assignStreamAlert(memory, { alerted: memory.alerted, unhealthySince: planned.memory.unhealthySince });
    return;
  }
  assignStreamAlert(memory, planned.memory);
}

function assignStreamAlert(target: StreamAlertMemory, next: StreamAlertMemory): void {
  target.alerted = next.alerted;
  if (next.unhealthySince === undefined) delete target.unhealthySince;
  else target.unhealthySince = next.unhealthySince;
}

async function keys(deps: MonitorDeps): Promise<void> {
  const failed = deps.keyFailures();
  if (failed === undefined || failed <= 0) return;
  if (deps.keyBaseline.count === failed) return;
  const handled = await emit(deps, "public-keys", "public_keys fetches are failing.", "critical");
  if (handled) deps.keyBaseline.count = failed;
}

async function notice(deps: MonitorDeps): Promise<void> {
  const line = outboundText(deps.notice()).slice(0, 300);
  const hash = line ? textHash(line) : "";
  const previous = controlSetting(deps.db, "notice_hash") ?? "";
  if (hash === previous) return;
  if (!line) {
    putControlSetting(deps.db, "notice_hash", hash);
    return;
  }
  const handled = await emit(deps, `notice:${hash}`, `Reboot notice: ${line}`, "critical");
  if (handled) putControlSetting(deps.db, "notice_hash", hash);
}

async function history(deps: MonitorDeps): Promise<void> {
  const rows = deps.history();
  const latest = rows[0]?.fingerprint ?? "";
  const seen = controlSetting(deps.db, "update_history");
  if (seen === undefined) {
    putControlSetting(deps.db, "update_history", latest);
    return;
  }
  if (!latest || latest === seen) return;
  const fresh = rows.find((row) => row.fingerprint === latest);
  if (!fresh) return;
  const handled = await emit(deps, `update:${latest}`, fresh.text, fresh.severity);
  if (handled) putControlSetting(deps.db, "update_history", latest);
}

async function morning(deps: MonitorDeps): Promise<void> {
  if (!deps.morningEnabled) return;
  const parts = zonedParts(deps.now(), deps.timeZone);
  if (parts.hour !== deps.morningHour) return;
  const day = dayKey(deps.now(), deps.timeZone);
  if (controlSetting(deps.db, "morning_day") === day) return;
  const decision = deps.gate.decide(`morning:${day}`, "normal", true);
  if (decision === "muted") return;
  if (decision === "deduped") return;
  const ok = await deps.send(outboundText(deps.report()));
  if (!ok) return;
  deps.gate.commit(`morning:${day}`);
  putControlSetting(deps.db, "morning_day", day);
}

async function emit(
  deps: MonitorDeps,
  key: string,
  text: string,
  severity: AlertSeverity,
): Promise<boolean> {
  const decision = deps.gate.decide(key, severity);
  if (decision !== "send") return true;
  const ok = await deps.send(outboundText(text));
  if (ok) deps.gate.commit(key);
  return ok;
}
