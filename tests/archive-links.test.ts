import { spawn } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requireArchiveOnlyScript } from "../src/archive-mode.js";
import {
  archiveStatusUrl,
  mergeArchiveStoredText,
  textWithArchiveAttachments,
} from "../src/bot/archive-links.js";
import { createChatHistory } from "../src/bot/chat-history.js";
import { ModerationEngine } from "../src/bot/engine.js";
import {
  refillBlankArchiveLinks,
  refillLinksDelayMs,
  REFILL_LINKS_COMMAND,
} from "../src/cli/history-refill-links.js";
import { chatEventToDm } from "../src/chat/normalize.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const GROUP = "g2029561975647150382";
const POST = "1712950172873809920";

const defaults: DefaultsConfig = {
  welcome: { enabled: true, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !help",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 2, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    ownerId: "owner-1",
    globalAdminIds: [],
    defaults,
  };
}

function postEvent(id: string, text = ""): DmEvent {
  const event = chatEventToDm(
    GROUP,
    { id, sender_id: "u-alice" },
    {
      type: "message",
      content: {
        contentType: "text",
        ...(text ? { text } : {}),
        attachments: [{ attachmentType: "post", restId: POST }],
      },
    },
  );
  if (!event) throw new Error("expected a message");
  return event;
}

describe("archive attachment text", () => {
  it("uses the status URL for a shared post and appends a link the caption lacks", () => {
    expect(textWithArchiveAttachments("", { urls: [], statusIds: [POST] })).toBe(archiveStatusUrl(POST));
    expect(
      textWithArchiveAttachments("see this", {
        urls: ["https://news.example.com/story"],
        statusIds: [],
      }),
    ).toBe("see this\nhttps://news.example.com/story");
    expect(
      textWithArchiveAttachments("see this\nhttps://news.example.com/story", {
        urls: ["https://news.example.com/story"],
        statusIds: [],
      }),
    ).toBe("see this\nhttps://news.example.com/story");
    expect(
      textWithArchiveAttachments("", {
        urls: ["https://x.com/alice/status/99"],
        statusIds: ["99"],
      }),
    ).toBe("https://x.com/i/status/99");
    expect(
      textWithArchiveAttachments("already https://twitter.com/alice/status/99", {
        urls: [],
        statusIds: ["99"],
      }),
    ).toBe("already https://twitter.com/alice/status/99");
  });

  it("keeps a stored caption and only adds a missing URL", () => {
    expect(mergeArchiveStoredText("", "https://x.com/i/status/99")).toBe("https://x.com/i/status/99");
    expect(mergeArchiveStoredText("caption", "caption\nhttps://x.com/i/status/99")).toBe(
      "caption\nhttps://x.com/i/status/99",
    );
    expect(mergeArchiveStoredText("caption\nhttps://x.com/i/status/99", "https://x.com/i/status/99")).toBe(
      "caption\nhttps://x.com/i/status/99",
    );
  });
});

describe("archive history rows", () => {
  it("stores the URL only when archive links are on, and a refill does not add a row", () => {
    const store = new Store(":memory:");
    const plain = createChatHistory(store.db);
    plain.observe(postEvent("plain-1"));
    expect(storedText(store, "plain-1")).toBe("");

    const archive = createChatHistory(store.db, { archiveLinks: true });
    archive.observe(postEvent("archive-1"));
    expect(storedText(store, "archive-1")).toBe(archiveStatusUrl(POST));
    archive.observe(postEvent("archive-1"));
    expect(rowCount(store, "archive-1")).toBe(1);

    expect(plain.fillArchiveAttachmentText(postEvent("plain-1"))).toBe(true);
    expect(storedText(store, "plain-1")).toBe(archiveStatusUrl(POST));
    expect(rowCount(store, "plain-1")).toBe(1);
    expect(plain.fillArchiveAttachmentText(postEvent("plain-1"))).toBe(false);
    expect(plain.fillArchiveAttachmentText(postEvent("missing-1"))).toBe(false);
    store.close();
  });

  it("refills blank rows from decrypted pages and skips chats that already have text", async () => {
    const store = new Store(":memory:");
    const history = createChatHistory(store.db);
    history.observe(postEvent("blank-1"));
    history.observe({
      ...postEvent("kept-1", "hello"),
      linkSignals: undefined,
      text: "hello",
    });
    const pages: Record<string, DmEvent[]> = {
      [GROUP]: [postEvent("blank-1"), postEvent("kept-1", "hello")],
    };
    const result = await refillBlankArchiveLinks({
      history,
      listPage: async (conversationId) => ({ events: pages[conversationId] ?? [] }),
    });
    expect(result.conversations).toBe(1);
    expect(result.updated).toBe(1);
    expect(storedText(store, "blank-1")).toBe(archiveStatusUrl(POST));
    expect(storedText(store, "kept-1")).toBe("hello");
    expect(rowCount(store, "blank-1")).toBe(1);
    store.close();
  });

  it("waits out a 429 and resumes from the saved pagination token", async () => {
    const store = new Store(":memory:");
    const history = createChatHistory(store.db);
    history.observe(postEvent("blank-1"));
    const calls: Array<string | undefined> = [];
    let attempt = 0;
    const waits: number[] = [];
    const result = await refillBlankArchiveLinks({
      history,
      delayMs: 25,
      sleep: async (ms) => {
        waits.push(ms);
      },
      listPage: async (_conversationId, paginationToken) => {
        calls.push(paginationToken);
        attempt += 1;
        if (attempt === 1) {
          const error = new Error("HTTP 429") as Error & { status: number; retryAfterMs: number };
          error.status = 429;
          error.retryAfterMs = 1500;
          throw error;
        }
        if (!paginationToken) {
          return { events: [postEvent("blank-1")], nextToken: "older" };
        }
        return { events: [], nextToken: undefined };
      },
    });
    expect(result.rateLimitWaits).toBe(1);
    expect(waits).toEqual([1500, 25]);
    expect(calls).toEqual([undefined, undefined, "older"]);
    expect(history.linkRefillCursor(GROUP)).toEqual({ cursor: null, done: true });
    expect(storedText(store, "blank-1")).toBe(archiveStatusUrl(POST));

    const resumed: Array<string | undefined> = [];
    history.saveLinkRefillCursor(GROUP, "older", false);
    history.observe(postEvent("blank-2"));
    await refillBlankArchiveLinks({
      history,
      listPage: async (_conversationId, paginationToken) => {
        resumed.push(paginationToken);
        return { events: [], nextToken: undefined };
      },
    });
    expect(resumed).toEqual(["older"]);
    store.close();
  });
});

describe("archive engine link text", () => {
  it("writes the URL for the archive engine and leaves the posting engine unchanged", async () => {
    const archiveStore = new Store(":memory:");
    const liveStore = new Store(":memory:");
    const archive = new ModerationEngine(
      archiveStore,
      new MockXClient(),
      runtime(),
      undefined,
      { archiveOnly: true, chatHistory: { enabled: true } },
    );
    const live = new ModerationEngine(liveStore, new MockXClient(), runtime(), undefined, {
      chatHistory: { enabled: true },
    });
    const event = postEvent("eng-1");
    await archive.processEvent(event);
    await live.processEvent(event);
    expect(storedText(archiveStore, "eng-1")).toBe(archiveStatusUrl(POST));
    expect(rowCount(liveStore, "eng-1")).toBe(0);
    expect(archiveStore.db.prepare("SELECT COUNT(*) AS n FROM chat_history_messages").get()).toEqual({ n: 1 });
    liveStore.authorizeChat(GROUP);
    await live.processEvent(postEvent("eng-2"));
    expect(storedText(liveStore, "eng-2")).toBe("");
    archiveStore.close();
    liveStore.close();
  });
});

describe("history:refill-links", () => {
  it("names the command and refuses to run unless ARCHIVE_ONLY is set", async () => {
    expect(REFILL_LINKS_COMMAND).toBe("npm run history:refill-links");
    expect(refillLinksDelayMs({ REFILL_LINKS_DELAY_MS: "0" } as NodeJS.ProcessEnv)).toBe(0);
    expect(refillLinksDelayMs({} as NodeJS.ProcessEnv)).toBe(2000);
    const prior = process.env.ARCHIVE_ONLY;
    delete process.env.ARCHIVE_ONLY;
    expect(() => requireArchiveOnlyScript("history:refill-links")).toThrow(/ARCHIVE_ONLY=true/);
    if (prior === undefined) delete process.env.ARCHIVE_ONLY;
    else process.env.ARCHIVE_ONLY = prior;
    const result = await runScript();
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/history:refill-links only runs when ARCHIVE_ONLY=true/);
  });
});

function storedText(store: Store, messageId: string): string {
  const row = store.db
    .prepare("SELECT text FROM chat_history_messages WHERE message_id = ?")
    .get(messageId) as { text: string };
  return row.text;
}

function rowCount(store: Store, messageId: string): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM chat_history_messages WHERE message_id = ?")
    .get(messageId) as { n: number };
  return row.n;
}

function runScript(): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/history-refill-links.ts"], {
      cwd: path.resolve("."),
      env: { ...process.env, ARCHIVE_ONLY: "" },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}
