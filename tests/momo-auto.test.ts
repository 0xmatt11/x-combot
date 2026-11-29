import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { loadEnv } from "../src/env.js";
import { loadDefaults } from "../src/config.js";
import {
  decideMomoAuto,
  defaultMomoImagesDir,
  listMomoImageFiles,
  MomoImageLibrary,
  momoImageAttachmentUrl,
  momoReplyCaption,
  MOMO_REPLY_TEXT,
  pickMomoFile,
  readMomoImage,
  DEFAULT_MOMO_AUTO_COOLDOWN_SEC,
} from "../src/bot/momo-auto.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";
import { RoutedXClient } from "../src/x/routed-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const groupId = "1578398451921985538";
const chatGroupId = "g2029561975647150382";
const otherGroup = "1578398451921985539";
const IMAGE =
  "https://memedepot.com/cdn-cgi/imagedelivery/naCPMwxXX46-hrE49eZovw/57b85cf0-f015-4285-ad1c-8a3ea4eda400/public";

const NOW = 1_700_000_000_000;
const BOT = "bot-1";

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !rules",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: BOT,
    ownerId: "u-owner",
    globalAdminIds: [],
    defaults,
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "senderId" | "text">): DmEvent {
  return {
    eventType: "MessageCreate",
    conversationId: groupId,
    participantIds: [],
    participants: [],
    mentions: [],
    sender: alice,
    ...partial,
  };
}

function decide(
  partial: Partial<Parameters<typeof decideMomoAuto>[0]> & Pick<Parameters<typeof decideMomoAuto>[0], "text">,
) {
  return decideMomoAuto({
    senderId: alice.id,
    botUserId: BOT,
    enabled: true,
    cooldownSec: DEFAULT_MOMO_AUTO_COOLDOWN_SEC,
    nowMs: NOW,
    ...partial,
  });
}

describe("momo mention matcher", () => {
  it("matches momo in any case on a word boundary, and misses words that only contain it", () => {
    for (const text of ["momo", "Momo", "MOMO", "MoMo", "@momo", "momo!", "say Momo please", "momo,", "(momo)"]) {
      expect(decide({ text }).trigger, text).toBe(true);
    }
    for (const text of ["", "momoney", "momos", "momomo", "momentum", "hello", "momo123", "123momo"]) {
      expect(decide({ text }), text).toEqual({ trigger: false, reason: "no-match" });
    }
    expect(decide({ text: undefined })).toEqual({ trigger: false, reason: "no-match" });
    expect(decide({ text: null })).toEqual({ trigger: false, reason: "no-match" });
  });

  it("skips the bot's own messages and explicit commands", () => {
    expect(decide({ text: "momo", senderId: BOT, botUserId: BOT })).toEqual({
      trigger: false,
      reason: "self",
    });
    expect(decide({ text: "!rules momo", senderId: BOT, botUserId: BOT }).reason).toBe("self");
    for (const text of ["!rules momo", "!Milady", "/help", "  !ask who is momo  ", "!momo"]) {
      expect(decide({ text }), text).toEqual({ trigger: false, reason: "command" });
    }
    expect(decide({ text: "have you tried !momo" }).trigger).toBe(true);
  });

  it("waits out a per-chat cooldown and treats 0 as no wait", () => {
    expect(DEFAULT_MOMO_AUTO_COOLDOWN_SEC).toBe(60);
    expect(decide({ text: "momo", lastTriggerMs: NOW - 59_000, nowMs: NOW })).toEqual({
      trigger: false,
      reason: "cooldown",
    });
    expect(decide({ text: "MOMO", lastTriggerMs: NOW - 60_000, nowMs: NOW }).trigger).toBe(true);
    expect(decide({ text: "momo", cooldownSec: 0, lastTriggerMs: NOW, nowMs: NOW }).trigger).toBe(true);
    expect(decide({ text: "momo" }).trigger).toBe(true);
    expect(decide({ text: "!rules momo", lastTriggerMs: NOW, nowMs: NOW }).reason).toBe("command");
  });

  it("stays off when the switch is off, including a matching mention", () => {
    expect(decide({ text: "momo", enabled: false })).toEqual({ trigger: false, reason: "disabled" });
    expect(decide({ text: "!rules momo", enabled: false }).reason).toBe("command");
  });

  it("keeps the reply sentence exact and tags a classic group while threading encrypted Chat", () => {
    expect(MOMO_REPLY_TEXT).toBe("Did somebody mention momo?");
    expect(momoReplyCaption()).toEqual({ text: MOMO_REPLY_TEXT });
    expect(
      momoReplyCaption({
        label: "@alice",
        username: "alice",
      }),
    ).toEqual({
      text: "@alice Did somebody mention momo?",
      mention: { username: "alice", start: 0, end: 6 },
    });
    expect(
      momoReplyCaption({
        label: "@alice",
        username: "alice",
        replyTo: { sequenceId: "88", senderId: alice.id, previewText: "momo", rawEvent: "blob" },
      }),
    ).toEqual({
      text: MOMO_REPLY_TEXT,
      replyTo: { sequenceId: "88", senderId: alice.id, previewText: "momo", rawEvent: "blob" },
    });
  });
});

describe("momo image folder", () => {
  const temps: string[] = [];

  afterEach(() => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    temps.length = 0;
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "momo-"));
    temps.push(dir);
    return dir;
  }

  it("ships 11 jpegs in assets/momo and ignores other names", () => {
    const dir = defaultMomoImagesDir();
    expect(dir.replaceAll("\\", "/")).toMatch(/\/assets\/momo$/);
    const listed = listMomoImageFiles(dir);
    expect(listed.missing).toBe(false);
    expect(listed.files.map((file) => basename(file))).toEqual([
      "momo-01.jpg",
      "momo-02.jpg",
      "momo-03.jpg",
      "momo-04.jpg",
      "momo-05.jpg",
      "momo-06.jpg",
      "momo-07.jpg",
      "momo-08.jpg",
      "momo-09.jpg",
      "momo-10.jpg",
      "momo-11.jpg",
    ]);
    for (const file of listed.files) {
      const bytes = readFileSync(file);
      expect(bytes.byteLength).toBeGreaterThan(1000);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
    }

    const scratch = tempDir();
    writeFileSync(join(scratch, "notes.txt"), "nope");
    writeFileSync(join(scratch, "photo.JPG"), Buffer.from([1, 2, 3]));
    writeFileSync(join(scratch, "anim.gif"), Buffer.from([4]));
    mkdirSync(join(scratch, "skip.jpg"));
    const scratchList = listMomoImageFiles(scratch);
    expect(scratchList.missing).toBe(false);
    expect(scratchList.files.map((file) => basename(file))).toEqual(["anim.gif", "photo.JPG"]);
  });

  it("does not repeat the same file twice in a row and rescans for a new file", () => {
    const files = ["a.jpg", "b.jpg", "c.jpg"];
    let previous: string | undefined;
    const random = () => 0;
    const picked: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const next = pickMomoFile(files, previous, random);
      expect(next).toBeDefined();
      if (previous) expect(next).not.toBe(previous);
      previous = next;
      picked.push(next!);
    }
    expect(picked).toEqual(["a.jpg", "b.jpg", "a.jpg", "b.jpg", "a.jpg", "b.jpg"]);
    expect(pickMomoFile(["only.jpg"], "only.jpg", () => 0)).toBe("only.jpg");

    const dir = tempDir();
    const library = new MomoImageLibrary(dir, () => 0);
    writeFileSync(join(dir, "a.jpg"), Buffer.from([1, 2, 3]));
    const first = library.choose("chat-1");
    expect(basename(first!)).toBe("a.jpg");
    library.noteSent("chat-1", first!);
    writeFileSync(join(dir, "b.jpg"), Buffer.from([4, 5, 6, 7]));
    const second = library.choose("chat-1");
    expect(basename(second!)).toBe("b.jpg");
    expect(basename(library.choose("chat-2")!)).toBe("a.jpg");
  });

  it("warns and returns nothing when the folder is missing or empty", () => {
    const missing = join(tempDir(), "nope");
    expect(listMomoImageFiles(missing)).toEqual({ files: [], missing: true });
    const warns: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(" "));
    };
    try {
      const library = new MomoImageLibrary(missing, () => 0);
      expect(library.choose("chat")).toBeUndefined();
      const empty = tempDir();
      writeFileSync(join(empty, "readme.txt"), "not a picture");
      expect(new MomoImageLibrary(empty, () => 0).choose("chat")).toBeUndefined();
      expect(readMomoImage(join(empty, "missing.jpg"))).toBeUndefined();
    } finally {
      console.warn = original;
    }
    const logged = warns.join("\n");
    expect(logged).toMatch(/momo image folder is missing/);
    expect(logged).toMatch(/momo image folder is empty/);
    expect(logged).toMatch(/posting text only/);
    expect(momoImageAttachmentUrl("momo-01.jpg")).toBe("https://local.invalid/momo/momo-01.jpg");
  });
});

describe("momo auto-reply engine", () => {
  const stores: Store[] = [];
  const temps: string[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    temps.length = 0;
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "momo-engine-"));
    temps.push(dir);
    return dir;
  }

  function setup(options?: {
    imagesDir?: string;
    momoAuto?: { enabled?: boolean; cooldownSec?: number; imagesDir?: string };
    milady?: boolean;
    llmCalls?: { count: number };
    failSendImage?: boolean;
    random?: () => number;
  }): {
    engine: ModerationEngine;
    client: MockXClient;
    store: Store;
    dir: string;
  } {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.failSendImage = options?.failSendImage ?? false;
    const dir = options?.imagesDir ?? options?.momoAuto?.imagesDir ?? tempDir();
    if (!options?.imagesDir && !options?.momoAuto?.imagesDir) {
      writeFileSync(join(dir, "a.jpg"), Buffer.from([1, 2, 3]));
      writeFileSync(join(dir, "b.jpg"), Buffer.from([4, 5, 6, 7]));
    }
    const llm = options?.llmCalls
      ? {
          async complete() {
            options.llmCalls!.count += 1;
            throw new Error("auto-momo must not call the model");
          },
        }
      : undefined;
    const engine = new ModerationEngine(store, client, runtime(), llm, {
      ...(options?.random ? { random: options.random } : {}),
      ...(options?.milady
        ? {
            milady: {
              async randomImage() {
                return { url: IMAGE };
              },
            },
            fetchImage: async (url: string) => {
              if (url.includes("local.invalid")) throw new Error("momo must not download its picture");
              return { bytes: Uint8Array.from([9, 9, 9]), mimeType: "image/png" };
            },
            imagine: {
              async generate() {
                throw new Error("auto-momo must not call Imagine");
              },
            },
          }
        : {}),
      momoAuto: {
        imagesDir: dir,
        cooldownSec: 0,
        ...options?.momoAuto,
      },
    });
    return { engine, client, store, dir };
  }

  it("posts the exact sentence and one native image for a case-insensitive word", async () => {
    const llmCalls = { count: 0 };
    const rig = setup({ llmCalls, random: () => 0 });
    await rig.engine.processEvent(message({ id: "hit", senderId: alice.id, text: "hello @MOMO!" }), NOW);
    expect(llmCalls.count).toBe(0);
    expect(rig.client.images).toHaveLength(1);
    expect(rig.client.images[0]).toMatchObject({
      url: momoImageAttachmentUrl("a.jpg"),
      mimeType: "image/jpeg",
      bytes: 3,
      caption: "@alice Did somebody mention momo?",
      mention: "alice",
    });
    expect(rig.client.images[0]?.replyToSequenceId).toBeUndefined();
    expect(rig.client.sent).toHaveLength(0);
    expect(rig.client.images[0]?.caption).toContain(MOMO_REPLY_TEXT);
  });

  it("does not post for momoney, the bot, a muted member, or an explicit command", async () => {
    const rig = setup({ random: () => 0 });
    await rig.engine.processEvent(message({ id: "miss", senderId: alice.id, text: "momoney" }), NOW);
    await rig.engine.processEvent(
      message({
        id: "self",
        senderId: BOT,
        sender: { id: BOT, username: "miladybot" },
        text: "momo",
      }),
      NOW,
    );
    rig.store.mute(groupId, alice.id, NOW + 60_000, "mute");
    await rig.engine.processEvent(message({ id: "muted", senderId: alice.id, text: "MOMO" }), NOW);
    rig.store.unmute(groupId, alice.id);
    await rig.engine.processEvent(message({ id: "cmd", senderId: alice.id, text: "!rules momo" }), NOW);
    expect(rig.client.images).toHaveLength(0);
    expect(rig.client.sent.some((sent) => sent.text.includes(MOMO_REPLY_TEXT))).toBe(false);

    await rig.engine.processEvent(
      message({
        id: "owner",
        senderId: "u-owner",
        sender: { id: "u-owner", username: "owner" },
        text: "momo",
      }),
      NOW,
    );
    rig.store.mute(groupId, "u-owner", NOW + 60_000, "mute");
    await rig.engine.processEvent(
      message({
        id: "owner-muted",
        senderId: "u-owner",
        sender: { id: "u-owner", username: "owner" },
        text: "momo",
      }),
      NOW + 1_000,
    );
    expect(rig.client.images).toHaveLength(2);
  });

  it("waits out the per-chat cooldown and still lets another chat reply", async () => {
    const rig = setup({ momoAuto: { cooldownSec: 60 }, random: () => 0 });
    await rig.engine.processEvent(message({ id: "cool-1", senderId: alice.id, text: "momo" }), NOW);
    await rig.engine.processEvent(
      message({ id: "cool-other", senderId: alice.id, text: "momo", conversationId: otherGroup }),
      NOW,
    );
    await rig.engine.processEvent(message({ id: "cool-2", senderId: alice.id, text: "MOMO" }), NOW + 1_000);
    expect(rig.client.images).toHaveLength(2);
    await rig.engine.processEvent(message({ id: "cool-3", senderId: alice.id, text: "Momo" }), NOW + 60_000);
    expect(rig.client.images).toHaveLength(3);
  });

  it("posts on every mention when the cooldown is 0, and posts nothing when the switch is off", async () => {
    const open = setup({ momoAuto: { cooldownSec: 0 }, random: () => 0 });
    await open.engine.processEvent(message({ id: "open-1", senderId: alice.id, text: "momo momo" }), NOW);
    await open.engine.processEvent(message({ id: "open-2", senderId: alice.id, text: "momo" }), NOW);
    expect(open.client.images).toHaveLength(2);
    expect(open.client.images[0]?.url).not.toBe(open.client.images[1]?.url);

    const off = setup({ momoAuto: { enabled: false, cooldownSec: 0 } });
    await off.engine.processEvent(message({ id: "off-1", senderId: alice.id, text: "momo" }), NOW);
    expect(off.client.images).toHaveLength(0);
    expect(off.client.sent).toHaveLength(0);
  });

  it("picks a newly added file without a restart and does not repeat the previous one", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.jpg"), Buffer.from([1, 2, 3]));
    const rig = setup({ imagesDir: dir, momoAuto: { cooldownSec: 0, imagesDir: dir }, random: () => 0 });
    await rig.engine.processEvent(message({ id: "scan-1", senderId: alice.id, text: "momo" }), NOW);
    writeFileSync(join(dir, "b.jpg"), Buffer.from([4, 5, 6, 7]));
    await rig.engine.processEvent(message({ id: "scan-2", senderId: alice.id, text: "momo" }), NOW);
    expect(rig.client.images.map((image) => image.url)).toEqual([
      momoImageAttachmentUrl("a.jpg"),
      momoImageAttachmentUrl("b.jpg"),
    ]);
  });

  it("posts the text only when the folder is missing or the upload fails", async () => {
    const warns: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(" "));
    };
    try {
      const missing = setup({
        imagesDir: join(tempDir(), "missing"),
        momoAuto: { cooldownSec: 0 },
      });
      await expect(
        missing.engine.processEvent(message({ id: "gone", senderId: alice.id, text: "momo" }), NOW),
      ).resolves.toBeDefined();
      expect(missing.client.images).toHaveLength(0);
      expect(missing.client.sent.map((sent) => sent.text)).toEqual([
        "@alice Did somebody mention momo?",
      ]);

      const broken = setup({ momoAuto: { cooldownSec: 0 }, failSendImage: true });
      await expect(
        broken.engine.processEvent(message({ id: "fail", senderId: alice.id, text: "Momo" }), NOW),
      ).resolves.toBeDefined();
      expect(broken.client.images).toHaveLength(0);
      expect(broken.client.sent.map((sent) => sent.text)).toEqual([
        "@alice Did somebody mention momo?",
      ]);
    } finally {
      console.warn = original;
    }
    expect(warns.join("\n")).toMatch(/momo image folder is missing/);
    expect(warns.join("\n")).toMatch(/posting text only/);
  });

  it("threads the exact sentence under the message in encrypted Chat", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.jpg"), Buffer.from([9, 9, 9]));
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat(chatGroupId);
    const images: { url?: string; caption?: import("../src/types.js").MediaCaption }[] = [];
    const chat = {
      sendImage: async (
        _conversationId: string,
        image: { url?: string; caption?: import("../src/types.js").MediaCaption },
      ) => {
        images.push(image);
        return { dmEventId: "img-momo", dmConversationId: chatGroupId };
      },
      sendText: async () => {
        throw new Error("momo image must not fall back to text");
      },
    } as unknown as import("../src/chat/service.js").ChatService;
    const engine = new ModerationEngine(store, new RoutedXClient(new MockXClient(), chat), runtime(), undefined, {
      momoAuto: { imagesDir: dir, cooldownSec: 0 },
      random: () => 0,
    });
    await engine.processEvent(
      message({
        id: "chat-momo",
        senderId: alice.id,
        text: "Momo",
        conversationId: chatGroupId,
        sequenceId: "88",
        encodedEvent: "blob-momo",
      }),
    );
    expect(images).toHaveLength(1);
    expect(images[0]?.caption).toEqual({
      text: MOMO_REPLY_TEXT,
      replyTo: {
        sequenceId: "88",
        senderId: alice.id,
        previewText: "Momo",
        rawEvent: "blob-momo",
      },
    });
  });

  it("fires milady, momo, and yeag mirror once each when one message says all three", async () => {
    const llmCalls = { count: 0 };
    const rig = setup({ llmCalls, milady: true, random: () => 0, momoAuto: { cooldownSec: 0 } });
    await rig.engine.processEvent(
      message({ id: "all", senderId: alice.id, text: "milady momo yeag milady momo yeag" }),
      NOW,
    );
    expect(llmCalls.count).toBe(0);
    expect(rig.client.images.map((image) => image.url)).toEqual([IMAGE, momoImageAttachmentUrl("a.jpg")]);
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag"]);
  });

  it("mentions momo in !help and the README", () => {
    const help = loadDefaults("config/default.yaml").help;
    expect(help).toMatch(/Did somebody mention momo\?/);
    expect(help).toMatch(/assets\/momo/);
    expect(help).toMatch(/MOMO_AUTO_ENABLED=false/);
    expect(help).toMatch(/MOMO_AUTO_COOLDOWN_SEC/);
    expect(help).toMatch(/default 60/);
    expect(help).toMatch(/MOMO_IMAGES_DIR/);
    const media = help.split("Games:")[0] ?? "";
    expect(media).toMatch(/Momo/);
    const readme = readFileSync("README.md", "utf8");
    const section = readme.split("## Momo")[1]?.split("## Yeag mirror")[0] ?? "";
    expect(section).toMatch(/Did somebody mention momo\?/);
    expect(section).toMatch(/assets\/momo/);
    expect(section).toMatch(/momo-01\.jpg/);
    expect(section).toMatch(/momo-11\.jpg/);
    expect(section).toMatch(/MOMO_IMAGES_DIR/);
    expect(section).toMatch(/MOMO_AUTO_ENABLED/);
    expect(section).toMatch(/MOMO_AUTO_COOLDOWN_SEC/);
    expect(section).toMatch(/word-boundary/);
    expect(section).toMatch(/does not call a model/);
    expect(section).toMatch(/momoney/);
    expect(section).toMatch(/at most once/);
    const overview = readme.split("## What X will not do")[0] ?? "";
    expect(overview).toMatch(/assets\/momo/);
    expect(overview).toMatch(/MOMO_AUTO_COOLDOWN_SEC/);
  });
});

describe("momo env", () => {
  it("reads the switch, cooldown, and image folder", () => {
    process.env.BOT_OWNER_ID = process.env.BOT_OWNER_ID ?? "1";
    const previousEnabled = process.env.MOMO_AUTO_ENABLED;
    const previousCooldown = process.env.MOMO_AUTO_COOLDOWN_SEC;
    const previousDir = process.env.MOMO_IMAGES_DIR;
    try {
      delete process.env.MOMO_AUTO_ENABLED;
      delete process.env.MOMO_AUTO_COOLDOWN_SEC;
      delete process.env.MOMO_IMAGES_DIR;
      expect(loadEnv(true).momoAutoEnabled).toBeUndefined();
      expect(loadEnv(true).momoAutoCooldownSec).toBeUndefined();
      expect(loadEnv(true).momoImagesDir).toBeUndefined();
      process.env.MOMO_AUTO_ENABLED = "false";
      process.env.MOMO_AUTO_COOLDOWN_SEC = "0";
      process.env.MOMO_IMAGES_DIR = "assets/momo";
      expect(loadEnv(true).momoAutoEnabled).toBe(false);
      expect(loadEnv(true).momoAutoCooldownSec).toBe(0);
      expect(loadEnv(true).momoImagesDir).toBe(join(process.cwd(), "assets/momo"));
      process.env.MOMO_AUTO_ENABLED = "yes";
      process.env.MOMO_AUTO_COOLDOWN_SEC = "120";
      expect(loadEnv(true).momoAutoEnabled).toBe(true);
      expect(loadEnv(true).momoAutoCooldownSec).toBe(120);
      process.env.MOMO_AUTO_ENABLED = "maybe";
      expect(() => loadEnv(true)).toThrow(/MOMO_AUTO_ENABLED/);
      process.env.MOMO_AUTO_ENABLED = "true";
      process.env.MOMO_AUTO_COOLDOWN_SEC = "-1";
      expect(() => loadEnv(true)).toThrow(/MOMO_AUTO_COOLDOWN_SEC/);
    } finally {
      if (previousEnabled === undefined) delete process.env.MOMO_AUTO_ENABLED;
      else process.env.MOMO_AUTO_ENABLED = previousEnabled;
      if (previousCooldown === undefined) delete process.env.MOMO_AUTO_COOLDOWN_SEC;
      else process.env.MOMO_AUTO_COOLDOWN_SEC = previousCooldown;
      if (previousDir === undefined) delete process.env.MOMO_IMAGES_DIR;
      else process.env.MOMO_IMAGES_DIR = previousDir;
    }
  });
});
