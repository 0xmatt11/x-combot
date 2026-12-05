import http2 from "node:http2";
import { Readable } from "node:stream";

/** Stream flow-control window. The reader does not pause on handlers, so this stays large. */
const ACTIVITY_STREAM_WINDOW = 1024 * 1024;
/** Replayed on every connect. `processed_events` and sequence ids drop duplicates. */
export const ACTIVITY_STREAM_BACKFILL_MINUTES = 2;

export interface DedicatedActivityStreamOptions {
  token: string;
  signal: AbortSignal;
  /**
   * Origin only, for example `https://api.x.com` or `http://127.0.0.1:9`.
   * One `http2.connect` per call. The session is destroyed when the body
   * ends, errors, or `signal` aborts. It is never reused and never shared
   * with the process-wide fetch client.
   */
  origin: string;
  /**
   * Minutes of replay to request. Default `ACTIVITY_STREAM_BACKFILL_MINUTES`.
   * 0 omits the parameter. X returns 400 for apps not authorized to use it.
   */
  backfillMinutes?: number;
}

/**
 * `GET /2/activity/stream` on a private HTTP/2 session.
 *
 * The session is not shared with polls and sends. That isolation is not what
 * was freezing the process. Measured on 2026-11-29: the Activity socket was
 * healthy, and the main thread sat at 100% CPU inside chat-xdk 0.5.0
 * `decryptEvents`, which verifies every signing key it is given. While that
 * ran, the process could not read bytes already delivered, so replies were
 * minutes late. Decrypt now runs on a worker. `backfill_minutes` asks X for
 * a short replay on each connect; the engine drops events already stored in
 * `processed_events` or already handled by sequence id.
 */
export function openDedicatedActivityStream(
  options: DedicatedActivityStreamOptions,
): Promise<Response> {
  const url = new URL("/2/activity/stream", options.origin);
  const backfill = options.backfillMinutes ?? ACTIVITY_STREAM_BACKFILL_MINUTES;
  if (backfill > 0) url.searchParams.set("backfill_minutes", String(backfill));
  const client = http2.connect(url.origin, {
    settings: { initialWindowSize: ACTIVITY_STREAM_WINDOW },
  });
  try {
    client.setLocalWindowSize(ACTIVITY_STREAM_WINDOW);
  } catch {
    // The session may already be gone if connect failed synchronously.
  }

  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    client.destroy();
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) {
        destroy();
        return;
      }
      settled = true;
      destroy();
      reject(error);
    };

    if (options.signal.aborted) {
      fail(abortError());
      return;
    }

    const onAbort = () => fail(abortError());
    options.signal.addEventListener("abort", onAbort, { once: true });
    client.once("error", (error: unknown) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });

    let req: http2.ClientHttp2Stream;
    try {
      req = client.request({
        ":method": "GET",
        ":path": `${url.pathname}${url.search}`,
        authorization: `Bearer ${options.token}`,
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // One stream per session. A second request would share the window we are
    // trying not to wedge. Listen before end() so a synchronous response is not missed.
    req.once("error", (error: unknown) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });

    req.once("response", (headers) => {
      if (settled) return;
      const status = statusOf(headers[":status"]);
      const webHeaders = headersToWeb(headers);
      if (status < 200 || status >= 300) {
        readErrorBody(req, (text) => {
          if (settled) return;
          settled = true;
          options.signal.removeEventListener("abort", onAbort);
          destroy();
          resolve(new Response(text, { status, headers: webHeaders }));
        });
        return;
      }

      settled = true;
      options.signal.removeEventListener("abort", onAbort);
      const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
      const response = new Response(body, { status, headers: webHeaders });
      const stop = () => destroy();
      req.once("close", stop);
      options.signal.addEventListener("abort", stop, { once: true });
      resolve(response);
    });
    req.end();
  });
}

function readErrorBody(req: http2.ClientHttp2Stream, done: (text: string) => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done(Buffer.concat(chunks).toString("utf8"));
  };
  req.on("data", (chunk: Buffer) => {
    if (size >= 2048) return;
    chunks.push(chunk);
    size += chunk.length;
  });
  req.once("end", finish);
  req.once("error", finish);
  req.once("close", finish);
}

function statusOf(value: unknown): number {
  const status = Number(value ?? 0);
  return Number.isFinite(status) ? status : 0;
}

function headersToWeb(headers: http2.IncomingHttpHeaders): Headers {
  const web = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (key.startsWith(":")) continue;
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) web.append(key, String(item));
    } else {
      web.set(key, String(value));
    }
  }
  return web;
}

function abortError(): Error {
  return new DOMException("The activity stream was aborted", "AbortError");
}
