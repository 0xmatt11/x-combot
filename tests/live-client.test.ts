import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_FETCH_ATTEMPTS } from "../src/x/fetch-retry.js";
import {
  CHAT_MESSAGE_EVENT_FIELDS,
  CREDITS_DEPLETED_BACKOFF_MS,
  LiveXClient,
  chatMediaConversationId,
  dmMediaSpec,
  headerBackoffMs,
  normalizeClassicDmEvent,
  type ApiError,
} from "../src/x/live-client.js";

const NOW = new Date("2026-09-23T12:00:00.000Z");

function client(): LiveXClient {
  return new LiveXClient({
    tokens: {
      accessToken: "test-access-token",
      expiresAtMs: NOW.getTime() + 60 * 60 * 1000,
    },
  });
}

async function capture(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    return error as ApiError;
  }
  throw new Error("expected rejection");
}

describe("headerBackoffMs", () => {
  const now = NOW.getTime();

  it("reads x-rate-limit-reset as UTC epoch seconds", () => {
    const headers = new Headers({
      "x-rate-limit-reset": String(Math.floor(now / 1000) + 90),
    });
    expect(headerBackoffMs(headers, now)).toBe(90_000);
  });

  it("reads Retry-After delay-seconds", () => {
    expect(headerBackoffMs(new Headers({ "retry-after": "45" }), now)).toBe(45_000);
  });

  it("reads a Retry-After HTTP date", () => {
    const headers = new Headers({
      "retry-after": new Date(now + 75_000).toUTCString(),
    });
    expect(headerBackoffMs(headers, now)).toBe(75_000);
  });

  it("uses the longer of x-rate-limit-reset and Retry-After", () => {
    const headers = new Headers({
      "x-rate-limit-reset": String(Math.floor(now / 1000) + 30),
      "retry-after": "180",
    });
    expect(headerBackoffMs(headers, now)).toBe(180_000);

    const resetLonger = new Headers({
      "x-rate-limit-reset": String(Math.floor(now / 1000) + 200),
      "retry-after": "10",
    });
    expect(headerBackoffMs(resetLonger, now)).toBe(200_000);
  });

  it("returns undefined when neither header is usable", () => {
    expect(headerBackoffMs(new Headers(), now)).toBeUndefined();
    expect(headerBackoffMs(new Headers({ "x-rate-limit-reset": "nope" }), now)).toBeUndefined();
  });

  it("clamps an already-elapsed reset to a short minimum", () => {
    const headers = new Headers({
      "x-rate-limit-reset": String(Math.floor(now / 1000) - 10),
    });
    expect(headerBackoffMs(headers, now)).toBe(1_000);
  });
});

describe("classic DM events", () => {
  it("does not treat a referenced post as the author of a reply", () => {
    const event = normalizeClassicDmEvent(
      {
        id: "dm-1",
        event_type: "MessageCreate",
        dm_conversation_id: "1578398451921985538",
        sender_id: "u-owner",
        text: "/warn",
        referenced_tweets: [{ id: "1578868150510456833" }],
      },
      new Map([["u-owner", { id: "u-owner", username: "owner" }]]),
    );
    expect(event.text).toBe("/warn");
    expect(event.senderId).toBe("u-owner");
    expect(event.replyToSenderId).toBeUndefined();
  });
});

describe("LiveXClient 429 and 402", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("attaches retryAfterMs from x-rate-limit-reset on HTTP 429", async () => {
    const resetSec = Math.floor(NOW.getTime() / 1000) + 120;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("rate limited", {
          status: 429,
          headers: { "x-rate-limit-reset": String(resetSec) },
        }),
      ),
    );

    const error = await capture(client().listDmEvents({}));
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(120_000);
    expect(error.message).toContain("120000");
  });

  it("prefers the longer Retry-After over a shorter reset", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("", {
          status: 429,
          headers: {
            "x-rate-limit-reset": String(Math.floor(NOW.getTime() / 1000) + 20),
            "retry-after": "90",
          },
        }),
      ),
    );

    const error = await capture(client().listDmEvents({}));
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(90_000);
  });

  it("falls back to 15s when a 429 has no reset headers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 429 })));
    const error = await capture(client().listDmEvents({}));
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(15_000);
  });

  it("backs off several minutes on HTTP 402 even without Retry-After", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("credits depleted", { status: 402 })),
    );

    const error = await capture(client().listDmEvents({}));
    expect(error.status).toBe(402);
    expect(error.retryAfterMs).toBe(CREDITS_DEPLETED_BACKOFF_MS);
    expect(CREDITS_DEPLETED_BACKOFF_MS).toBeGreaterThanOrEqual(3 * 60 * 1000);
    expect(error.message).toMatch(/Credits depleted/i);
  });

  it("honors a Retry-After longer than the 402 floor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("", {
          status: 402,
          headers: { "retry-after": "600" },
        }),
      ),
    );

    const error = await capture(client().listDmEvents({}));
    expect(error.retryAfterMs).toBe(600_000);
  });

  it("requests Chat conversation events on /2/chat", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [], meta: { conversation_key_events: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await client().getChatConversationEvents("g2029561975647150382", { maxResults: 25 });
    const url = new URL(String((fetchMock.mock.calls as unknown[][])[0]?.[0]));
    expect(url.pathname).toBe("/2/chat/conversations/g2029561975647150382/events");
    expect(url.searchParams.get("max_results")).toBe("25");
    const fields = url.searchParams.get("chat_message_event.fields")?.split(",") ?? [];
    const allowed = [
      "id",
      "conversation_id",
      "conversation_token",
      "created_at",
      "encoded_event",
      "is_trusted",
      "previous_id",
      "sender_id",
      "message_event_signature",
    ];
    expect(fields).toEqual(CHAT_MESSAGE_EVENT_FIELDS.split(","));
    expect(fields.every((field) => allowed.includes(field))).toBe(true);
    expect(fields).toContain("created_at");
    expect(fields).toContain("encoded_event");
    expect(fields).not.toContain("created_at_msec");
    expect(fields).not.toContain("sequence_id");
  });

  it("lists the Chat inbox on GET /2/chat/conversations", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [], meta: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await client().listChatConversations({ maxResults: 50, paginationToken: "next" });
    const url = new URL(String((fetchMock.mock.calls as unknown[][])[0]?.[0]));
    expect(url.pathname).toBe("/2/chat/conversations");
    expect(url.searchParams.get("max_results")).toBe("50");
    expect(url.searchParams.get("pagination_token")).toBe("next");
  });

  it("does not attach retryAfterMs to other HTTP failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "nope" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const error = await capture(client().listDmEvents({}));
    expect(error.status).toBe(500);
    expect(error.retryAfterMs).toBeUndefined();
  });
});

describe("user timeline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads recent posts from GET /2/users/:id/tweets", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [{ id: "1", text: "hello timeline" }, { text: "  " }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(client().listRecentPosts("998877")).resolves.toEqual(["hello timeline"]);
    const url = new URL(String((fetchMock.mock.calls as unknown[][])[0]?.[0]));
    expect(url.pathname).toBe("/2/users/998877/tweets");
    expect(url.searchParams.get("max_results")).toBe("5");
    expect(url.searchParams.get("tweet.fields")).toBe("text");
    expect(url.searchParams.get("exclude")).toBe("retweets,replies");
  });
});

describe("DM image attach", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps gif uploads to dm_gif and still photos to dm_image", () => {
    expect(dmMediaSpec("image/gif").mediaCategory).toBe("dm_gif");
    expect(dmMediaSpec("image/jpeg").mediaCategory).toBe("dm_image");
    expect(dmMediaSpec("image/png; charset=binary").mediaType).toBe("image/png");
  });

  it("uploads dm_image then sends attachments.media_id", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        const path = String(url);
        if (path.endsWith("/2/media/upload/initialize")) {
          return new Response(JSON.stringify({ data: { id: "999" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (path.includes("/append") || path.includes("/finalize")) {
          return new Response("", { status: 200 });
        }
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: "1578", dm_event_id: "evt-9" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const live = new LiveXClient({
      tokens: {
        accessToken: "test-access-token",
        expiresAtMs: Date.now() + 60 * 60 * 1000,
      },
    });
    const result = await live.sendImage("1578398451921985538", {
      url: "https://i.redd.it/should-not-be-logged.jpg",
      bytes: Uint8Array.from([1, 2, 3, 4]),
      mimeType: "image/jpeg",
    });
    expect(result.dmEventId).toBe("evt-9");
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/2/media/upload/initialize",
      "/2/media/upload/999/append",
      "/2/media/upload/999/finalize",
      "/2/dm_conversations/1578398451921985538/messages",
    ]);
    const initBody = JSON.parse(String(calls[0]?.init.body));
    expect(initBody).toMatchObject({
      media_type: "image/jpeg",
      media_category: "dm_image",
      total_bytes: 4,
    });
    expect(calls[1]?.init.body).toBeInstanceOf(FormData);
    const message = JSON.parse(String(calls[3]?.init.body));
    expect(message).toEqual({
      attachments: [{ media_id: "999" }],
    });
    expect(message.text).toBeUndefined();
    expect(JSON.stringify(message)).not.toContain("18+");

    const tagged = await live.sendImage("1578398451921985538", {
      url: "https://i.redd.it/should-not-be-logged.jpg",
      bytes: Uint8Array.from([1, 2, 3, 4]),
      mimeType: "image/jpeg",
      caption: { text: "@alice", mention: { username: "alice", start: 0, end: 6 } },
    });
    expect(tagged.dmEventId).toBe("evt-9");
    const taggedBody = JSON.parse(String(calls.at(-1)?.init.body));
    expect(taggedBody).toEqual({
      text: "@alice",
      attachments: [{ media_id: "999" }],
    });
    expect(JSON.stringify(taggedBody)).not.toContain("18+");
    expect(String(calls[0]?.init.headers && (calls[0].init.headers as Record<string, string>).Authorization)).toBe(
      "Bearer test-access-token",
    );
    expect(calls.some((call) => call.url.includes("should-not-be-logged"))).toBe(false);
  });

  it("sends one media_id per message and stops the rest on 429", async () => {
    let mediaSeq = 0;
    let messages = 0;
    const messageBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const path = String(url);
        if (path.endsWith("/2/media/upload/initialize")) {
          mediaSeq += 1;
          return new Response(JSON.stringify({ data: { id: String(mediaSeq) } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (path.includes("/append") || path.includes("/finalize")) {
          return new Response("", { status: 200 });
        }
        messages += 1;
        messageBodies.push(JSON.parse(String(init?.body)));
        if (messages === 2) {
          return new Response("rate", { status: 429, headers: { "retry-after": "2" } });
        }
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: "1578", dm_event_id: `evt-${messages}` } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const live = new LiveXClient({
      tokens: { accessToken: "test-access-token", expiresAtMs: Date.now() + 60 * 60 * 1000 },
    });
    const result = await live.sendImages("1578398451921985538", [
      { url: "https://cdn.example/a.jpg", bytes: Uint8Array.from([1]), mimeType: "image/jpeg" },
      { url: "https://cdn.example/b.jpg", bytes: Uint8Array.from([2]), mimeType: "image/jpeg" },
      { url: "https://cdn.example/c.jpg", bytes: Uint8Array.from([3]), mimeType: "image/jpeg" },
    ]);
    expect(mediaSeq).toBe(3);
    expect(messages).toBe(2);
    expect(messageBodies).toEqual([
      { attachments: [{ media_id: "1" }] },
      { attachments: [{ media_id: "2" }] },
    ]);
    expect(result.messages).toHaveLength(1);
    expect(result.attached).toBe(1);
    expect(result.rateLimited?.retryAfterMs).toBe(2000);
    expect(JSON.stringify(messageBodies)).not.toContain("cdn.example");
  });

  it("stops later DM uploads when one upload returns 429, and still sends what uploaded", async () => {
    let inits = 0;
    let messages = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const path = String(url);
        if (path.endsWith("/2/media/upload/initialize")) {
          inits += 1;
          if (inits === 2) {
            return new Response("rate", { status: 429, headers: { "retry-after": "3" } });
          }
          return new Response(JSON.stringify({ data: { id: String(inits) } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (path.includes("/append") || path.includes("/finalize")) {
          return new Response("", { status: 200 });
        }
        messages += 1;
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: "1578", dm_event_id: "evt-1" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const live = new LiveXClient({
      tokens: { accessToken: "test-access-token", expiresAtMs: Date.now() + 60 * 60 * 1000 },
    });
    const result = await live.sendImages("1578398451921985538", [
      { url: "https://cdn.example/a.jpg", bytes: Uint8Array.from([1]), mimeType: "image/jpeg" },
      { url: "https://cdn.example/b.jpg", bytes: Uint8Array.from([2]), mimeType: "image/jpeg" },
      { url: "https://cdn.example/c.jpg", bytes: Uint8Array.from([3]), mimeType: "image/jpeg" },
    ]);
    expect(inits).toBe(2);
    expect(messages).toBe(1);
    expect(result.attached).toBe(1);
    expect(result.messages).toHaveLength(1);
    expect(result.rateLimited?.retryAfterMs).toBe(3000);
  });

  it("skips one failed DM upload and still sends the others", async () => {
    let inits = 0;
    const messageBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const path = String(url);
        if (path.endsWith("/2/media/upload/initialize")) {
          inits += 1;
          if (inits > 1 && inits <= 1 + API_FETCH_ATTEMPTS) return new Response("nope", { status: 500 });
          return new Response(JSON.stringify({ data: { id: String(inits) } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (path.includes("/append") || path.includes("/finalize")) {
          return new Response("", { status: 200 });
        }
        messageBodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: "1578", dm_event_id: `evt-${messageBodies.length}` } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const live = new LiveXClient({
      tokens: { accessToken: "test-access-token", expiresAtMs: Date.now() + 60 * 60 * 1000 },
    });
    const result = await live.sendImages(
      "1578398451921985538",
      [
        { url: "https://cdn.example/a.jpg", bytes: Uint8Array.from([1]), mimeType: "image/jpeg" },
        { url: "https://cdn.example/b.jpg", bytes: Uint8Array.from([2]), mimeType: "image/jpeg" },
        { url: "https://cdn.example/c.jpg", bytes: Uint8Array.from([3]), mimeType: "image/jpeg" },
      ],
      {
        substitute: async (image) =>
          image.url.endsWith("/b.jpg")
            ? { url: "https://cdn.example/b-fallback.jpg", bytes: Uint8Array.from([9]), mimeType: "image/jpeg" }
            : undefined,
      },
    );
    expect(result.rateLimited).toBeUndefined();
    expect(result.attached).toBe(3);
    expect(result.messages).toHaveLength(3);
    expect(messageBodies).toEqual([
      { attachments: [{ media_id: "1" }] },
      { attachments: [{ media_id: "5" }] },
      { attachments: [{ media_id: "6" }] },
    ]);
  });
});

describe("Chat media upload", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("leaves g… ids unchanged and rewrites 1:1 hyphens to colons", () => {
    expect(chatMediaConversationId("g2029561975647150382")).toBe("g2029561975647150382");
    expect(chatMediaConversationId("111-222")).toBe("111:222");
  });

  it("uploads ciphertext via /2/chat/media/upload and does not call dm_image", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        const path = new URL(String(url)).pathname;
        if (path === "/2/chat/media/upload/initialize") {
          return new Response(
            JSON.stringify({ data: { session_id: "sess-1", media_hash_key: "hash-inline" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const ciphertext = new Uint8Array(3 * 1024 * 1024 + 8);
    ciphertext[0] = 9;
    ciphertext[ciphertext.length - 1] = 4;
    const live = new LiveXClient({
      tokens: {
        accessToken: "test-access-token",
        expiresAtMs: Date.now() + 60 * 60 * 1000,
      },
    });
    const hash = await live.uploadChatMedia("g2029561975647150382", ciphertext);

    expect(hash).toBe("hash-inline");
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/2/chat/media/upload/initialize",
      "/2/chat/media/upload/sess-1/append",
      "/2/chat/media/upload/sess-1/append",
      "/2/chat/media/upload/sess-1/finalize",
    ]);
    expect(calls.some((call) => call.url.includes("/2/media/upload"))).toBe(false);
    const initBody = JSON.parse(String(calls[0]?.init.body));
    expect(initBody).toEqual({
      conversation_id: "g2029561975647150382",
      total_bytes: ciphertext.byteLength,
    });
    expect(initBody.media_category).toBeUndefined();
    expect(initBody.media_type).toBeUndefined();
    const first = JSON.parse(String(calls[1]?.init.body));
    const second = JSON.parse(String(calls[2]?.init.body));
    expect(first.segment_index).toBe(0);
    expect(second.segment_index).toBe(1);
    expect(first.media_hash_key).toBe("hash-inline");
    expect(first.conversation_id).toBe("g2029561975647150382");
    expect(Buffer.from(first.media, "base64").length).toBe(3 * 1024 * 1024);
    expect(Buffer.from(second.media, "base64").length).toBe(8);
    const fin = JSON.parse(String(calls[3]?.init.body));
    expect(fin).toEqual({
      conversation_id: "g2029561975647150382",
      media_hash_key: "hash-inline",
      num_parts: "2",
    });
  });

  it("downloads ciphertext from GET /2/chat/media and surfaces a 429", async () => {
    const ciphertext = new Uint8Array([1, 2, 3, 9]);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        if (path.endsWith("/toobig")) {
          return new Response(ciphertext, {
            status: 200,
            headers: { "content-type": "application/octet-stream", "content-length": "4" },
          });
        }
        if (calls.length === 1) {
          return new Response(ciphertext, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response("slow", {
          status: 429,
          headers: { "retry-after": "3" },
        });
      }),
    );
    const live = new LiveXClient({
      tokens: {
        accessToken: "test-access-token",
        expiresAtMs: Date.now() + 60 * 60 * 1000,
      },
    });
    const bytes = await live.downloadChatMedia("g2029561975647150382", "hashInline");
    expect(Array.from(bytes)).toEqual([1, 2, 3, 9]);
    expect(calls[0]).toBe("/2/chat/media/g2029561975647150382/hashInline");
    await expect(live.downloadChatMedia("111-222", "hashInline")).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 3000,
    });
    expect(calls[1]).toBe("/2/chat/media/111:222/hashInline");
    await expect(live.downloadChatMedia("g1", "hash/../x")).rejects.toThrow(/hash key/);
    await expect(live.downloadChatMedia("g1", "toobig", { maxBytes: 2 })).rejects.toMatchObject({
      status: 413,
    });
  });
});

describe("Activity subscription auth", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function freshClient(): LiveXClient {
    return new LiveXClient({
      clientId: "cid",
      tokens: {
        accessToken: "user-access-token",
        refreshToken: "user-refresh-token",
        expiresAtMs: Date.now() + 60 * 60 * 1000,
      },
    });
  }

  function authHeader(init: RequestInit | undefined): string | undefined {
    const headers = init?.headers;
    if (!headers || typeof headers !== "object" || headers instanceof Headers) return undefined;
    return (headers as Record<string, string>).Authorization;
  }

  it("lists subscriptions with the app-only bearer and does not refresh the user token", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const expired = new LiveXClient({
      tokens: {
        accessToken: "user-access-token",
        refreshToken: "user-refresh-token",
        expiresAtMs: Date.now() - 60_000,
      },
    });

    await expired.listActivitySubscriptions("app-only-bearer");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new URL(String(url)).pathname).toBe("/2/activity/subscriptions");
    expect(new URL(String(url)).searchParams.get("max_results")).toBe("1000");
    expect(init.method ?? "GET").toBe("GET");
    expect(authHeader(init)).toBe("Bearer app-only-bearer");
  });

  it("does not fall back to the user token when the app bearer is rejected", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ title: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await capture(freshClient().listActivitySubscriptions("app-only-bearer"));
    expect(error.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/2/activity/subscriptions");
    expect(authHeader((fetchMock.mock.calls[0] as unknown as [URL, RequestInit])[1])).toBe(
      "Bearer app-only-bearer",
    );
  });

  it("refuses to list subscriptions when the app bearer is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = await capture(freshClient().listActivitySubscriptions("  "));
    expect(error.message).toMatch(/ACTIVITY_BEARER_TOKEN is required for GET \/2\/activity\/subscriptions/);
    expect(error.message).toMatch(/403/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates chat.received with the user access token", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { id: "sub-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const body = {
      event_type: "chat.received",
      filter: { user_id: "bot-1" },
    };

    await freshClient().createActivitySubscription(body);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new URL(String(url)).pathname).toBe("/2/activity/subscriptions");
    expect(init.method).toBe("POST");
    expect(authHeader(init)).toBe("Bearer user-access-token");
    expect(JSON.parse(String(init.body))).toEqual(body);
  });
});
