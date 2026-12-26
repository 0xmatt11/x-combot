import { eventReplayKeys, leaveReplayKey, ModerationEngine } from "../bot/engine.js";
import { parseCommand, parseUnknownBang } from "../bot/parser.js";
import { HANG_HEARTBEAT_MS, HANG_WALL_JUMP_MS } from "../hang-watchdog.js";
import { drainEngineLlmRetries } from "../llm/chat-retry.js";
import { log } from "../log.js";
import { nextPollDelayMs } from "../poller.js";
import type { Store } from "../store.js";
import type { DmEvent } from "../types.js";
import { watermarkKey } from "./ids.js";
import { acceptsChatGroup, initialPollIds, type ChatListenPolicy, chatListenPolicy } from "./listen.js";
import type { ChatService } from "./service.js";
import {
  ChatConversationInaccessibleError,
  isConversationInaccessibleError,
} from "./inaccessible.js";

/** Backup inbox refresh while Activity is delivering new groups in realtime. */
export const CHAT_DISCOVERY_INTERVAL_MS = 10 * 60 * 1000;
/** Inbox refresh when Activity push is off, so a new group is not invisible for ten minutes. */
export const CHAT_DISCOVERY_INTERVAL_WITHOUT_ACTIVITY_MS = 60 * 1000;
/** First pass pages. Later refreshes fetch one page (recently updated conversations). */
export const CHAT_DISCOVERY_MAX_PAGES = 3;
export const CHAT_DISCOVERY_PAGE_SIZE = 50;
/**
 * Event reads per tick once more groups are known than this.
 * A small allowlist is still polled in full every tick.
 */
export const CHAT_POLLS_PER_TICK = 8;
/** Unauthorized groups still need a slow poll so `!auth` can arrive when Activity is off. */
export const UNAUTHORIZED_POLL_MS = 60_000;
/** Parallel history reads inside one tick. The tick itself never overlaps the next one. */
export const DEFAULT_CHAT_POLL_CONCURRENCY = 4;
export const MAX_CHAT_POLL_CONCURRENCY = 8;

/**
 * How many groups one tick reads at once. Unset is {@link DEFAULT_CHAT_POLL_CONCURRENCY}.
 * The cap keeps a catch-up pass from opening dozens of history calls together.
 */
export function loadChatPollConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHAT_POLL_CONCURRENCY?.trim();
  if (!raw) return DEFAULT_CHAT_POLL_CONCURRENCY;
  const message = `CHAT_POLL_CONCURRENCY must be a whole number from 1 to ${MAX_CHAT_POLL_CONCURRENCY}`;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(message);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_CHAT_POLL_CONCURRENCY) throw new Error(message);
  return parsed;
}

/**
 * Delay until the next tick so it starts `targetMs` after this tick started.
 * Work that already took longer than the target starts the next tick immediately.
 * A rate-limit backoff is not passed through here; that wait is added after the failure.
 */
export function nextChatPollWaitMs(elapsedMs: number, targetMs: number): number {
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const target = Number.isFinite(targetMs) && targetMs > 0 ? targetMs : 0;
  return Math.max(0, target - elapsed);
}
/** Wake catch-up answers commands newer than this. Older ones are marked handled. */
export const DEFAULT_CHAT_WAKE_COMMAND_MAX_AGE_MS = 30 * 60 * 1000;
/** History reads on a wake, most recently active group first. */
export const DEFAULT_CHAT_WAKE_MAX_GROUPS = 1;

export interface WakeCatchupCounts {
  answered: number;
  stale: number;
  alreadyHandled: number;
  groupsChecked: number;
  groupsDeferred: number;
}

const EMPTY_WAKE: WakeCatchupCounts = {
  answered: 0,
  stale: 0,
  alreadyHandled: 0,
  groupsChecked: 0,
  groupsDeferred: 0,
};

/**
 * One INFO line per wake. Counts only. The line never includes message text.
 * `backoff` means the history read was skipped because a 429/402 wait is still running.
 */
export function formatWakeCatchupLog(
  counts: WakeCatchupCounts,
  options?: { backoff?: boolean },
): string {
  const line =
    `Wake catch-up: answered ${counts.answered}, skipped stale ${counts.stale}, skipped already handled ${counts.alreadyHandled}, groups checked ${counts.groupsChecked}, groups deferred ${counts.groupsDeferred}`;
  return options?.backoff ? `${line}; rate-limit backoff active` : line;
}

export interface ChatPollerOptions {
  policy?: ChatListenPolicy;
  discoveryIntervalMs?: number;
  discoveryMaxPages?: number;
  maxPollsPerTick?: number;
  /**
   * Last tick outcome for `!status`. `ok` after a finished poll, `degraded`
   * when the tick is waiting out an API error. Does not add a request.
   */
  onPipeline?: (state: "ok" | "degraded", detail?: string) => void;
  /**
   * Commands older than this on a wake catch-up are marked handled and not
   * answered. Unset is 30 minutes. `0` skips every command with a past timestamp.
   */
  wakeCommandMaxAgeMs?: number;
  /** Clock for command age, backoff, and a timer that fires late after a VM pause. */
  now?: () => number;
  /**
   * History reads on a wake, most recently active group first.
   * Unset is 1. Groups past the cap stay on the normal poll rotation.
   */
  wakeMaxGroups?: number;
  /**
   * After a successful poll or wake catch-up, fetch one older history page.
   * Off in tests. Production turns it on with CHAT_HISTORY_ENABLED.
   */
  historyBackfill?: boolean;
  /**
   * Archive-only records every group this account can read. Unauthorized
   * groups stay on the normal poll interval. The posting bot still waits a
   * minute between polls of a group that has not sent `!auth`.
   */
  archiveOnly?: boolean;
  /**
   * After the transcript walk is idle, fetch one older events page and save
   * attachments that were stored before media backup. Off in tests.
   * Production turns it on with CHAT_MEDIA_BACKFILL_ENABLED.
   */
  mediaBackfill?: boolean;
  /**
   * History reads in flight during one normal tick. Wake catch-up stays serial
   * (it is one group by default). Unset is {@link DEFAULT_CHAT_POLL_CONCURRENCY}.
   */
  pollConcurrency?: number;
  /** Fires when a tick actually starts, including the gap since the previous start. */
  onPollTiming?: (timing: {
    startedAt: number;
    configuredMs: number;
    sincePreviousMs?: number;
  }) => void;
  /** Newest activity time for one tracked group, after it moves forward. */
  onChatActivity?: (atMs: number) => void;
  /**
   * Set when Activity push is on. A polled message this socket should already
   * have delivered calls `onMiss` once per tick.
   */
  streamDelivery?: ChatStreamDelivery;
}

export interface ChatStreamDelivery {
  /** Epoch ms when the current Activity socket connected. Unset while it is down. */
  connectedAt: () => number | undefined;
  /** Messages younger than this may still be in flight on a healthy stream. */
  missGraceMs: number;
  onMiss: () => void;
}

export class ChatPoller {
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ticking = false;
  /** A kick arrived while a normal poll was in flight. Run one wake when it finishes. */
  private wakeQueued = false;
  /** The in-flight tick is the wake catch-up. A second kick does not start another read. */
  private wakeInFlight = false;
  /** The watchdog kick landed during this wake, so it must not be counted again. */
  private kickDuringWake = false;
  /** `clock()` value when the scheduled timer is due. */
  private armedAt: number | undefined;
  /** History reads wait until this `clock()` value after a 429/402. */
  private backoffUntil = 0;
  /**
   * A timer that fired late already performed this resume's catch-up.
   * Ignore `kick()` until this `clock()` value so the watchdog does not read again.
   */
  private ignoreKickUntil = 0;
  private idleMs: number;
  private readonly policy: ChatListenPolicy;
  private readonly ids = new Set<string>();
  /** Conversations whose stored watermark was re-seeded because X_COMBOT_SKIP_BACKLOG=1. */
  private readonly backlogSkipped = new Set<string>();
  /** Activity events that decrypted but whose handler threw before a watermark existed. */
  private readonly activityRetries = new Map<string, Set<string>>();
  private readonly unauthorizedPolledAt = new Map<string, number>();
  private readonly pending = new Set<string>();
  private cursor = 0;
  private readonly discoveryIntervalMs: number;
  private readonly discoveryMaxPages: number;
  private readonly maxPollsPerTick: number;
  private nextDiscoveryAt = 0;
  private inboxListed = false;
  private discoveryDisabled = false;
  private readonly onPipeline?: (state: "ok" | "degraded", detail?: string) => void;
  private readonly wakeCommandMaxAgeMs: number;
  private readonly wakeMaxGroups: number;
  private readonly clock: () => number;
  /** Latest Activity arrival or pulled event time, in epoch ms. Not persisted. */
  private readonly lastActiveAt = new Map<string, number>();
  private readonly historyBackfill: boolean;
  private readonly mediaBackfill: boolean;
  private readonly archiveOnly: boolean;
  private readonly pollConcurrency: number;
  private readonly onPollTiming?: ChatPollerOptions["onPollTiming"];
  private readonly onChatActivity?: (atMs: number) => void;
  private readonly streamDelivery?: ChatStreamDelivery;
  /** One stream-miss reconnect per tick, even when several messages were missed. */
  private streamMissLatched = false;
  /** `clock()` when the current tick started. */
  private lastPollStartedAt: number | undefined;
  /** The armed timer is a wake catch-up, not a normal poll. */
  private timerWake = false;
  /**
   * Earliest `clock()` for the next poll after a 429/402.
   * Set even when that retry is shorter than the configured interval, so a
   * shorter menu interval cannot start a request before the server's deadline.
   */
  private retryNotBeforeAt = 0;
  private intervalMs: number;
  private idleMaxMs: number;

  constructor(
    private readonly chat: ChatService,
    private readonly store: Store,
    private readonly engine: ModerationEngine,
    intervalMs: number,
    conversationIds: readonly string[],
    private readonly maxResults: number,
    idleMaxMs = intervalMs,
    options: ChatPollerOptions = {},
  ) {
    this.intervalMs = intervalMs;
    this.idleMaxMs = idleMaxMs;
    this.idleMs = intervalMs;
    this.policy =
      options.policy ?? chatListenPolicy({ mode: "allowlist", allowIds: conversationIds });
    for (const id of initialPollIds(this.policy, conversationIds)) this.ids.add(id);
    this.discoveryIntervalMs = options.discoveryIntervalMs ?? CHAT_DISCOVERY_INTERVAL_MS;
    this.discoveryMaxPages = options.discoveryMaxPages ?? CHAT_DISCOVERY_MAX_PAGES;
    this.maxPollsPerTick = options.maxPollsPerTick ?? CHAT_POLLS_PER_TICK;
    this.onPipeline = options.onPipeline;
    const maxAge = options.wakeCommandMaxAgeMs;
    this.wakeCommandMaxAgeMs =
      maxAge === undefined ? DEFAULT_CHAT_WAKE_COMMAND_MAX_AGE_MS : maxAge;
    this.wakeMaxGroups = options.wakeMaxGroups ?? DEFAULT_CHAT_WAKE_MAX_GROUPS;
    this.clock = options.now ?? (() => Date.now());
    this.historyBackfill = options.historyBackfill === true;
    this.mediaBackfill = options.mediaBackfill === true;
    this.archiveOnly = options.archiveOnly === true;
    const concurrency = options.pollConcurrency ?? DEFAULT_CHAT_POLL_CONCURRENCY;
    this.pollConcurrency = Math.min(
      MAX_CHAT_POLL_CONCURRENCY,
      Math.max(1, Math.floor(concurrency)),
    );
    this.onPollTiming = options.onPollTiming;
    this.onChatActivity = options.onChatActivity;
    this.streamDelivery = options.streamDelivery;
    if (this.historyBackfill) {
      for (const id of this.ids) this.engine.noteChatForHistory(id);
    }
  }

  get conversationIds(): readonly string[] {
    return [...this.ids];
  }

  /**
   * Change the start-to-start interval without restarting.
   * `lockIdle` keeps quiet polls on that same interval, which is how the
   * Activity welcome catch-up runs. A waiting timer moves to the new interval
   * measured from the last tick. A 429/402 backoff is left alone. A tick
   * already in flight uses the new interval when it schedules the next one.
   */
  setIntervalMs(ms: number, lockIdle = false): void {
    if (!Number.isFinite(ms) || ms < 1) return;
    const next = Math.floor(ms);
    this.intervalMs = next;
    if (lockIdle) {
      this.idleMaxMs = next;
      this.idleMs = next;
    } else if (this.idleMs < next) {
      this.idleMs = next;
    }
    this.rescheduleForInterval();
  }

  start(): void {
    const label =
      this.policy.mode === "all"
        ? this.ids.size > 0
          ? `${this.ids.size} known encrypted group(s), plus groups discovered from the inbox and Activity`
          : "encrypted groups discovered from the inbox and Activity"
        : [...this.ids].join(", ") || "(none)";
    log.info(
      `Polling GET /2/chat/conversations/:id/events for ${label} every ${this.intervalMs}ms` +
        ` (start-to-start, concurrency ${this.pollConcurrency})` +
        (this.idleMaxMs > this.intervalMs ? ` (idle up to ${this.idleMaxMs}ms)` : ""),
    );
    if (this.policy.mode === "all") {
      log.info(
        "New encrypted Chat groups are tracked without CHAT_CONVERSATION_IDS. The first sight of a group seeds a watermark and does not replay history. The bot stays quiet in that chat until BOT_OWNER_ID sends !auth. Groups already watermarked when this rule was added stay authorized. If decrypt fails because this account joined before its public key was registered, run `npm run chat:rotate -- <g…id> --confirm`.",
      );
    }
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.wakeQueued = false;
    this.kickDuringWake = false;
    this.ignoreKickUntil = 0;
    this.clearTimer();
  }

  /**
   * History reads for the most recently active tracked groups, right away.
   * The cap is `CHAT_WAKE_MAX_GROUPS` (default 1). Used after a VM resume or a
   * dead Activity socket. A 429/402 backoff still in effect skips the read and
   * does not add a retry. A timer that already fired late for this resume is
   * the catch-up; this does not read again.
   */
  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.wakeInFlight) {
      this.kickDuringWake = true;
      return Promise.resolve();
    }
    if (this.clock() < this.ignoreKickUntil) return Promise.resolve();
    if (this.backoffActive()) {
      log.info(
        formatWakeCatchupLog(
          { ...EMPTY_WAKE, groupsDeferred: this.ids.size },
          { backoff: true },
        ),
      );
      return Promise.resolve();
    }
    if (this.ticking) {
      this.wakeQueued = true;
      return Promise.resolve();
    }
    this.clearTimer();
    return this.tick({ wake: true });
  }

  /**
   * Activity saw a group. Track it for catch-up polls.
   * `eventId` seeds the watermark when decrypt already succeeded, so older
   * history is not replayed and anything newer can still be polled.
   */
  observeFromActivity(conversationId: string, eventId?: string): void {
    if (!acceptsChatGroup(this.policy, conversationId)) return;
    this.noteActive(conversationId);
    this.noteConversation(conversationId, "activity");
    if (!eventId) return;
    const key = watermarkKey(conversationId);
    if (this.store.getWatermark(key)) return;
    this.activityRetries.delete(conversationId);
    this.store.setWatermark(key, eventId);
    log.info(
      `Seeded Chat watermark for ${conversationId} at ${eventId} from Activity; older messages will not be replayed. This chat stays quiet until the owner sends !auth.`,
    );
  }

  /** Remember an Activity event whose handler failed before the watermark was seeded. */
  noteActivityRetry(conversationId: string, event: DmEvent): void {
    if (!acceptsChatGroup(this.policy, conversationId)) return;
    if (this.store.getWatermark(watermarkKey(conversationId))) return;
    const ids = this.activityRetries.get(conversationId) ?? new Set<string>();
    for (const key of eventReplayKeys(event)) ids.add(key);
    ids.add(event.id);
    this.activityRetries.set(conversationId, ids);
  }

  async tick(options?: { wake?: boolean }): Promise<void> {
    if (this.stopped || this.ticking) return;
    const dueAt = this.armedAt;
    this.armedAt = undefined;
    const startedAt = this.clock();
    const previousStart = this.lastPollStartedAt;
    this.lastPollStartedAt = startedAt;
    const sincePrevious = previousStart === undefined ? undefined : startedAt - previousStart;
    if (sincePrevious !== undefined) {
      log.info(
        `Chat poll interval ${Math.max(0, Math.round(sincePrevious))}ms (configured ${this.intervalMs}ms)`,
      );
    }
    this.onPollTiming?.({
      startedAt,
      configuredMs: this.intervalMs,
      ...(sincePrevious === undefined ? {} : { sincePreviousMs: sincePrevious }),
    });
    const late = dueAt !== undefined && startedAt - dueAt > HANG_WALL_JUMP_MS;
    const wake = options?.wake === true || late;
    this.ticking = true;
    this.wakeInFlight = wake;
    let delayMs = this.intervalMs;
    let reason: "backoff" | "idle" | undefined;
    /** A 429/402 wait is measured from the failure, even when the pass already used part of the interval. */
    let notBeforeMs = 0;
    try {
      const result = await this.pollOnce({ wake });
      await drainEngineLlmRetries(this.engine);
      // Wake catch-up uses the same history route. Backfill waits until that
      // read has succeeded, and a kick already queued for this tick goes first.
      const deferForWake = this.wakeQueued && !wake;
      if (this.historyBackfill && !deferForWake && !this.backoffActive()) {
        const walkedHistory = await this.engine.backfillChatHistory(this.clock());
        if (!walkedHistory && this.mediaBackfill) {
          await this.engine.backfillChatMedia(this.clock());
        }
      } else if (this.mediaBackfill && !deferForWake && !this.backoffActive()) {
        await this.engine.backfillChatMedia(this.clock());
      }
      if (result.sawNew || result.seeded) {
        this.idleMs = this.intervalMs;
      } else {
        this.idleMs = nextChatIdleDelayMs(this.idleMs, this.intervalMs, this.idleMaxMs);
      }
      delayMs = this.idleMs;
      if (delayMs > this.intervalMs) reason = "idle";
      this.backoffUntil = 0;
      this.onPipeline?.("ok");
    } catch (error) {
      log.error("Chat poll failed", error);
      this.idleMs = this.intervalMs;
      delayMs = nextPollDelayMs(this.intervalMs, error);
      notBeforeMs = retryAfterMs(error);
      if (delayMs > this.intervalMs) {
        reason = "backoff";
        this.backoffUntil = this.clock() + delayMs;
      } else {
        this.backoffUntil = 0;
      }
      this.onPipeline?.(
        "degraded",
        reason === "backoff" ? `backoff ${Math.max(1, Math.ceil(delayMs / 1000))}s` : "poll failed",
      );
    } finally {
      this.ticking = false;
      const sawKick = this.kickDuringWake;
      this.kickDuringWake = false;
      this.wakeInFlight = false;
      if (late && !sawKick) this.ignoreKickUntil = this.clock() + HANG_HEARTBEAT_MS;
      const queued = this.wakeQueued && reason !== "backoff" && !wake;
      this.wakeQueued = false;
      if (!this.stopped) {
        const waitMs = queued
          ? 0
          : Math.max(nextChatPollWaitMs(this.clock() - startedAt, delayMs), notBeforeMs);
        this.retryNotBeforeAt = notBeforeMs > 0 ? this.clock() + notBeforeMs : 0;
        if (reason === "backoff") {
          log.warn(`Next Chat poll in ${waitMs}ms (API backoff)`);
        } else if (reason === "idle") {
          log.warn(`Next Chat poll in ${waitMs}ms (idle; no new events)`);
        }
        this.schedule(waitMs, queued);
      }
    }
  }

  async pollOnce(options?: { wake?: boolean }): Promise<{ sawNew: boolean; seeded: boolean }> {
    const wake = options?.wake === true;
    this.streamMissLatched = false;
    const counts: WakeCatchupCounts = {
      answered: 0,
      stale: 0,
      alreadyHandled: 0,
      groupsChecked: 0,
      groupsDeferred: 0,
    };
    try {
      if (!wake) await this.maybeDiscover();
      let sawNew = false;
      let seeded = false;
      const ids = wake ? this.idsForWake(counts) : this.idsForThisTick();
      if (wake) {
        for (const conversationId of ids) {
          counts.groupsChecked += 1;
          counts.groupsDeferred = this.ids.size - counts.groupsChecked;
          try {
            const outcome = await this.pollConversation(conversationId, counts);
            if (outcome.sawNew) sawNew = true;
            if (outcome.seeded) seeded = true;
          } catch (error) {
            if (isApiBackoff(error)) {
              this.deferUntried(ids.slice(counts.groupsChecked), counts);
              throw error;
            }
            if (
              error instanceof ChatConversationInaccessibleError ||
              isConversationInaccessibleError(error)
            ) {
              continue;
            }
            log.error(`Chat poll failed for ${conversationId}`, error);
          }
        }
      } else {
        const outcome = await this.pollConversations(ids);
        sawNew = outcome.sawNew;
        seeded = outcome.seeded;
      }
      return { sawNew, seeded };
    } finally {
      if (wake) log.info(formatWakeCatchupLog(counts));
    }
  }

  private noteConversation(conversationId: string, source: "activity" | "inbox" = "inbox"): boolean {
    if (!acceptsChatGroup(this.policy, conversationId)) return false;
    const known = this.ids.has(conversationId);
    // The inbox keeps listing a group this account has left. Clearing the skip
    // on every refresh made the 6h backoff a discovery-interval retry.
    // Activity, or the first time we see the id, still clears it.
    if (source === "activity" || !known) {
      this.chat.clearConversationInaccessible?.(conversationId);
    }
    if (this.ids.has(conversationId)) return false;
    this.ids.add(conversationId);
    this.pending.add(conversationId);
    if (this.historyBackfill) this.engine.noteChatForHistory(conversationId);
    log.info(
      `Tracking encrypted Chat group ${conversationId}. First sight seeds a watermark and does not replay older messages. Commands stay off until the owner sends !auth, unless this group was already authorized.`,
    );
    return true;
  }

  private noteActive(conversationId: string, atMs?: number): void {
    const stamp = atMs ?? this.clock();
    if (!Number.isFinite(stamp)) return;
    const prev = this.lastActiveAt.get(conversationId);
    if (prev === undefined || stamp > prev) {
      this.lastActiveAt.set(conversationId, stamp);
      this.onChatActivity?.(stamp);
    }
  }

  /** Most recently active first. Ties keep conversation-id order. No id is special-cased. */
  private pollableIds(): string[] {
    const now = this.clock();
    return [...this.ids].filter((id) => {
      if (this.chat.isConversationInaccessible?.(id)) return false;
      if (this.archiveOnly || this.store.isChatAuthorized(id)) return true;
      const last = this.unauthorizedPolledAt.get(id);
      return last === undefined || now - last >= UNAUTHORIZED_POLL_MS;
    });
  }

  private idsForWake(counts: WakeCatchupCounts): string[] {
    const ranked = orderGroupsByRecency(this.pollableIds(), this.lastActiveAt);
    const selected = ranked.slice(0, Math.min(this.wakeMaxGroups, ranked.length));
    for (const id of ranked.slice(selected.length)) this.pending.add(id);
    counts.groupsDeferred = ranked.length - selected.length;
    return selected;
  }

  /**
   * Groups not read because a 429/402 stopped the wake go back to the normal
   * rotation, ahead of groups already past the cap, so the next tick continues
   * in recency order.
   */
  private deferUntried(untried: readonly string[], counts: WakeCatchupCounts): void {
    const already = [...this.pending];
    this.pending.clear();
    for (const id of untried) this.pending.add(id);
    for (const id of already) this.pending.add(id);
    counts.groupsDeferred = this.ids.size - counts.groupsChecked;
  }

  private idsForThisTick(): string[] {
    const pollable = this.pollableIds();
    if (this.policy.mode === "allowlist" || pollable.length <= this.maxPollsPerTick) {
      this.pending.clear();
      return pollable;
    }
    const pending = [...this.pending].filter((id) => pollable.includes(id));
    this.pending.clear();
    const fresh = pending.slice(0, this.maxPollsPerTick);
    for (const id of pending.slice(this.maxPollsPerTick)) this.pending.add(id);
    const rest = pollable.filter((id) => !fresh.includes(id) && !this.pending.has(id));
    const room = this.maxPollsPerTick - fresh.length;
    if (room <= 0 || rest.length === 0) return fresh;
    const batch = [...fresh];
    const count = Math.min(room, rest.length);
    for (let i = 0; i < count; i += 1) {
      const id = rest[(this.cursor + i) % rest.length];
      if (id) batch.push(id);
    }
    this.cursor = rest.length === 0 ? 0 : (this.cursor + count) % rest.length;
    return batch;
  }

  /**
   * Normal ticks read several groups at once. A 429/402 stops new reads; calls
   * already in flight finish, then the tick applies the usual backoff. The
   * next tick does not start until this one returns.
   */
  private async pollConversations(
    ids: readonly string[],
  ): Promise<{ sawNew: boolean; seeded: boolean }> {
    let sawNew = false;
    let seeded = false;
    let backoff: unknown;
    let cursor = 0;
    const limit = Math.min(this.pollConcurrency, ids.length);
    if (limit <= 0) return { sawNew, seeded };
    const worker = async () => {
      while (backoff === undefined) {
        const index = cursor;
        cursor += 1;
        if (index >= ids.length) return;
        const conversationId = ids[index];
        if (!conversationId) return;
        try {
          if (!this.store.isChatAuthorized(conversationId)) {
            this.unauthorizedPolledAt.set(conversationId, this.clock());
          }
          const outcome = await this.pollConversation(conversationId);
          if (outcome.sawNew) sawNew = true;
          if (outcome.seeded) seeded = true;
        } catch (error) {
          if (isApiBackoff(error)) {
            backoff = error;
            return;
          }
          if (
            error instanceof ChatConversationInaccessibleError ||
            isConversationInaccessibleError(error)
          ) {
            continue;
          }
          log.error(`Chat poll failed for ${conversationId}`, error);
        }
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
    if (backoff) throw backoff;
    return { sawNew, seeded };
  }

  private async maybeDiscover(): Promise<void> {
    if (this.policy.mode !== "all" || this.discoveryDisabled) return;
    if (this.clock() < this.nextDiscoveryAt) return;
    const pageBudget = this.inboxListed ? 1 : this.discoveryMaxPages;
    let token: string | undefined;
    let added = 0;
    try {
      for (let page = 0; page < pageBudget; page += 1) {
        const listed = await this.chat.listInboxGroupIds({
          maxResults: CHAT_DISCOVERY_PAGE_SIZE,
          paginationToken: token,
        });
        if (!listed.supported) {
          this.discoveryDisabled = true;
          log.info(
            "This Chat client cannot list the inbox. New encrypted groups are picked up from Activity and from groups already watermarked.",
          );
          return;
        }
        for (const id of listed.ids) {
          if (this.noteConversation(id)) added += 1;
        }
        token = listed.nextToken;
        if (!token) break;
      }
      const capped = !this.inboxListed && Boolean(token);
      this.inboxListed = true;
      this.nextDiscoveryAt = this.clock() + this.discoveryIntervalMs;
      if (added > 0) {
        log.info(`Chat inbox discovery added ${added} encrypted group(s).`);
      }
      if (capped) {
        log.info(
          `Chat inbox discovery stopped after ${pageBudget} page(s) so the inbox list is not walked in one burst. Further groups arrive from Activity or a later refresh.`,
        );
      }
    } catch (error) {
      const status = errorStatus(error);
      if (status === 404 || status === 410) {
        this.discoveryDisabled = true;
        log.warn(
          "GET /2/chat/conversations is unavailable. New encrypted groups are picked up from Activity chat.received instead.",
        );
        return;
      }
      const wait = Math.max(this.discoveryIntervalMs, nextPollDelayMs(this.discoveryIntervalMs, error));
      this.nextDiscoveryAt = this.clock() + wait;
      if (isApiBackoff(error)) {
        log.warn(`Chat inbox discovery was rate limited. Next attempt in ${wait}ms.`, error);
        throw error;
      }
      log.warn(
        `Chat inbox discovery failed; groups already known are still polled. Next inbox attempt in ${wait}ms.`,
        error,
      );
    }
  }

  private backoffActive(): boolean {
    return this.clock() < this.backoffUntil;
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.armedAt = undefined;
    this.timerWake = false;
  }

  private schedule(delayMs: number, wake = false): void {
    this.clearTimer();
    this.timerWake = wake;
    this.armedAt = this.clock() + delayMs;
    this.timer = setTimeout(() => {
      void this.tick(wake ? { wake: true } : undefined);
    }, delayMs);
  }

  /**
   * Move a normal waiting timer. A backoff wait stays where it is.
   * A 429/402 deadline that was shorter than the old interval is kept, so the
   * next request does not start before the server's retry time.
   */
  private rescheduleForInterval(): void {
    if (this.stopped || this.ticking || this.timer === undefined) return;
    if (this.backoffActive()) return;
    if (this.lastPollStartedAt === undefined) return;
    const wake = this.timerWake;
    const elapsed = Math.max(0, this.clock() - this.lastPollStartedAt);
    const target = Math.max(this.intervalMs, this.idleMs);
    const intervalWait = Math.max(0, target - elapsed);
    const retryWait = Math.max(0, this.retryNotBeforeAt - this.clock());
    this.schedule(Math.max(intervalWait, retryWait), wake);
  }

  private async pollConversation(
    conversationId: string,
    wakeCounts?: WakeCatchupCounts,
  ): Promise<{ sawNew: boolean; seeded: boolean }> {
    const key = watermarkKey(conversationId);
    const watermark = this.store.getWatermark(key);
    // X_COMBOT_SKIP_BACKLOG=1 re-seeds each stored watermark at the newest
    // message on the first poll of this process. A stale database does not
    // replay the messages in between. Unset, the watermark is unchanged.
    if (watermark && process.env.X_COMBOT_SKIP_BACKLOG === "1" && !this.backlogSkipped.has(conversationId)) {
      const seed = await this.chat.pullNew(conversationId, undefined, this.maxResults);
      this.store.setWatermark(key, seed.newestId ?? "empty");
      this.backlogSkipped.add(conversationId);
      log.info(
        `Skip-backlog: re-seeded Chat watermark for ${conversationId} from ${watermark} to ${seed.newestId ?? "empty"}; messages in between are not replayed.`,
      );
      return { sawNew: false, seeded: true };
    }
    const pending = this.activityRetries.get(conversationId);
    const pullWatermark = !watermark && pending && pending.size > 0 ? "empty" : watermark;
    const pulled = await this.chat.pullNew(conversationId, pullWatermark, this.maxResults);
    for (const event of pulled.events) {
      this.noteActive(conversationId, eventTimeMs(event));
    }
    if (!watermark && !(pending && pending.size > 0)) {
      this.store.setWatermark(key, pulled.newestId ?? "empty");
      log.info(
        pulled.newestId
          ? `Seeded Chat watermark for ${conversationId} at ${pulled.newestId}; historical messages will not be replayed. This chat stays quiet until the owner sends !auth.`
          : `Seeded empty Chat watermark for ${conversationId}. This chat stays quiet until the owner sends !auth.`,
      );
      return { sawNew: false, seeded: true };
    }
    let handledThrough: string | undefined;
    let failed = false;
    let handlerError: unknown;
    const events = !watermark && pending
      ? pulled.events.filter((event) => eventMatchesRetry(event, pending))
      : pulled.events;
    for (const event of events) {
      this.recordStreamMiss(event);
      try {
        if (!wakeCounts) {
          await this.engine.processEvent(event);
        } else {
          const disposition = wakeCommandDisposition(
            this.store,
            event,
            this.clock(),
            this.wakeCommandMaxAgeMs,
          );
          if (disposition === "stale") {
            markEventHandled(this.store, event);
            wakeCounts.stale += 1;
          } else {
            const actions = await this.engine.processEvent(event);
            if (disposition === "handled") wakeCounts.alreadyHandled += 1;
            else if (disposition === "fresh" && actions.replies.length > 0) wakeCounts.answered += 1;
          }
        }
        handledThrough = event.rawSequenceId ?? event.sequenceId ?? event.id;
        if (pending) {
          for (const id of eventReplayKeys(event)) pending.delete(id);
          pending.delete(event.id);
        }
      } catch (error) {
        failed = true;
        handlerError = error;
        log.error(`Chat poll handler failed for ${conversationId} event=${event.id}`, error);
        break;
      }
    }
    if (!failed && pending && pending.size === 0) this.activityRetries.delete(conversationId);
    // Advance only through events that were handled or deliberately skipped.
    // A handler throw leaves the cursor before that event so the next poll retries it.
    if (!watermark) {
      if (!failed) {
        this.store.setWatermark(key, pulled.newestId ?? "empty");
        this.activityRetries.delete(conversationId);
      }
    } else if (!failed && pulled.watermarkId) {
      this.store.setWatermark(key, pulled.watermarkId);
    } else if (failed && handledThrough && decryptBoundaryAllows(events, handledThrough, pulled.watermarkId)) {
      // A handler throw stops the batch. Keep the cursor on the last event that finished,
      // but never past a ciphertext the service has not decrypted yet.
      this.store.setWatermark(key, handledThrough);
    }
    if (failed && handlerError !== undefined && isApiBackoff(handlerError)) throw handlerError;
    return { sawNew: events.length > 0, seeded: !watermark && !failed };
  }

  /**
   * A message newer than this socket, old enough that a healthy stream would
   * already have delivered it, and not already handled. One tick calls `onMiss`
   * once. The engine still dedupes by event id, sequence, and alias.
   */
  private recordStreamMiss(event: DmEvent): void {
    if (this.streamMissLatched) return;
    if (eventAlreadyHandled(this.store, event)) return;
    const delivery = this.streamDelivery;
    if (!delivery) return;
    const connectedAt = delivery.connectedAt();
    if (connectedAt === undefined || !Number.isFinite(connectedAt)) return;
    const created = eventTimeMs(event);
    if (created === undefined) return;
    const now = this.clock();
    if (now - created < delivery.missGraceMs) return;
    if (created < connectedAt) return;
    this.streamMissLatched = true;
    delivery.onMiss();
  }
}

/**
 * Quiet polls wait longer, up to `idleMaxMs`, so a large group does not
 * GET the same page every base interval. A poll that saw new events should
 * pass `active: true` (the poller resets to `intervalMs` instead).
 */
export function nextChatIdleDelayMs(currentMs: number, intervalMs: number, idleMaxMs: number): number {
  const cap = Math.max(intervalMs, idleMaxMs);
  const grown = Math.max(intervalMs, currentMs) * 2;
  return Math.min(cap, grown);
}

export { watermarkKey } from "./ids.js";

function orderGroupsByRecency(
  ids: readonly string[],
  lastActiveAt: ReadonlyMap<string, number>,
): string[] {
  return [...ids].sort((a, b) => {
    const diff = (lastActiveAt.get(b) ?? 0) - (lastActiveAt.get(a) ?? 0);
    if (diff !== 0) return diff;
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
}

function eventTimeMs(event: Pick<DmEvent, "createdAt">): number | undefined {
  if (!event.createdAt) return undefined;
  const at = Date.parse(event.createdAt);
  return Number.isFinite(at) ? at : undefined;
}

function isAnswerableCommand(text: string | undefined): boolean {
  return parseCommand(text) !== undefined || parseUnknownBang(text) !== undefined;
}

function commandIsStale(event: Pick<DmEvent, "text" | "createdAt">, nowMs: number, maxAgeMs: number): boolean {
  if (!isAnswerableCommand(event.text)) return false;
  if (!event.createdAt) return false;
  const at = Date.parse(event.createdAt);
  if (!Number.isFinite(at)) return false;
  return nowMs - at > maxAgeMs;
}

/** Same keys as `ModerationEngine.alreadyHandled`: event id, seq key, aliases, leave key, sequence index. */
function eventAlreadyHandled(store: Store, event: DmEvent): boolean {
  const keys = eventReplayKeys(event);
  const leaveKey = event.eventType === "ParticipantsLeave" ? leaveReplayKey(event) : undefined;
  return (
    keys.some((key) => store.hasProcessed(key)) ||
    (leaveKey ? store.hasProcessed(leaveKey) : false) ||
    (event.sequenceId
      ? store.hasProcessedChatSequence(event.conversationId, event.sequenceId, event.id)
      : false)
  );
}

function eventMatchesRetry(event: DmEvent, pending: ReadonlySet<string>): boolean {
  if (pending.has(event.id)) return true;
  return eventReplayKeys(event).some((key) => pending.has(key));
}

function eventCursorIds(event: DmEvent): string[] {
  return [event.rawSequenceId, event.sequenceId, event.id].filter((id): id is string => Boolean(id));
}

/** True when `handledThrough` is at or before the decrypt watermark in this batch. */
function decryptBoundaryAllows(
  events: readonly DmEvent[],
  handledThrough: string,
  decryptWatermark: string | undefined,
): boolean {
  if (!decryptWatermark) return false;
  const handledAt = events.findIndex((event) => eventCursorIds(event).includes(handledThrough));
  const decryptAt = events.findIndex((event) => eventCursorIds(event).includes(decryptWatermark));
  if (handledAt < 0) return false;
  if (decryptAt < 0) return handledThrough === decryptWatermark;
  return handledAt <= decryptAt;
}

function markEventHandled(store: Store, event: DmEvent): void {
  for (const key of eventReplayKeys(event)) store.markProcessed(key, event.createdAt);
  const leaveKey = event.eventType === "ParticipantsLeave" ? leaveReplayKey(event) : undefined;
  if (leaveKey) store.markProcessed(leaveKey, event.createdAt);
}

function wakeCommandDisposition(
  store: Store,
  event: DmEvent,
  nowMs: number,
  maxAgeMs: number,
): "stale" | "handled" | "fresh" | "other" {
  const command = isAnswerableCommand(event.text);
  if (eventAlreadyHandled(store, event)) return command ? "handled" : "other";
  if (commandIsStale(event, nowMs, maxAgeMs)) return "stale";
  return command ? "fresh" : "other";
}

function retryAfterMs(error: unknown): number {
  if (typeof error !== "object" || error === null) return 0;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function isApiBackoff(error: unknown): boolean {
  const status = errorStatus(error);
  return status === 429 || status === 402;
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}
