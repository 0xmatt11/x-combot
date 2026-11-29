import { log } from "../log.js";

/** No real Activity payload (keepalive bytes do not count) while chats are active. */
export const DEFAULT_STREAM_EVENT_STALE_MS = 3 * 60_000;
/**
 * A chat counts as active when the stream or the poll saw it inside this window.
 * Silence with no activity in the window is a quiet room, not a wedged stream.
 */
export const DEFAULT_STREAM_ACTIVE_WINDOW_MS = 15 * 60_000;
/** Drop the HTTP/2 session on this cadence even when keepalives are still arriving. */
export const DEFAULT_STREAM_RECYCLE_MS = 30 * 60_000;
/** A polled message younger than this may still be in flight on a healthy stream. */
export const DEFAULT_STREAM_MISS_GRACE_MS = 15_000;
/** One health line per this interval. `0` turns the line off. */
export const DEFAULT_STREAM_HEALTH_LOG_MS = 3 * 60_000;
/** How often the supervisor samples liveness. Short enough to notice a 3 minute stall. */
export const STREAM_LIVENESS_CHECK_MS = 15_000;

export interface StreamLivenessConfig {
  /** `0` disables the no-event reconnect. */
  eventStaleMs: number;
  activeWindowMs: number;
  /** `0` disables the proactive recycle. */
  recycleMs: number;
  missGraceMs: number;
  /** `0` disables the health line. */
  healthLogMs: number;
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

export type StreamReconnectKind = "event-stale" | "recycle" | "poll-miss";

export interface StreamLivenessDecision {
  action: "ok" | "reconnect";
  kind?: StreamReconnectKind;
  reason: string;
}

export function defaultStreamLivenessConfig(): StreamLivenessConfig {
  return {
    eventStaleMs: DEFAULT_STREAM_EVENT_STALE_MS,
    activeWindowMs: DEFAULT_STREAM_ACTIVE_WINDOW_MS,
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
    eventStaleMs: readWholeMs(env, "ACTIVITY_STREAM_EVENT_STALE_MS", DEFAULT_STREAM_EVENT_STALE_MS),
    activeWindowMs: readWholeMs(
      env,
      "ACTIVITY_STREAM_ACTIVE_WINDOW_MS",
      DEFAULT_STREAM_ACTIVE_WINDOW_MS,
    ),
    recycleMs: readWholeMs(env, "ACTIVITY_STREAM_RECYCLE_MS", DEFAULT_STREAM_RECYCLE_MS),
    missGraceMs: readWholeMs(env, "ACTIVITY_STREAM_MISS_GRACE_MS", DEFAULT_STREAM_MISS_GRACE_MS),
    healthLogMs: readWholeMs(env, "ACTIVITY_STREAM_HEALTH_LOG_MS", DEFAULT_STREAM_HEALTH_LOG_MS),
  };
  if (
    config.eventStaleMs > 0 &&
    config.activeWindowMs > 0 &&
    config.activeWindowMs < config.eventStaleMs
  ) {
    throw new Error(
      "ACTIVITY_STREAM_ACTIVE_WINDOW_MS must be 0 or at least ACTIVITY_STREAM_EVENT_STALE_MS",
    );
  }
  return config;
}

/**
 * Event liveness, separate from keepalive bytes.
 * A poll miss is proof the socket is stale. Otherwise a connected socket is
 * stale when chats were active recently and no payload has arrived, or when
 * the session has been up long enough to recycle.
 */
export function decideStreamLiveness(options: {
  now: number;
  state: StreamLivenessState;
  config: StreamLivenessConfig;
  /** The catch-up poll just handled a message this socket should have delivered. */
  pollMissed?: boolean;
  /**
   * An event-stale reconnect already ran and no newer payload has arrived.
   * Recycle and poll-miss still fire. This stops a quiet gap from reconnecting
   * on every check until the active window ends.
   */
  suppressEventStale?: boolean;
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
  if (!options.suppressEventStale && config.eventStaleMs > 0 && chatsAreActive(state, config, now)) {
    const anchor = Math.max(connectedAt, state.lastEventAt ?? 0);
    const silentFor = now - anchor;
    if (silentFor >= config.eventStaleMs) {
      return {
        action: "reconnect",
        kind: "event-stale",
        reason: `stream stale: no events for ${Math.round(silentFor / 1000)}s, reconnecting`,
      };
    }
  }
  if (config.recycleMs > 0 && now - connectedAt >= config.recycleMs) {
    return {
      action: "reconnect",
      kind: "recycle",
      reason: `stream stale: recycling connection after ${Math.round((now - connectedAt) / 1000)}s, reconnecting`,
    };
  }
  return { action: "ok", reason: "" };
}

function chatsAreActive(
  state: StreamLivenessState,
  config: StreamLivenessConfig,
  now: number,
): boolean {
  if (!(config.activeWindowMs > 0)) return false;
  const at = state.lastChatActivityAt;
  if (at === undefined || !Number.isFinite(at)) return false;
  const age = now - at;
  return age >= 0 && age <= config.activeWindowMs;
}

export function formatStreamHealth(state: StreamLivenessState, now: number): string {
  const seconds = (at: number | undefined) => {
    if (at === undefined || !Number.isFinite(at)) return "none";
    return `${Math.max(0, Math.round((now - at) / 1000))}s`;
  };
  const interval =
    state.lastPollIntervalMs === undefined || !Number.isFinite(state.lastPollIntervalMs)
      ? "none"
      : `${Math.max(0, Math.round(state.lastPollIntervalMs))}ms`;
  return `stream health: last event ${seconds(state.lastEventAt)}, last keepalive ${seconds(state.lastByteAt)}, last poll ${seconds(state.lastPollAt)}, poll interval ${interval}`;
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
 * Samples event liveness on a short interval. Poll misses reconnect from the
 * poller itself so they do not wait for this timer. One event-stale reconnect
 * is armed until a newer payload arrives; recycle is not suppressed.
 */
export function startStreamLivenessSupervisor(
  deps: StreamLivenessSupervisorDeps,
): { stop(): void } {
  const now = deps.now ?? (() => Date.now());
  const info = deps.logInfo ?? ((message: string) => log.info(message));
  const warn = deps.logWarn ?? ((message: string) => log.warn(message));
  let stopped = false;
  let eventStaleLatch: number | undefined;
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
    if (
      eventStaleLatch !== undefined &&
      state.lastEventAt !== undefined &&
      state.lastEventAt > eventStaleLatch
    ) {
      eventStaleLatch = undefined;
    }
    if (deps.config.healthLogMs > 0 && at - lastHealthAt >= deps.config.healthLogMs) {
      lastHealthAt = at;
      info(formatStreamHealth(state, at));
    }
    const decision = decideStreamLiveness({
      now: at,
      state,
      config: deps.config,
      suppressEventStale: eventStaleLatch !== undefined,
    });
    if (decision.action !== "reconnect") return;
    if (decision.kind === "event-stale") {
      eventStaleLatch = state.lastEventAt ?? state.connectedAt ?? at;
    }
    warn(decision.reason);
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
    },
  };
}
