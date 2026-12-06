import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatHistory } from "../src/bot/chat-history.js";
import { ModerationEngine } from "../src/bot/engine.js";
import { executeHistoryExport } from "../src/cli/history-export.js";
import { chatEventToDm } from "../src/chat/normalize.js";
import {
  CHAT_MEDIA_BACKUP_ATTEMPTS,
  chatMediaAbsolutePath,
  createChatMediaBackup,
  mediaExtension,
  type ChatMediaBackup,
} from "../src/chat/media-backup.js";
import { DEFAULT_LLM_CONFIG } from "../src/config.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, ChatMediaRef, DefaultsConfig, DmEvent } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const GROUP = "g2029561975647150382";
const DAY = "2026-12-06T15:04:00.000Z";

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !rules",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
  llm: { ...DEFAULT_LLM_CONFIG, enabled: false },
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

function imageFile(partial: Partial<ChatMediaRef> = {}): ChatMediaRef {
  return {
    index: 1,
    mediaHashKey: "abc123",
    kind: "image",
    filename: "photo.png",
    keyVersion: "kv1",
    ...partial,
  };
}

describe("inbound media descriptors", () => {
  it("keeps image and video attachments, one hash once, with the key version", () => {
    const event = chatEventToDm(
      GROUP,
      { id: "evt-pic", sender_id: "alice", sequence_id: "77" },
      {
        type: "message",
        keyVersion: "kv1",
        content: {
          contentType: "text",
          text: "look",
          attachments: [
            { attachmentType: "media", mediaHashKey: "abc123", filename: "photo.png", mediaType: 1 },
            { attachment_type: "media", media_hash_key: "abc123", filename: "photo.png" },
            {
              attachment_type: "media",
              media_hash_key: "vid1",
              filename: "clip.mp4",
              media_type: 3,
              filesize_bytes: 40,
            },
            { attachment_type: "post", rest_id: "999" },
          ],
        },
        mediaHashes: [{ mediaHashKey: "abc123" }, { mediaHashKey: "onlyhash" }],
      },
    );
    expect(event?.media).toBe("media");
    expect(event?.mediaFiles).toEqual([
      {
        index: 1,
        mediaHashKey: "abc123",
        kind: "image",
        filename: "photo.png",
        keyVersion: "kv1",
      },
      {
        index: 2,
        mediaHashKey: "vid1",
        kind: "video",
        filename: "clip.mp4",
        filesizeBytes: 40,
        keyVersion: "kv1",
      },
      {
        index: 3,
        mediaHashKey: "onlyhash",
        kind: "image",
        keyVersion: "kv1",
      },
    ]);
    expect(mediaExtension("audio", "voice.mp3")).toBe("mp3");
    expect(mediaExtension("image")).toBe("jpg");
  });

  it("keeps the image marker when a media attachment has no download hash", () => {
    const event = chatEventToDm(
      GROUP,
      { id: "evt-legacy", sender_id: "alice" },
      {
        type: "message",
        content: {
          contentType: "media",
          attachments: [
            {
              attachmentType: "media",
              legacyMediaUrlHttps: "https://ton.x.com/i/ton/data/xchat_media/abc",
            },
          ],
        },
      },
    );
    expect(event?.eventType).toBe("MessageCreate");
    expect(event?.text).toBe("");
    expect(event?.media).toBe("image");
    expect(event?.mediaFiles).toBeUndefined();
  });
});

describe("chat media backup", () => {
  const dirs: string[] = [];
  let warn: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    warn?.mockRestore();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-media-"));
    dirs.push(dir);
    return dir;
  }

  it("saves a download, dedupes a re-pull, and exports [image: path]", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const root = path.join(dir, "chat-media");
    const dbFile = path.join(dir, "bot.sqlite");
    const store = new Store(dbFile);
    const history = createChatHistory(store.db);
    let downloads = 0;
    const backup = createChatMediaBackup({
      rootDir: root,
      cwd: dir,
      download: async () => {
        downloads += 1;
        return new Uint8Array([9, 9, 9]);
      },
      decrypt: () => new Uint8Array([1, 2, 3, 4]),
      hasKey: () => true,
    });
    backup.attach(history);
    history.observe({
      id: "msg-1",
      eventType: "MessageCreate",
      conversationId: GROUP,
      senderId: "alice",
      participantIds: [],
      participants: [],
      mentions: [],
      text: "look",
      createdAt: DAY,
      media: "image",
    });
    const note = {
      conversationId: GROUP,
      messageId: "msg-1",
      createdAt: DAY,
      files: [imageFile(), imageFile({ index: 2, mediaHashKey: "aud1", kind: "audio" as const, filename: "voice.mp3" })],
    };
    backup.note(note);
    backup.note(note);
    await backup.drain();
    expect(downloads).toBe(2);
    backup.note(note);
    await backup.drain();
    expect(downloads).toBe(2);

    const imagePath = chatMediaAbsolutePath(root, {
      conversationId: GROUP,
      messageId: "msg-1",
      index: 1,
      day: "2026-12-06",
      ext: "png",
    });
    const audioPath = imagePath.replace("msg-1-1.png", "msg-1-2.mp3");
    expect(fs.readFileSync(imagePath)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(fs.statSync(imagePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(imagePath)).mode & 0o777).toBe(0o700);
    expect(history.mediaForMessage(GROUP, "msg-1").map((row) => row.kind)).toEqual(["image", "audio"]);

    store.db.pragma("wal_checkpoint(TRUNCATE)");
    const exported = executeHistoryExport(["--chat", GROUP, "--format", "txt"], {
      dbPath: dbFile,
      cwd: dir,
      nowMs: Date.parse(DAY),
    });
    expect(exported.exitCode).toBe(0);
    const body = fs.readFileSync(exported.outPath!, "utf8");
    expect(body).toContain("look [image: chat-media/");
    expect(body).toContain("msg-1-1.png]");
    expect(body).toContain("[audio: chat-media/");
    expect(body).toContain("msg-1-2.mp3]");
    const json = executeHistoryExport(["--chat", GROUP, "--format", "json"], {
      dbPath: dbFile,
      cwd: dir,
      nowMs: Date.parse(DAY),
    });
    const parsed = JSON.parse(fs.readFileSync(json.outPath!, "utf8")) as {
      messages: Array<{ media: string | null; media_files?: { kind: string; path: string }[] }>;
    };
    expect(parsed.messages[0]?.media).toBe("image");
    expect(parsed.messages[0]?.media_files?.map((file) => file.kind)).toEqual(["image", "audio"]);
    store.close();
  });

  it("copies the bot's own bytes and does not download that attachment again", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    let downloads = 0;
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      cwd: dir,
      download: async () => {
        downloads += 1;
        return new Uint8Array([7]);
      },
      decrypt: () => new Uint8Array([7]),
      hasKey: () => true,
    });
    backup.attach(history);
    backup.saveLocal({
      conversationId: GROUP,
      messageId: "sent-1",
      createdAt: DAY,
      files: [{ bytes: new Uint8Array([4, 5, 6]), kind: "video", filename: "video.mp4", mediaHashKey: "vid" }],
    });
    await backup.drain();
    backup.note({
      conversationId: GROUP,
      messageId: "sent-1",
      createdAt: DAY,
      files: [imageFile({ mediaHashKey: "vid", kind: "video", filename: "video.mp4" })],
    });
    await backup.drain();
    expect(downloads).toBe(0);
    const saved = path.join(dir, "chat-media", GROUP, "2026-12-06", "sent-1-1.mp4");
    expect(fs.readFileSync(saved)).toEqual(Buffer.from([4, 5, 6]));
    store.close();
  });

  it("retries a download, pauses on 429, and logs a warning instead of throwing", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    let clock = 1_000_000;
    const sleeps: number[] = [];
    let calls = 0;
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      cwd: dir,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      download: async () => {
        calls += 1;
        if (calls === 1) throw new Error("temporary");
        if (calls === 2) {
          const error = new Error("Rate limited; retry after 5000ms") as Error & {
            status: number;
            retryAfterMs: number;
          };
          error.status = 429;
          error.retryAfterMs = 5000;
          throw error;
        }
        return new Uint8Array([1]);
      },
      decrypt: (_conversationId, _version, bytes) => bytes,
      hasKey: () => true,
    });
    backup.attach(history);
    expect(() =>
      backup.note({
        conversationId: GROUP,
        messageId: "msg-retry",
        createdAt: DAY,
        files: [imageFile()],
      }),
    ).not.toThrow();
    await backup.drain();
    expect(calls).toBe(3);
    expect(sleeps).toContain(1000);
    expect(sleeps).toContain(5000);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("paused for 5000ms"))).toBe(true);
    expect(history.mediaRecorded(GROUP, "msg-retry", 1)).toBe(true);
    store.close();
  });

  it("gives up after repeated failures and skips files over the cap", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    let clock = 0;
    let calls = 0;
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      cwd: dir,
      maxBytes: 4,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      download: async () => {
        calls += 1;
        throw new Error("network down");
      },
      decrypt: () => new Uint8Array([1]),
      hasKey: () => true,
    });
    backup.attach(history);
    backup.note({
      conversationId: GROUP,
      messageId: "msg-fail",
      createdAt: DAY,
      files: [imageFile({ mediaHashKey: "fail1" })],
    });
    backup.note({
      conversationId: GROUP,
      messageId: "msg-big",
      createdAt: DAY,
      files: [imageFile({ index: 1, mediaHashKey: "big1", filesizeBytes: 9_000 })],
    });
    await backup.drain();
    expect(calls).toBe(CHAT_MEDIA_BACKUP_ATTEMPTS);
    expect(history.mediaRecorded(GROUP, "msg-fail", 1)).toBe(false);
    expect(history.mediaRecorded(GROUP, "msg-big", 1)).toBe(false);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("Chat media backup failed"))).toBe(true);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("skipped"))).toBe(true);
    const before = calls;
    backup.note({
      conversationId: GROUP,
      messageId: "msg-fail",
      createdAt: DAY,
      files: [imageFile({ mediaHashKey: "fail1" })],
    });
    await backup.drain();
    expect(calls).toBe(before);
    store.close();
  });

  it("waits for a missing conversation key, then saves once the key is loaded", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    let clock = 0;
    let ready = false;
    let downloads = 0;
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      cwd: dir,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      download: async () => {
        downloads += 1;
        return new Uint8Array([8]);
      },
      decrypt: () => new Uint8Array([8]),
      hasKey: () => ready,
    });
    backup.attach(history);
    const note = {
      conversationId: GROUP,
      messageId: "msg-key",
      createdAt: DAY,
      files: [imageFile()],
    };
    backup.note(note);
    await backup.drain();
    expect(downloads).toBe(0);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("not loaded"))).toBe(true);
    ready = true;
    backup.note(note);
    await backup.drain();
    expect(downloads).toBe(1);
    expect(history.mediaRecorded(GROUP, "msg-key", 1)).toBe(true);
    store.close();
  });

  it("does nothing when backup is off, and still waits out an existing rate-limit hold", async () => {
    const dir = tempDir();
    const off = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      enabled: false,
      download: async () => {
        throw new Error("should not download");
      },
    });
    off.note({ conversationId: GROUP, messageId: "m", createdAt: DAY, files: [imageFile()] });
    off.saveLocal({
      conversationId: GROUP,
      messageId: "m",
      files: [{ bytes: new Uint8Array([1]), kind: "image" }],
    });
    await off.drain();
    expect(fs.existsSync(path.join(dir, "chat-media"))).toBe(false);

    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    let clock = 0;
    let holdUntil = 4_000;
    let downloads = 0;
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      cwd: dir,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      rateLimitHoldMs: () => Math.max(0, holdUntil - clock),
      download: async () => {
        downloads += 1;
        if (clock < holdUntil) throw new Error("downloaded during a rate limit");
        return new Uint8Array([1]);
      },
      decrypt: () => new Uint8Array([1, 2]),
      hasKey: () => true,
    });
    backup.attach(history);
    backup.note({ conversationId: GROUP, messageId: "held", createdAt: DAY, files: [imageFile()] });
    await backup.drain();
    expect(downloads).toBe(1);
    expect(clock).toBeGreaterThanOrEqual(holdUntil);
    store.close();
  });

  it("writes a pending row before downloading and resumes it from a new process", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const root = path.join(dir, "chat-media");
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstDownloads = 0;
    const first = createChatMediaBackup({
      rootDir: root,
      cwd: dir,
      download: async () => {
        firstDownloads += 1;
        await gate;
        return new Uint8Array([1]);
      },
      decrypt: (_conversationId, _version, bytes) => bytes,
      hasKey: () => true,
    });
    first.attach(history);
    first.note({
      conversationId: GROUP,
      messageId: "msg-pending",
      createdAt: DAY,
      files: [imageFile({ mediaHashKey: "pend1", filename: "photo.png" })],
    });
    expect(firstDownloads).toBe(1);
    expect(history.listPendingMedia().map((row) => row.mediaHashKey)).toEqual(["pend1"]);

    let resumed = 0;
    const second = createChatMediaBackup({
      rootDir: root,
      cwd: dir,
      download: async () => {
        resumed += 1;
        return new Uint8Array([5, 5]);
      },
      decrypt: (_conversationId, _version, bytes) => bytes,
      hasKey: () => true,
    });
    second.attach(history);
    await second.drain();
    expect(resumed).toBe(1);
    expect(history.mediaRecorded(GROUP, "msg-pending", 1)).toBe(true);
    expect(history.listPendingMedia()).toEqual([]);
    release?.();
    await first.drain();
    expect(firstDownloads).toBe(1);
    store.close();
  });

  it("drops the file when a pruned message is deleted", () => {
    const dir = tempDir();
    const root = path.join(dir, "chat-media");
    const store = new Store(path.join(dir, "bot.sqlite"));
    const history = createChatHistory(store.db, { maxMessages: 1 });
    const absolute = chatMediaAbsolutePath(root, {
      conversationId: GROUP,
      messageId: "old-1",
      index: 1,
      day: "2026-12-01",
      ext: "jpg",
    });
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, Buffer.from([1, 2]));
    history.observe({
      id: "old-1",
      eventType: "MessageCreate",
      conversationId: GROUP,
      participantIds: [],
      participants: [],
      mentions: [],
      text: "old",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    history.observe({
      id: "new-1",
      eventType: "MessageCreate",
      conversationId: GROUP,
      participantIds: [],
      participants: [],
      mentions: [],
      text: "new",
      createdAt: "2026-12-06T00:00:00.000Z",
    });
    history.rememberMedia({
      conversationId: GROUP,
      messageId: "old-1",
      ordinal: 1,
      kind: "image",
      path: absolute,
      bytes: 2,
    });
    history.prune(Date.parse("2026-12-06T00:00:00.000Z"));
    expect(history.listMessages(GROUP).map((row) => row.message_id)).toEqual(["new-1"]);
    expect(history.mediaRecorded(GROUP, "old-1", 1)).toBe(false);
    expect(fs.existsSync(absolute)).toBe(false);
    store.close();
  });

  it("queues from message handling and from backfill without blocking the engine", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const store = new Store(path.join(dir, "bot.sqlite"));
    const client = new MockXClient();
    let downloads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const backup = createChatMediaBackup({
      rootDir: path.join(dir, "chat-media"),
      cwd: dir,
      download: async () => {
        downloads += 1;
        await gate;
        return new Uint8Array([3]);
      },
      decrypt: () => new Uint8Array([3, 3]),
      hasKey: () => true,
    });
    const engine = new ModerationEngine(store, client, runtime(), undefined, { chatMediaBackup: backup });
    const event: DmEvent = {
      id: "evt-live",
      eventType: "MessageCreate",
      conversationId: GROUP,
      senderId: "alice",
      participantIds: [],
      participants: [],
      mentions: [],
      text: "pic",
      createdAt: DAY,
      media: "image",
      mediaFiles: [imageFile({ mediaHashKey: "livehash" })],
    };
    const handled = engine.processEvent(event, Date.parse(DAY));
    await handled;
    const stored = store.db
      .prepare("SELECT message_id FROM chat_history_messages WHERE conversation_id = ?")
      .all(GROUP) as { message_id: string }[];
    expect(stored.map((row) => row.message_id)).toContain("evt-live");
    expect(downloads).toBe(1);
    client.events.push({
      ...event,
      id: "evt-backfill",
      text: "older pic",
      createdAt: "2026-12-05T00:00:00.000Z",
      mediaFiles: [imageFile({ mediaHashKey: "oldhash" })],
    });
    engine.noteChatForHistory(GROUP);
    await engine.backfillChatHistory(Date.parse(DAY));
    expect(downloads).toBe(1);
    release?.();
    await backup.drain();
    expect(downloads).toBe(2);
    expect(fs.existsSync(path.join(dir, "chat-media", GROUP, "2026-12-06", "evt-live-1.png"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "chat-media", GROUP, "2026-12-05", "evt-backfill-1.png"))).toBe(true);

    const boom: ChatMediaBackup = {
      enabled: true,
      attach() {},
      note() {
        throw new Error("backup exploded");
      },
      saveLocal() {},
      async drain() {},
    };
    const engine2 = new ModerationEngine(store, client, runtime(), undefined, { chatMediaBackup: boom });
    await expect(
      engine2.processEvent({ ...event, id: "evt-boom" }, Date.parse(DAY)),
    ).resolves.toBeTruthy();
    store.close();
  });
});
