import { drainEngineLlmRetries } from "./llm/chat-retry.js";
import { log } from "./log.js";
import { Store } from "./store.js";
import type { DmEvent } from "./types.js";
import { isGroupConversation, type XClient } from "./x/client.js";
import { ModerationEngine } from "./bot/engine.js";

const WATERMARK_KEY = "dm_events";

export class Poller {
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  /** Continues a DM page walk when the watermark was past this poll's page budget. */
  private catchup:
    | { watermark: string; token: string; events: DmEvent[] }
    | undefined;

  constructor(
    private readonly client: XClient,
    private readonly store: Store,
    private readonly engine: ModerationEngine,
    private readonly intervalMs: number,
    private readonly maxResults: number,
  ) {}

  start(): void {
    log.info(`Polling GET /2/dm_events every ${this.intervalMs}ms`);
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    let delayMs = this.intervalMs;
    try {
      await this.pollOnce();
      await drainEngineLlmRetries(this.engine);
    } catch (error) {
      log.error("Poll failed", error);
      delayMs = nextPollDelayMs(this.intervalMs, error);
    } finally {
      if (!this.stopped) {
        if (delayMs > this.intervalMs) {
          log.warn(`Next DM poll in ${delayMs}ms (API backoff)`);
        }
        this.timer = setTimeout(() => void this.tick(), delayMs);
      }
    }
  }

  async pollOnce(): Promise<void> {
    const watermark = this.store.getWatermark(WATERMARK_KEY);
    const listed = await this.listUntilWatermark(watermark);
    const newest = listed.events[0];

    if (!watermark) {
      if (newest) {
        this.store.setWatermark(WATERMARK_KEY, newest.id);
        log.info(
          `Seeded DM watermark at ${newest.id}; historical events will not be replayed.`,
        );
      } else {
        this.store.setWatermark(WATERMARK_KEY, "empty");
      }
      return;
    }

    if (!listed.found && listed.more) {
      log.warn(
        `DM watermark ${watermark} was not in the pages read this poll; leaving the cursor in place.`,
      );
      return;
    }

    const incoming = collectNewEvents(listed.events, watermark);
    let handledThrough: string | undefined;
    for (const event of incoming) {
      if (!event.conversationId || !isGroupConversation(event.conversationId)) {
        this.store.markProcessed(event.id, event.createdAt);
        handledThrough = event.id;
        continue;
      }
      try {
        await this.engine.processEvent(event);
        handledThrough = event.id;
      } catch (error) {
        log.error(`DM poll handler failed for event=${event.id}`, error);
        if (handledThrough) this.store.setWatermark(WATERMARK_KEY, handledThrough);
        throw error;
      }
    }

    if (newest) {
      this.store.setWatermark(WATERMARK_KEY, newest.id);
    }
  }

  private async listUntilWatermark(
    watermark: string | undefined,
  ): Promise<{ events: DmEvent[]; found: boolean; more: boolean }> {
    const saved = watermark && this.catchup?.watermark === watermark ? this.catchup : undefined;
    if (!saved) this.catchup = undefined;
    const events: DmEvent[] = saved ? [...saved.events] : [];
    let token = saved?.token;
    for (let page = 0; page < 8; page += 1) {
      const listed = await this.client.listDmEvents({
        maxResults: this.maxResults,
        paginationToken: token,
      });
      events.push(...listed.events);
      if (!watermark || watermark === "empty" || dmEventsReachWatermark(events, watermark)) {
        this.catchup = undefined;
        return { events, found: true, more: false };
      }
      token = listed.nextToken;
      if (!token) {
        this.catchup = undefined;
        return { events, found: false, more: false };
      }
    }
    if (watermark && token) this.catchup = { watermark, token, events };
    return { events, found: false, more: Boolean(token) };
  }
}

/**
 * Successful polls stay on `intervalMs`. A failure that carries `retryAfterMs`
 * (429 reset / Retry-After, or the 402 credits backoff) waits at least that long.
 */
export function nextPollDelayMs(intervalMs: number, error: unknown): number {
  const retryAfterMs = readRetryAfterMs(error);
  if (retryAfterMs === undefined) return intervalMs;
  return Math.max(intervalMs, retryAfterMs);
}

function readRetryAfterMs(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Classic `GET /2/dm_events` is a separate quota from Chat. When encrypted Chat
 * is active, skip classic DMs unless `DM_POLL=true`. An explicit `DM_POLL=false`
 * always skips, including when Chat is off. Chat is active for an allowlist, for
 * `CHAT_LISTEN=all`, or when a Chat identity exists and `CHAT_CONVERSATION_IDS`
 * is empty (every encrypted group).
 */
export function shouldPollClassicDms(options: {
  chatEnabled: boolean;
  dmPoll: boolean | undefined;
}): boolean {
  if (options.dmPoll !== undefined) return options.dmPoll;
  return !options.chatEnabled;
}

export function collectNewEvents(eventsNewestFirst: DmEvent[], watermarkId: string): DmEvent[] {
  const collected: DmEvent[] = [];
  let reached = watermarkId === "empty";
  for (const event of eventsNewestFirst) {
    if (dmEventAtOrBeforeWatermark(event.id, watermarkId)) {
      reached = true;
      break;
    }
    collected.push(event);
  }
  // A missing watermark must not turn the whole fetched window into "new".
  if (!reached) {
    if (
      /^\d+$/.test(watermarkId) &&
      collected.length > 0 &&
      collected.every((event) => /^\d+$/.test(event.id) && BigInt(event.id) > BigInt(watermarkId))
    ) {
      return collected.reverse();
    }
    return [];
  }
  return collected.reverse();
}

function dmEventsReachWatermark(events: readonly DmEvent[], watermarkId: string): boolean {
  return events.some((event) => dmEventAtOrBeforeWatermark(event.id, watermarkId));
}

function dmEventAtOrBeforeWatermark(eventId: string, watermarkId: string): boolean {
  if (eventId === watermarkId) return true;
  if (!/^\d+$/.test(eventId) || !/^\d+$/.test(watermarkId)) return false;
  try {
    return BigInt(eventId) <= BigInt(watermarkId);
  } catch {
    return false;
  }
}
