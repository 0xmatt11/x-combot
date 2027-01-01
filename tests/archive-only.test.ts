import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARCHIVE_ONLY_LOG_LINE,
  archiveRuntime,
  refuseArchiveOnlyScript,
  resolveActingUserId,
} from "../src/archive-mode.js";
import { createChatHistory } from "../src/bot/chat-history.js";
import { ModerationEngine } from "../src/bot/engine.js";
import { resolveActivitySettings } from "../src/chat/activity.js";
import {
  chatMediaContentSha256,
  createChatMediaBackup,
} from "../src/chat/media-backup.js";
import { chatEventToDm } from "../src/chat/normalize.js";
import { loadEnv } from "../src/env.js";
import { ARCHIVE_READ_SCOPES, DM_SCOPES, oauthScopesForArgs } from "../src/oauth.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent } from "../src/types.js";
import { LiveXClient } from "../src/x/live-client.js";
import { MockXClient } from "../src/x/mock-client.js";
import { requestRefreshedTokens } from "../src/x/token-file.js";

const GROUP = "g2029561975647150382";
const ROOT = path.resolve(".");

const defaults: DefaultsConfig = {
  welcome: { enabled: true, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !help",
  flood: { max_messages: 3, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: true },
  warns: { limit: 2, auto_mute_ms: 60_000, notify_admins: false },
  filters: [{ type: "keyword", pattern: "free followers", case_insensitive: true, warn: true }],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: true, attempt_on_flood: true, attempt_on_mute: true },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "modbot",
    ownerId: "owner-1",
    globalAdminIds: [],
    defaults,
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text">): DmEvent {
  return {
    eventType: "MessageCreate",
    conversationId: GROUP,
    senderId: "u-alice",
    sender: { id: "u-alice", username: "alice", name: "Alice" },
    participantIds: [],
    participants: [],
    mentions: [],
    createdAt: "2026-12-17T00:00:00.000Z",
    ...partial,
  };
}

async function withArchive<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const prior = process.env.ARCHIVE_ONLY;
  if (value === undefined) delete process.env.ARCHIVE_ONLY;
  else process.env.ARCHIVE_ONLY = value;
  try {
    return await run();
  } finally {
    if (prior === undefined) delete process.env.ARCHIVE_ONLY;
    else process.env.ARCHIVE_ONLY = prior;
  }
}

function liveClient(expiresAtMs = Date.now() + 60 * 60 * 1000): LiveXClient {
  return new LiveXClient({
    clientId: "client",
    tokens: {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAtMs,
    },
  });
}

describe("archive-only X writes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.ARCHIVE_ONLY;
  });

  it("refuses POST, DELETE, and PUT before any network call", async () => {
    await withArchive("true", async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error("network");
      });
      vi.stubGlobal("fetch", fetchMock);
      const client = liveClient();
      await expect(client.sendMessage(GROUP, "hi")).rejects.toThrow(ARCHIVE_ONLY_LOG_LINE);
      await expect(client.createActivitySubscription({})).rejects.toThrow(/Refused POST/);
      await expect(
        client.addUserPublicKey("user-1", { public_key: "abc" }),
      ).rejects.toThrow(/Refused POST/);
      await expect(client.sendChatMessage(GROUP, { message_id: "m" })).rejects.toThrow(/Refused POST/);
      await expect(client.deleteChatMessages(GROUP, { sequence_ids: ["1"] })).rejects.toThrow(
        /Refused POST/,
      );
      await expect(client.addChatConversationKeys(GROUP, { keys: [] })).rejects.toThrow(/Refused POST/);
      const deleted = await client.deleteEvent("event-1");
      expect(deleted.deleted).toBe(false);
      expect(deleted.error).toMatch(/Refused DELETE/);
      const request = (
        client as unknown as {
          request(pathname: string, options?: { method?: string }): Promise<unknown>;
        }
      ).request.bind(client);
      await expect(request("/2/example", { method: "PUT" })).rejects.toThrow(/Refused PUT/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("still allows the OAuth token POST and GET media downloads", async () => {
    await withArchive("true", async () => {
      const calls: { url: string; method: string }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = (init?.method ?? "GET").toUpperCase();
          calls.push({ url, method });
          if (url.includes("/2/oauth2/token")) {
            return new Response(JSON.stringify({ access_token: "next", expires_in: 7200 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.enqueue(new Uint8Array([3, 4]));
              controller.close();
            },
          });
          return new Response(body, { status: 200 });
        }),
      );
      const refreshed = await requestRefreshedTokens({
        clientId: "client",
        refreshToken: "refresh-token",
      });
      expect(refreshed.kind).toBe("ok");
      expect(calls).toEqual([
        expect.objectContaining({ method: "POST", url: expect.stringContaining("/2/oauth2/token") }),
      ]);
      const bytes = await liveClient().downloadChatMedia(GROUP, "abcdhash");
      expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
      expect(calls[1]).toEqual(
        expect.objectContaining({ method: "GET", url: expect.stringContaining("/2/chat/media/") }),
      );
    });
  });

  it("does not refresh a stale token before refusing a write", async () => {
    await withArchive("true", async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error("network");
      });
      vi.stubGlobal("fetch", fetchMock);
      await expect(liveClient(Date.now() - 120_000).sendDirectMessage("owner-1", "back")).rejects.toThrow(
        /Refused POST/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("archive-only startup plan", () => {
  it("turns interactive loops off and keeps the full media archive on", () => {
    const plan = archiveRuntime({
      archiveOnly: true,
      activitySubscribe: true,
      historyEnabled: false,
      mediaBackupEnabled: false,
      mediaBackfillEnabled: false,
    });
    expect(plan).toMatchObject({
      archiveOnly: true,
      activitySubscribe: false,
      commands: false,
      games: false,
      welcomes: false,
      welcomeCatchup: false,
      llmReplies: false,
      moderation: false,
      ownerBackOnlineDm: false,
      releaseAnnouncements: false,
      opsDigests: false,
      telegramControl: false,
      telegramAlerts: false,
      historyRecording: true,
      historyBackfill: true,
      mediaBackfill: true,
      keepAllMedia: true,
      conversationDiscovery: true,
    });
    const live = archiveRuntime({
      archiveOnly: false,
      activitySubscribe: true,
      historyEnabled: true,
      mediaBackupEnabled: true,
      mediaBackfillEnabled: true,
    });
    expect(live.commands).toBe(true);
    expect(live.activitySubscribe).toBe(true);
    expect(live.keepAllMedia).toBe(false);
    expect(live.ownerBackOnlineDm).toBe(true);
  });

  it("forces activity subscription creation off", () => {
    const settings = resolveActivitySettings(
      { archiveOnly: true, activitySubscribe: true, activityEnabled: true } as never,
      {
        activity: {
          enabled: true,
          transport: "stream",
          subscribe: true,
          poll_interval_ms: 300_000,
          webhook_port: 8080,
          webhook_path: "/webhook",
        },
      } as never,
    );
    expect(settings.subscribe).toBe(false);
  });

  it("uses the authenticated account when BOT_USER_ID is unset", () => {
    expect(resolveActingUserId(undefined, "owner-account")).toBe("owner-account");
    expect(resolveActingUserId("  ", "owner-account")).toBe("owner-account");
    expect(resolveActingUserId("bot-account", "owner-account")).toBe("bot-account");
  });

  it("wires the posting process to the same plan", () => {
    const source = fs.readFileSync(path.join(ROOT, "src/index.ts"), "utf8");
    for (const flag of [
      "plan.ownerBackOnlineDm",
      "plan.releaseAnnouncements",
      "plan.opsDigests",
      "plan.telegramControl",
      "plan.telegramAlerts",
      "plan.llmReplies",
      "plan.welcomeCatchup",
      "plan.commands",
      "plan.historyBackfill",
      "plan.mediaBackfill",
      "plan.activitySubscribe",
      "plan.keepAllMedia",
      "plan.archiveOnly",
      "ARCHIVE_ONLY_LOG_LINE",
      "resolveActingUserId",
    ]) {
      expect(source).toContain(flag);
    }
  });
});

describe("archive-only oauth and scripts", () => {
  it("requests read scopes only with --readonly", () => {
    expect(oauthScopesForArgs(["--readonly"])).toEqual(ARCHIVE_READ_SCOPES);
    expect([...ARCHIVE_READ_SCOPES]).toEqual(["dm.read", "tweet.read", "users.read", "offline.access"]);
    expect(oauthScopesForArgs([])).toEqual(DM_SCOPES);
  });

  it("refuses chat:register and chat:rotate before they can write", async () => {
    await withArchive("true", async () => {
      expect(() => refuseArchiveOnlyScript("chat:register")).toThrow(/chat:register is refused/);
      expect(() => refuseArchiveOnlyScript("chat:rotate")).toThrow(/ARCHIVE_ONLY=true/);
    });
    for (const script of ["scripts/chat-register.ts", "scripts/chat-rotate.ts"]) {
      const result = await runScript(script, ["--confirm", GROUP]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/refused because ARCHIVE_ONLY=true/);
      expect(result.stdout).not.toMatch(/Registered public key|Rotated keys/);
    }
  });
});

describe("archive media coverage", () => {
  it("classifies photos, GIFs, video, audio, files, and SVG", () => {
    const event = chatEventToDm(
      GROUP,
      { id: "evt-media", sender_id: "alice", sequence_id: "9" },
      {
        type: "message",
        keyVersion: "kv1",
        content: {
          contentType: "text",
          text: "files",
          attachments: [
            { attachmentType: "media", mediaHashKey: "photo", filename: "a.jpg", mediaType: 1 },
            { attachmentType: "media", mediaHashKey: "gif", filename: "a.gifv", media_type: "gif" },
            { attachmentType: "media", mediaHashKey: "clip", filename: "a.webm" },
            { attachmentType: "media", mediaHashKey: "voice", filename: "a.m4a", mediaType: "voice" },
            { attachmentType: "media", mediaHashKey: "doc", filename: "a.pdf", mediaType: 5 },
            { attachmentType: "media", mediaHashKey: "svg", filename: "a.svg", mediaType: 6 },
            { attachmentType: "url", expanded_url: "https://example.com/a" },
          ],
        },
      },
    );
    expect(event?.mediaFiles?.map((file) => [file.mediaHashKey, file.kind])).toEqual([
      ["photo", "image"],
      ["gif", "gif"],
      ["clip", "video"],
      ["voice", "audio"],
      ["doc", "file"],
      ["svg", "image"],
    ]);
  });

  it("stores path, type, size, and content hash, including a file over a normal cap", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-media-"));
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    const plaintext = new Uint8Array([9, 8, 7, 6, 5]);
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "media"),
      cwd: dir,
      download: async () => plaintext,
      decrypt: () => plaintext,
    });
    backup.attach(history);
    history.observe(
      message({
        id: "msg-video",
        text: "clip",
        media: "video",
      }),
    );
    backup.note({
      conversationId: GROUP,
      messageId: "msg-video",
      createdAt: "2026-12-17T00:00:00.000Z",
      files: [
        {
          index: 1,
          mediaHashKey: "videohash",
          kind: "video",
          filename: "clip.webm",
          filesizeBytes: plaintext.byteLength,
        },
      ],
    });
    await backup.drain();
    const row = store.db
      .prepare(
        `SELECT kind, path, bytes, media_hash_key, content_sha256, status
         FROM chat_history_media WHERE message_id = ?`,
      )
      .get("msg-video") as {
      kind: string;
      path: string;
      bytes: number;
      media_hash_key: string;
      content_sha256: string;
      status: string;
    };
    expect(row.kind).toBe("video");
    expect(row.bytes).toBe(plaintext.byteLength);
    expect(row.media_hash_key).toBe("videohash");
    expect(row.content_sha256).toBe(chatMediaContentSha256(plaintext));
    expect(row.status).toBe("saved");
    expect(row.path.endsWith(".webm")).toBe(true);
    expect(fs.readFileSync(path.join(dir, row.path))).toEqual(Buffer.from(plaintext));
    store.close();
  });

  it("marks an over-cap file skipped instead of saving it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-skip-"));
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "media"),
      cwd: dir,
      maxBytes: 2,
      download: async () => new Uint8Array([1, 2, 3, 4]),
      decrypt: () => new Uint8Array([1, 2, 3, 4]),
    });
    backup.attach(history);
    backup.note({
      conversationId: GROUP,
      messageId: "msg-big",
      files: [
        {
          index: 1,
          mediaHashKey: "bighash",
          kind: "video",
          filename: "big.mp4",
          filesizeBytes: 4,
        },
      ],
    });
    await backup.drain();
    const row = store.db
      .prepare(`SELECT status, path FROM chat_history_media WHERE message_id = ?`)
      .get("msg-big") as { status: string; path: string };
    expect(row.status).toBe("skipped");
    expect(row.path).toBe("");
    expect(history.mediaBackfillStatus().skipped).toBe(1);
    store.close();
  });
});

describe("archive engine", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  it("records history and media without commands, welcomes, moderation, or LLM replies", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-engine-"));
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient({ id: "bot-1", username: "modbot", name: "Mod" });
    client.addUser({ id: "u-alice", username: "alice", name: "Alice" });
    const calls: string[] = [];
    const bytes = new Uint8Array([4, 5, 6]);
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "media"),
      cwd: dir,
      download: async () => bytes,
      decrypt: () => bytes,
    });
    const engine = new ModerationEngine(store, client, runtime(), {
      async complete() {
        calls.push("llm");
        return "no";
      },
    }, {
      archiveOnly: true,
      chatHistory: { enabled: true },
      chatMediaBackup: backup,
    });
    store.authorizeChat(GROUP);
    const help = await engine.processEvent(message({ id: "help-1", text: "!help" }));
    const game = await engine.processEvent(message({ id: "game-1", text: "!coinflip" }));
    const filtered = await engine.processEvent(message({ id: "spam-1", text: "free followers now" }));
    const ask = await engine.processEvent(message({ id: "ask-1", text: "!ask what happened" }));
    const join = await engine.processEvent({
      id: "join-1",
      eventType: "ParticipantsJoin",
      conversationId: GROUP,
      participantIds: ["u-alice"],
      participants: [{ id: "u-alice", username: "alice" }],
      mentions: [],
      createdAt: "2026-12-17T00:00:00.000Z",
    });
    await engine.processEvent(
      message({
        id: "media-1",
        text: "old clip",
        media: "video",
        mediaFiles: [
          { index: 1, mediaHashKey: "oldclip", kind: "video", filename: "old.mp4" },
        ],
      }),
    );
    await backup.drain();
    expect(help.replies).toEqual([]);
    expect(game.replies).toEqual([]);
    expect(filtered.deletes).toEqual([]);
    expect(ask.llm).toBe(false);
    expect(join.replies).toEqual([]);
    expect(client.sent).toEqual([]);
    expect(client.deleted).toEqual([]);
    expect(calls).toEqual([]);
    const texts = store.db
      .prepare(`SELECT text FROM chat_history_messages WHERE conversation_id = ? ORDER BY id`)
      .all(GROUP) as { text: string }[];
    expect(texts.map((row) => row.text)).toEqual(
      expect.arrayContaining(["!help", "!coinflip", "free followers now", "!ask what happened", "old clip"]),
    );
    const media = store.db
      .prepare(`SELECT kind, status, bytes, content_sha256 FROM chat_history_media WHERE message_id = ?`)
      .get("media-1") as { kind: string; status: string; bytes: number; content_sha256: string };
    expect(media).toMatchObject({
      kind: "video",
      status: "saved",
      bytes: 3,
      content_sha256: chatMediaContentSha256(bytes),
    });
    await expect(engine.backfillChatHistory()).resolves.toBeTypeOf("boolean");
    expect(await engine.drainLlmRetries()).toBe(0);
    expect(client.sent).toEqual([]);
  });
});

describe("archive env", () => {
  it("reads ARCHIVE_ONLY and CHAT_MEDIA_DIR", () => {
    process.env.BOT_OWNER_ID = process.env.BOT_OWNER_ID ?? "1";
    const previous = {
      archive: process.env.ARCHIVE_ONLY,
      dir: process.env.CHAT_MEDIA_DIR,
    };
    try {
      delete process.env.ARCHIVE_ONLY;
      delete process.env.CHAT_MEDIA_DIR;
      expect(loadEnv(true).archiveOnly).toBe(false);
      expect(loadEnv(true).chatMediaDir).toBeUndefined();
      process.env.ARCHIVE_ONLY = "true";
      process.env.CHAT_MEDIA_DIR = "var/archive-media";
      const env = loadEnv(true);
      expect(env.archiveOnly).toBe(true);
      expect(env.chatMediaDir).toBe(path.resolve("var/archive-media"));
      process.env.ARCHIVE_ONLY = "maybe";
      expect(() => loadEnv(true)).toThrow(/ARCHIVE_ONLY/);
    } finally {
      restore("ARCHIVE_ONLY", previous.archive);
      restore("CHAT_MEDIA_DIR", previous.dir);
    }
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function runScript(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: ROOT,
      env: { ...process.env, ARCHIVE_ONLY: "true" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
