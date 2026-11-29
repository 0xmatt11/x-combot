import http2 from "node:http2";
import { afterEach, describe, expect, it } from "vitest";
import { openDedicatedActivityStream } from "../src/chat/activity-connection.js";
import { activityBackfillRejected, headerBackoffMs } from "../src/x/live-client.js";

interface Fixture {
  origin: string;
  sessions: http2.ServerHttp2Session[];
  paths: string[];
  close: () => Promise<void>;
}

async function startServer(): Promise<Fixture> {
  const sessions: http2.ServerHttp2Session[] = [];
  const paths: string[] = [];
  const server = http2.createServer();
  server.on("session", (session) => {
    sessions.push(session);
  });
  server.on("stream", (stream, headers) => {
    paths.push(String(headers[":path"] ?? ""));
    const authorization = headers.authorization;
    if (authorization === "Bearer limited") {
      stream.respond({ ":status": 429, "retry-after": "12" });
      stream.end("slow down");
      return;
    }
    if (authorization !== "Bearer stream-token") {
      stream.respond({ ":status": 401 });
      stream.end("nope");
      return;
    }
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.write("\n");
    stream.write(`${JSON.stringify({ data: { event_type: "chat.received" } })}\n`);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP/2 test server has no port");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    sessions,
    paths,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function readText(response: Response, bytes = 24): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < bytes) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    size += value.byteLength;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

function sessionClosed(session: http2.ServerHttp2Session): Promise<void> {
  if (session.closed || session.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    session.once("close", () => resolve());
  });
}

describe("dedicated Activity stream connection", () => {
  const closers: Array<() => Promise<void>> = [];
  const controllers: AbortController[] = [];

  afterEach(async () => {
    for (const controller of controllers) controller.abort();
    controllers.length = 0;
    for (const close of closers) await close();
    closers.length = 0;
  });

  it("opens a fresh session on reconnect and does not reuse the aborted one", async () => {
    const fixture = await startServer();
    closers.push(fixture.close);
    const first = new AbortController();
    controllers.push(first);
    const response = await openDedicatedActivityStream({
      token: "stream-token",
      signal: first.signal,
      origin: fixture.origin,
    });
    expect(response.status).toBe(200);
    expect(fixture.paths[0]).toContain("backfill_minutes=2");
    expect(await readText(response)).toContain("chat.received");
    expect(fixture.sessions).toHaveLength(1);
    const opened = fixture.sessions[0];
    if (!opened) throw new Error("missing session");
    first.abort();
    await sessionClosed(opened);
    expect(opened.closed || opened.destroyed).toBe(true);

    const second = new AbortController();
    controllers.push(second);
    const again = await openDedicatedActivityStream({
      token: "stream-token",
      signal: second.signal,
      origin: fixture.origin,
    });
    expect(again.status).toBe(200);
    expect(fixture.sessions).toHaveLength(2);
    expect(fixture.sessions[1] === opened).toBe(false);
    second.abort();
    const reopened = fixture.sessions[1];
    if (reopened) await sessionClosed(reopened);
  });

  it("returns a non-OK response and drops that session", async () => {
    const fixture = await startServer();
    closers.push(fixture.close);
    const controller = new AbortController();
    controllers.push(controller);
    const response = await openDedicatedActivityStream({
      token: "limited",
      signal: controller.signal,
      origin: fixture.origin,
    });
    expect(response.status).toBe(429);
    expect(await response.text()).toContain("slow down");
    expect(headerBackoffMs(response.headers, 0)).toBe(12_000);
    const session = fixture.sessions[0];
    if (!session) throw new Error("missing session");
    await sessionClosed(session);
    expect(session.closed || session.destroyed).toBe(true);
  });

  it("omits backfill_minutes when asked for 0", async () => {
    const fixture = await startServer();
    closers.push(fixture.close);
    const controller = new AbortController();
    controllers.push(controller);
    const response = await openDedicatedActivityStream({
      token: "stream-token",
      signal: controller.signal,
      origin: fixture.origin,
      backfillMinutes: 0,
    });
    expect(response.status).toBe(200);
    expect(fixture.paths[0]).not.toContain("backfill_minutes");
    controller.abort();
  });

  it("recognizes X's unauthorized backfill_minutes 400 body", () => {
    const body =
      '{"errors":[{"parameters":{"backfill_minutes":["2"]},"message":"Stream is not authorized to use backfill_minutes parameter"}],"title":"Invalid Request"}';
    expect(activityBackfillRejected(body)).toBe(true);
    expect(activityBackfillRejected('{"title":"Unauthorized"}')).toBe(false);
  });
});
