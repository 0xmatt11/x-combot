import { log } from "../log.js";
import { nextPollDelayMs } from "../poller.js";
import { takeActivityLines } from "./activity.js";

export interface ActivityStreamDeps {
  nextToken: () => Promise<string>;
  open: (token: string, signal: AbortSignal) => Promise<Response>;
  onEvent: (body: unknown) => Promise<void>;
  /** Connected vs retrying. Optional so a missing listener does not change the stream. */
  onState?: (state: "ok" | "degraded", detail: string) => void;
  /** Any body chunk, including a blank keepalive line. */
  onBytes?: () => void;
  /** Response headers arrived and the body is about to be read. */
  onConnected?: () => void;
  /** The current socket is being dropped. The loop opens at most one replacement. */
  onReconnecting?: () => void;
}

export interface ActivityStreamHandle {
  stop(): void;
  /** Drop the current socket and open a new one. Does not stop the loop. */
  reconnect(): void;
}

/**
 * Persistent `GET /2/activity/stream`. Reconnects with the same 429/402 backoff
 * as the pollers. Heartbeat blank lines are ignored.
 */
export function startActivityStream(deps: ActivityStreamDeps): ActivityStreamHandle {
  let stopped = false;
  let connection = new AbortController();

  const run = async () => {
    let backoffMs = 1_000;
    while (!stopped) {
      const signal = connection.signal;
      try {
        const token = await deps.nextToken();
        if (stopped) return;
        if (signal.aborted) continue;
        const response = await deps.open(token, signal);
        if (stopped || signal.aborted) {
          await discardResponse(response);
          if (stopped) return;
          log.warn("Activity stream closed for reconnect");
          continue;
        }
        backoffMs = 1_000;
        log.info("Connected to GET /2/activity/stream");
        deps.onState?.("ok", "stream");
        deps.onConnected?.();
        if (!response.body) {
          throw new Error("Activity stream returned no body");
        }
        await readActivityBody(response.body, deps.onEvent, {
          onBytes: deps.onBytes,
          signal,
        });
        if (stopped) return;
        if (signal.aborted) {
          log.warn("Activity stream closed for reconnect");
          continue;
        }
        log.warn("Activity stream ended; reconnecting");
        deps.onState?.("degraded", "reconnecting");
      } catch (error) {
        if (stopped) return;
        if (signal.aborted) {
          log.warn("Activity stream closed for reconnect");
          continue;
        }
        const waitMs = nextPollDelayMs(backoffMs, error);
        log.warn(`Activity stream disconnected; retry in ${waitMs}ms`);
        deps.onState?.("degraded", `retry ${Math.max(1, Math.ceil(waitMs / 1000))}s`);
        log.debug("Activity stream error", error);
        await sleep(waitMs, signal);
        if (stopped) return;
        if (signal.aborted) continue;
        backoffMs = Math.min(Math.max(waitMs, backoffMs) * 2, 5 * 60_000);
      }
    }
  };

  void run();
  return {
    stop() {
      stopped = true;
      connection.abort();
    },
    reconnect() {
      if (stopped) return;
      deps.onReconnecting?.();
      const previous = connection;
      connection = new AbortController();
      previous.abort();
    },
  };
}

export async function readActivityBody(
  body: ReadableStream<Uint8Array>,
  onEvent: (body: unknown) => Promise<void>,
  options?: { onBytes?: () => void; signal?: AbortSignal },
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let wakeRoom: (() => void) | undefined;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
    const notifyRoom = wakeRoom;
    wakeRoom = undefined;
    notifyRoom?.();
  };
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const queue: unknown[] = [];
    const queueLimit = 64;
    let reading = true;
    let wake: (() => void) | undefined;
    let room: (() => void) | undefined;
    const poke = () => {
      const notify = wake;
      wake = undefined;
      notify?.();
    };
    const consumer = (async () => {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          const notifyRoom = room;
          room = undefined;
          wakeRoom = undefined;
          notifyRoom?.();
          await dispatchParsed(next, onEvent);
          continue;
        }
        if (!reading) return;
        await new Promise<void>((resolve) => {
          if (queue.length > 0 || !reading) {
            resolve();
            return;
          }
          wake = resolve;
        });
      }
    })();
    const pushLine = (line: string) => {
      const parsed = parseActivityLine(line);
      if (parsed === undefined) return;
      queue.push(parsed);
      poke();
    };
    try {
      while (true) {
        if (options?.signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) options?.onBytes?.();
        buffer += decoder.decode(value, { stream: true });
        const taken = takeActivityLines(buffer);
        buffer = taken.rest;
        for (const line of taken.lines) {
          while (queue.length >= queueLimit) {
            if (options?.signal?.aborted) break;
            await new Promise<void>((resolve) => {
              room = resolve;
              wakeRoom = resolve;
            });
          }
          if (options?.signal?.aborted) break;
          pushLine(line);
        }
      }
      buffer += decoder.decode();
      const tail = buffer.trim();
      if (tail) pushLine(tail);
    } finally {
      reading = false;
      poke();
      await consumer;
    }
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // The abort path may already have released the reader.
    }
  }
}

function parseActivityLine(line: string): unknown | undefined {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    log.warn("Ignoring a non-JSON Activity stream line");
    return undefined;
  }
}

async function dispatchParsed(
  parsed: unknown,
  onEvent: (body: unknown) => Promise<void>,
): Promise<void> {
  try {
    await onEvent(parsed);
  } catch (error) {
    // Stay on the stream. Recoverable LLM asks are queued before this catch.
    log.error("Activity event handler failed", error);
  }
}

async function discardResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The socket is already gone.
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
