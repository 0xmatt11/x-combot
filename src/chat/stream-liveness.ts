import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { log } from "../log.js";

/**
 * No body bytes, keepalive lines included. A quiet room that still receives
 * keepalives is healthy. A socket that delivers nothing is not.
 */
export const DEFAULT_STREAM_BYTE_STALE_MS = 60_000;
/** Drop the HTTP/2 session on this cadence even when keepalives are still arriving. */
export const DEFAULT_STREAM_RECYCLE_MS = 30 * 60_000;
/** Warn when the event-loop delay histogram's p99 or max exceeds this. */
export const EVENT_LOOP_DELAY_WARN_MS = 2_000;
/** A polled message younger than this may still be in flight on a healthy stream. */
export const DEFAULT_STREAM_MISS_GRACE_MS = 15_000;
/** One health line per this interval. `0` turns the line off. */
export const DEFAULT_STREAM_HEALTH_LOG_MS = 3 * 60_000;
/** How often the supervisor samples liveness. Short enough to notice a 60s byte gap. */
export const STREAM_LIVENESS_CHECK_MS = 15_000;

export interface StreamLivenessConfig {
  /** `0` disables the no-byte reconnect. Keepalive bytes count. */
  byteStaleMs: number;
  /** `0` disables the proactive recycle. */
  recycleMs: number;
  missGraceMs: number;
  /** `0` disables the health line. */
  healthLogMs: number;
}

export interface EventLoopDelaySnapshot {
  p99Ms: number;
  maxMs: number;
}

export interface StreamLivenessState {
  /** Set when the current socket's response headers arrived. Cleared while reconnecting. */
  connectedAt?: number;
  /** Last JSON payload. Blank keepalive lines do not update this. */
  lastEventAt?: number;
  /** Last body byte, including a blank keepalive line. */
  lastByteAt?: number;
  /** When the latest Chat poll tick started. */
  lastPollAt?: number;
  /** Start-to-start gap of the latest Chat poll. */
  lastPollIntervalMs?: number;
  /** Newest chat activity seen by the stream or the poll. */
  lastChatActivityAt?: number;
}

export type StreamReconnectKind = "byte-stale" | "recycle" | "poll-miss";

export interface StreamLivenessDecision {
  action: "ok" | "reconnect";
  kind?: StreamReconnectKind;
  reason: string;
}

export function defaultStreamLivenessConfig(): StreamLivenessConfig {
  return {
    byteStaleMs: DEFAULT_STREAM_BYTE_STALE_MS,
    recycleMs: DEFAULT_STREAM_RECYCLE_MS,
    missGraceMs: DEFAULT_STREAM_MISS_GRACE_MS,
    healthLogMs: DEFAULT_STREAM_HEALTH_LOG_MS,
  };
}

function readWholeMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a whole number of milliseconds >= 0`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} must be a whole number of milliseconds >= 0`);
  }
  return parsed;
}

export function loadStreamLivenessConfig(
  env: NodeJS.ProcessEnv = process.env,
): StreamLivenessConfig {
  const config: StreamLivenessConfig = {
    byteStaleMs: readWholeMs(env, "ACTIVITY_STREAM_BYTE_STALE_MS", DEFAULT_STREAM_BYTE_STALE_MS),
    recycleMs: readWholeMs(env, "ACTIVITY_STREAM_RECYCLE_MS", DEFAULT_STREAM_RECYCLE_MS),
    missGraceMs: readWholeMs(env, "ACTIVITY_STREAM_MISS_GRACE_MS", DEFAULT_STREAM_MISS_GRACE_MS),
    healthLogMs: readWholeMs(env, "ACTIVITY_STREAM_HEALTH_LOG_MS", DEFAULT_STREAM_HEALTH_LOG_MS),
  };
  return config;
}

/**
 * Byte liveness, keepalive included.
 * A poll miss is proof the socket is stale. Otherwise a connected socket is
 * stale when no body byte has arrived, or when the session is due to recycle.
 * Quiet rooms that still receive keepalives stay up. There is no "chat was
 * active recently" gate.
 */
export function decideStreamLiveness(options: {
  now: number;
  state: StreamLivenessState;
  config: StreamLivenessConfig;
  /** The catch-up poll just handled a message this socket should have delivered. */
  pollMissed?: boolean;
  /**
   * A byte-stale reconnect already ran and no newer byte has arrived.
   * Recycle and poll-miss still fire. This stops one dead socket from
   * reconnecting on every check until bytes show up.
   */
  suppressByteStale?: boolean;
}): StreamLivenessDecision {
  if (options.pollMissed) {
    return {
      action: "reconnect",
      kind: "poll-miss",
      reason: "stream stale: poll found messages the stream never delivered, reconnecting",
    };
  }
  const connectedAt = options.state.connectedAt;
  if (connectedAt === undefined || !Number.isFinite(connectedAt)) {
    return { action: "ok", reason: "" };
  }
  const { now, state, config } = options;
  if (!options.suppressByteStale && config.byteStaleMs > 0) {
    const anchor = Math.max(connectedAt, state.lastByteAt ?? 0);
    const silentFor = now - anchor;
    if (silentFor >= config.byteStaleMs) {
      return {
        action: "reconnect",
        kind: "byte-stale",
        reason: `stream stale: no bytes for ${Math.round(silentFor / 1000)}s, reconnecting`,
      };
    }
  }
  if (config.recycleMs > 0 && now - connectedAt >= config.recycleMs) {
    return {
      action: "reconnect",
      kind: "recycle",
      reason: `stream recycle: planned reconnect after ${Math.round((now - connectedAt) / 1000)}s`,
    };
  }
  return { action: "ok", reason: "" };
}

export function readEventLoopDelay(histogram: IntervalHistogram): EventLoopDelaySnapshot {
  return {
    p99Ms: histogram.percentile(99) / 1e6,
    maxMs: histogram.max / 1e6,
  };
}

export function eventLoopDelayOver(
  snapshot: EventLoopDelaySnapshot,
  limitMs = EVENT_LOOP_DELAY_WARN_MS,
): boolean {
  return snapshot.p99Ms > limitMs || snapshot.maxMs > limitMs;
}

export function formatStreamHealth(
  state: StreamLivenessState,
  now: number,
  loop?: EventLoopDelaySnapshot,
): string {
  const seconds = (at: number | undefined) => {
    if (at === undefined || !Number.isFinite(at)) return "none";
    return `${Math.max(0, Math.round((now - at) / 1000))}s`;
  };
  const interval =
    state.lastPollIntervalMs === undefined || !Number.isFinite(state.lastPollIntervalMs)
      ? "none"
      : `${Math.max(0, Math.round(state.lastPollIntervalMs))}ms`;
  const base = `stream health: last event ${seconds(state.lastEventAt)}, last keepalive ${seconds(state.lastByteAt)}, last poll ${seconds(state.lastPollAt)}, poll interval ${interval}`;
  if (!loop) return base;
  const ms = (value: number) => `${Math.max(0, Math.round(value))}ms`;
  return `${base}, event loop p99 ${ms(loop.p99Ms)} max ${ms(loop.maxMs)}`;
}

export interface StreamLivenessSupervisorDeps {
  config: StreamLivenessConfig;
  now?: () => number;
  snapshot: () => StreamLivenessState;
  onReconnect: (decision: StreamLivenessDecision) => void;
  logInfo?: (message: string) => void;
  logWarn?: (message: string) => void;
}

/**
 * Samples byte liveness on a short interval. Poll misses reconnect from the
 * poller itself so they do not wait for this timer. One byte-stale reconnect
 * is armed until a newer byte arrives; recycle is not suppressed.
 * Event-loop delay is sampled on the same timer and included in the health line.
 */
export function startStreamLivenessSupervisor(
  deps: StreamLivenessSupervisorDeps,
): { stop(): void } {
  const now = deps.now ?? (() => Date.now());
  const info = deps.logInfo ?? ((message: string) => log.info(message));
  const warn = deps.logWarn ?? ((message: string) => log.warn(message));
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let stopped = false;
  let byteStaleLatch: number | undefined;
  let delayWarned = false;
  let lastHealthAt = now();

  const beat = () => {
    if (stopped) return;
    let state: StreamLivenessState;
    try {
      state = deps.snapshot();
    } catch (error) {
      warn(`stream health: snapshot failed (${error instanceof Error ? error.message : "error"})`);
      return;
    }
    const at = now();
    const loop = readEventLoopDelay(histogram);
    if (eventLoopDelayOver(loop)) {
      if (!delayWarned) {
        delayWarned = true;
        warn(
          `event loop delay p99 ${Math.round(loop.p99Ms)}ms max ${Math.round(loop.maxMs)}ms`,
        );
      }
    } else {
      delayWarned = false;
    }
    if (
      byteStaleLatch !== undefined &&
      state.lastByteAt !== undefined &&
      state.lastByteAt > byteStaleLatch
    ) {
      byteStaleLatch = undefined;
    }
    if (deps.config.healthLogMs > 0 && at - lastHealthAt >= deps.config.healthLogMs) {
      lastHealthAt = at;
      info(formatStreamHealth(state, at, loop));
      histogram.reset();
    }
    const decision = decideStreamLiveness({
      now: at,
      state,
      config: deps.config,
      suppressByteStale: byteStaleLatch !== undefined,
    });
    if (decision.action !== "reconnect") return;
    if (decision.kind === "byte-stale") {
      byteStaleLatch = state.lastByteAt ?? state.connectedAt ?? at;
    }
    if (decision.kind === "recycle") info(decision.reason);
    else warn(decision.reason);
    try {
      deps.onReconnect(decision);
    } catch (error) {
      warn(
        `stream stale: reconnect failed (${error instanceof Error ? error.message : "error"})`,
      );
    }
  };

  const timer = setInterval(beat, STREAM_LIVENESS_CHECK_MS);
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      histogram.disable();
    },
  };
}
