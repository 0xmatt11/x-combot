import http2 from "node:http2";
import { Readable } from "node:stream";

/** Stream flow-control window. The default 64KiB stalls a paused reader. */
const ACTIVITY_STREAM_WINDOW = 1024 * 1024;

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
}

/**
 * `GET /2/activity/stream` on a private HTTP/2 session.
 *
 * Node's global `fetch` (undici) multiplexes every `api.x.com` call onto one
 * HTTP/2 connection. A long-lived stream on that session can stall its
 * flow-control window: blank keepalive DATA frames still arrive, so a
 * byte-level watchdog stays fresh, but `chat.received` sits in the server
 * buffer until some other request on the same connection flushes it. That
 * session is also the steady main-thread CPU: nghttp2 keeps spinning on the
 * wedged stream while no chat events are delivered. Polls and sends stay on
 * undici. This socket is a new TLS session every connect, and `destroy()`
 * drops it so a reconnect cannot land on the wedged one.
 */
export function openDedicatedActivityStream(
  options: DedicatedActivityStreamOptions,
): Promise<Response> {
  const url = new URL("/2/activity/stream", options.origin);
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
