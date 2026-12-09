import { redactLine } from "./redact.js";

/** Drop the log stamp and level so the same failure at two times counts once. */
export function errorGroupKey(raw: string): string {
  const stripped = raw
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/^(ERROR|WARN|INFO|DEBUG)\s+/i, "");
  return redactLine(stripped).replace(/\s+/g, " ").trim().slice(0, 120) || "error";
}
import type { TelegramSender } from "./telegram.js";

export interface AlertOptions {
  dedupeMs: number;
  errorThreshold: number;
  errorWindowMs: number;
  diskUsedPercent: number;
}

/**
 * Rate-limits and dedupes operator alerts.
 * Error text is redacted before it is counted, and the sent line does not include raw ids.
 */
export class OpsAlerts {
  private readonly lastSent = new Map<string, number>();
  private errors: { at: number; key: string }[] = [];
  /** True after a low-disk alert until usage falls back under the threshold. */
  private diskOpen = false;

  constructor(
    private readonly sender: TelegramSender,
    private readonly options: AlertOptions,
    private readonly now: () => number = Date.now,
  ) {}

  startup(): Promise<void> {
    return this.send("startup", "x-combot started.");
  }

  reauth(): Promise<void> {
    return this.send(
      "reauth",
      "x-combot needs a new login. It will wait instead of restarting.",
    );
  }

  recovered(): Promise<void> {
    return this.send("recovered", "x-combot is back online.");
  }

  /** Optional copy of a group recap. Digits that look like ids are removed first. */
  digestMirror(text: string): Promise<void> {
    const clean = redactLine(text).slice(0, 3_500);
    return this.send(`digest:${clean.slice(0, 48)}`, clean);
  }

  backupFailed(): Promise<void> {
    return this.send("backup", "Backup failed.");
  }

  selfHeal(): Promise<void> {
    return this.send("watchdog", "Watchdog is restarting the bot after a failed check.");
  }

  async disk(usedPercent: number): Promise<void> {
    if (usedPercent < this.options.diskUsedPercent) {
      this.diskOpen = false;
      return;
    }
    if (this.diskOpen) return;
    this.diskOpen = true;
    await this.send(
      "disk",
      `Disk is ${Math.round(usedPercent)}% full (threshold ${this.options.diskUsedPercent}%).`,
    );
  }

  async error(raw: string): Promise<void> {
    const key = errorGroupKey(raw);
    const now = this.now();
    this.errors.push({ at: now, key });
    const start = now - this.options.errorWindowMs;
    this.errors = this.errors.filter((row) => row.at >= start);
    const count = this.errors.filter((row) => row.key === key).length;
    if (count < this.options.errorThreshold) return;
    await this.send(`error:${key}`, `Repeated error (${count} in the window): ${key}`);
  }

  /** Test helper. */
  diskIsOpen(): boolean {
    return this.diskOpen;
  }

  private async send(key: string, text: string): Promise<void> {
    if (!this.sender.enabled) return;
    const now = this.now();
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < this.options.dedupeMs) return;
    const ok = await this.sender.send(text);
    if (ok) this.lastSent.set(key, now);
  }
}
