import { redactLine } from "../redact.js";
import type { TelegramSender } from "../telegram.js";
import type { QuietHours } from "./quiet.js";

export type AlertSeverity = "critical" | "normal";
export type AlertDecision = "send" | "deduped" | "quiet" | "muted";

/** Map the existing ops alert sentences onto critical vs normal. */
export function severityForOpsText(text: string): AlertSeverity {
  if (/needs a new login/i.test(text)) return "critical";
  if (/^Backup failed/i.test(text)) return "critical";
  if (/^Disk is /i.test(text)) return "critical";
  if (/Watchdog is restarting/i.test(text)) return "critical";
  if (/public_keys/i.test(text)) return "critical";
  if (/^Update failed/i.test(text)) return "critical";
  if (/^Reboot notice/i.test(text)) return "critical";
  return "normal";
}

/** Secrets are removed before a line is logged or sent. Long digit ids are masked by the same helper. */
export function redactOutbound(text: string): string {
  return redactLine(text).replace(/\r/g, "").trim();
}

export function outboundText(text: string): string {
  return clipOutbound(text, "head");
}

/**
 * Telegram messages stop at 3,500 characters. Status screens keep the start.
 * Log screens keep the end, where the newest lines and the console mode are.
 */
export function clipOutbound(text: string, mode: "head" | "tail", limit = 3500): string {
  const cleaned = redactOutbound(text);
  if (cleaned.length <= limit) return cleaned;
  if (mode === "head") return `${cleaned.slice(0, limit - 1)}…`;
  return fitTail(cleaned, limit);
}

/** Drop oldest lines until `body` and `footer` fit. The footer is the console mode line. */
export function fitNewestLines(body: string, footer: string, limit = 3000): string {
  const foot = redactOutbound(footer);
  const main = redactOutbound(body);
  if (!foot) return fitTail(main, limit);
  const gap = "\n\n";
  const room = limit - foot.length - gap.length;
  if (room < 40) return fitTail(`${main}${gap}${foot}`, limit);
  return `${fitTail(main, room)}${gap}${foot}`;
}

/** Keep a short lead (the action result) and the newest part of the body. */
export function composeKeptTail(lead: string | undefined, body: string, limit = 3500): string {
  const head = lead ? redactOutbound(lead) : "";
  const main = redactOutbound(body);
  if (!head) return fitTail(main, limit);
  const gap = "\n\n";
  const room = limit - head.length - gap.length;
  if (room < 80) return fitTail(`${head}${gap}${main}`, limit);
  return `${head}${gap}${fitTail(main, room)}`;
}

function fitTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit < 2) return "…";
  const slice = text.slice(text.length - (limit - 1));
  const newline = slice.indexOf("\n");
  const snapped = newline >= 0 && newline < slice.length - 1 ? slice.slice(newline + 1) : slice;
  const fitted = snapped === text ? text : `…\n${snapped}`;
  return fitted.length <= limit ? fitted : fitted.slice(fitted.length - limit);
}

export function formatAudit(action: string, detail?: string): string {
  const name = action.replace(/[^a-z0-9-]/gi, "").slice(0, 40) || "action";
  const extra = detail?.trim() ? ` ${detail.trim()}` : "";
  return outboundText(`control ${name}${extra}`);
}

/**
 * Dedupe plus quiet hours. A suppressed alert is remembered so it does not flush when quiet hours end.
 * Critical alerts ignore quiet hours. A mute blocks every severity.
 */
export class AlertGate {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly quiet: QuietHours,
    private readonly dedupeMs: number,
    private readonly now: () => number,
  ) {}

  decide(key: string, severity: AlertSeverity, ignoreQuiet = false): AlertDecision {
    const now = this.now();
    const gate = this.quiet.decision(now, severity, ignoreQuiet);
    if (gate !== "send") {
      this.last.set(key, now);
      return gate;
    }
    const previous = this.last.get(key);
    if (previous !== undefined && now - previous < this.dedupeMs) return "deduped";
    return "send";
  }

  commit(key: string): void {
    this.last.set(key, this.now());
  }

  clear(key: string): void {
    this.last.delete(key);
  }

  /** Quiet hours or mute. Does not stamp the dedupe clock. */
  blocks(severity: AlertSeverity): boolean {
    return this.quiet.decision(this.now(), severity) !== "send";
  }
}

/** Quiet hours and redaction in front of an existing sender. A suppressed alert counts as handled. */
export function wrapAlertSender(inner: TelegramSender, gate: AlertGate): TelegramSender {
  return {
    enabled: inner.enabled,
    async send(text: string): Promise<boolean> {
      if (!inner.enabled) return false;
      const clean = outboundText(text);
      const key = clean.slice(0, 180);
      const decision = gate.decide(key, severityForOpsText(clean));
      if (decision !== "send") return true;
      const ok = await inner.send(clean);
      if (ok) gate.commit(key);
      return ok;
    },
  };
}
