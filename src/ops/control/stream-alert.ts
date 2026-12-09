/**
 * One operator alert per activity-stream outage.
 * Quiet chats do not alert while the socket is connected and receiving keepalives.
 */

export interface StreamSignal {
  /** `connected` while the socket is up. `down` while it is disconnected or retrying. */
  state: "connected" | "down" | "starting" | "off" | "unknown";
  /** Last body byte, keepalive lines included. Omitted when that clock is not visible. */
  lastKeepaliveAt?: number;
  /** The stream reported a disconnect or error. */
  fault?: boolean;
}

export interface StreamAlertMemory {
  /** First tick of the current unhealthy condition. */
  unhealthySince?: number;
  /** The outage alert was sent. Recovery is due when the stream is healthy again. */
  alerted: boolean;
}

export interface StreamAlertPlan {
  memory: StreamAlertMemory;
  text?: string;
}

const OUTAGE = "X connection is down.";
const KEEPALIVE = "X connection has no keepalive.";
const RECOVERY = "X connection is back to normal.";

export function signalFromRuntime(label: string, lastKeepaliveAt: number | undefined): StreamSignal {
  if (label === "connected") {
    return {
      state: "connected",
      ...(lastKeepaliveAt !== undefined && Number.isFinite(lastKeepaliveAt) ? { lastKeepaliveAt } : {}),
    };
  }
  if (label === "down" || label === "degraded") return { state: "down", fault: true };
  if (label === "starting") return { state: "starting" };
  if (label === "off") return { state: "off" };
  return { state: "unknown" };
}

/** `thresholdMs <= 0` disables the alert. `hold` is quiet hours or mute. */
export function planStreamAlert(input: {
  now: number;
  thresholdMs: number;
  signal?: StreamSignal;
  lastEventAt?: number;
  hold: boolean;
  memory: StreamAlertMemory;
}): StreamAlertPlan {
  if (input.thresholdMs <= 0) {
    return { memory: { alerted: false } };
  }
  const problem = streamProblem(input);
  if (!problem) {
    if (input.memory.alerted && !input.hold) {
      return { memory: { alerted: false }, text: RECOVERY };
    }
    return { memory: { alerted: false } };
  }
  const since = input.memory.unhealthySince ?? input.now;
  const memory: StreamAlertMemory = { unhealthySince: since, alerted: input.memory.alerted };
  if (problem.wait && input.now - since < input.thresholdMs) return { memory };
  if (memory.alerted || input.hold) return { memory };
  return { memory: { unhealthySince: since, alerted: true }, text: problem.text };
}

function streamProblem(input: {
  now: number;
  thresholdMs: number;
  signal?: StreamSignal;
  lastEventAt?: number;
}): { text: string; wait: boolean } | undefined {
  const signal = input.signal;
  const state = signal?.state ?? "unknown";
  if (state === "connected") {
    const keepalive = signal?.lastKeepaliveAt;
    if (keepalive === undefined || !Number.isFinite(keepalive)) return undefined;
    if (input.now - keepalive >= input.thresholdMs) return { text: KEEPALIVE, wait: false };
    return undefined;
  }
  if (state === "down") return { text: OUTAGE, wait: true };
  const stale = input.lastEventAt !== undefined && input.now - input.lastEventAt >= input.thresholdMs;
  if (stale && signal?.fault) return { text: OUTAGE, wait: false };
  return undefined;
}
