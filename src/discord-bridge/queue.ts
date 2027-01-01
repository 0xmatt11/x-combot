import { log } from "../log.js";

export interface RetryQueueOptions {
  maxSize?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface QueuedJob {
  name: string;
  run: () => Promise<void>;
  attempts: number;
  notBefore: number;
}

function retryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { retryAfter?: unknown; retryAfterMs?: unknown; status?: unknown };
  if (typeof record.retryAfterMs === "number" && record.retryAfterMs > 0) return record.retryAfterMs;
  if (typeof record.retryAfter === "number" && record.retryAfter > 0) {
    return record.retryAfter > 100 ? record.retryAfter : record.retryAfter * 1000;
  }
  return undefined;
}

/**
 * Small in-process retry queue. Failures stay inside the queue so a Discord
 * or X send error cannot take down x-combot.
 */
export class RetryQueue {
  private readonly maxSize: number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly jobs: QueuedJob[] = [];
  private pumping = false;
  private stopped = false;

  constructor(options: RetryQueueOptions = {}) {
    this.maxSize = options.maxSize ?? 50;
    this.maxAttempts = options.maxAttempts ?? 4;
    this.baseDelayMs = options.baseDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? 30_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.jobs.length;
  }

  enqueue(name: string, run: () => Promise<void>): boolean {
    if (this.stopped) return false;
    if (this.jobs.length >= this.maxSize) {
      log.warn(`Discord bridge dropped ${name}; retry queue is full.`);
      return false;
    }
    this.jobs.push({ name, run, attempts: 0, notBefore: this.now() });
    void this.pump();
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.jobs.length = 0;
  }

  async drain(): Promise<void> {
    while (this.pumping || this.jobs.length > 0) {
      await this.sleep(10);
      if (this.stopped) return;
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      while (!this.stopped && this.jobs.length > 0) {
        const job = this.jobs[0];
        if (!job) break;
        const wait = job.notBefore - this.now();
        if (wait > 0) await this.sleep(wait);
        if (this.stopped) return;
        this.jobs.shift();
        try {
          await job.run();
        } catch (error) {
          job.attempts += 1;
          if (job.attempts >= this.maxAttempts) {
            log.warn(`Discord bridge gave up on ${job.name}`, error);
            continue;
          }
          const limited = retryAfterMs(error);
          const backoff = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (job.attempts - 1));
          job.notBefore = this.now() + Math.max(backoff, limited ?? 0);
          this.jobs.push(job);
          log.warn(
            `Discord bridge will retry ${job.name} in ${job.notBefore - this.now()}ms (attempt ${job.attempts}/${this.maxAttempts})`,
          );
        }
      }
    } finally {
      this.pumping = false;
    }
  }
}
