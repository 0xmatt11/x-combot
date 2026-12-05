import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { loadDefaults } from "../src/config.js";
import { loadEnv } from "../src/env.js";
import {
  decideYeagMirror,
  DEFAULT_YEAG_MIRROR_COOLDOWN_SEC,
  YEAG_MIRROR_TEXT,
} from "../src/bot/yeag-mirror.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const groupId = "1578398451921985538";
const otherGroup = "1578398451921985539";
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
  partial: Partial<Parameters<typeof decideYeagMirror>[0]> & Pick<Parameters<typeof decideYeagMirror>[0], "text">,
) {
  return decideYeagMirror({
    senderId: alice.id,
    botUserId: BOT,
    enabled: true,
    cooldownSec: DEFAULT_YEAG_MIRROR_COOLDOWN_SEC,
    nowMs: NOW,
    ...partial,
  });
}

describe("yeag mirror matcher", () => {
  it("matches yeag in any case on a word boundary", () => {
    expect(YEAG_MIRROR_TEXT).toBe("yeag");
    expect(DEFAULT_YEAG_MIRROR_COOLDOWN_SEC).toBe(10);
    for (const text of ["yeag", "YEAG", "Yeag", "yEaG", "yeag!", "@yeag", "say yeag please"]) {
      expect(decide({ text }).trigger, text).toBe(true);
    }
    for (const text of ["", "yeager", "yeags", "yeagx", "hello", "y eag"]) {
      expect(decide({ text }), text).toEqual({ trigger: false, reason: "no-match" });
    }
    expect(decide({ text: "yeag yeag" }).trigger).toBe(true);
  });

  it("skips the bot's own yeag so a mirror cannot loop", () => {
    expect(decide({ text: "yeag", senderId: BOT, botUserId: BOT })).toEqual({
      trigger: false,
      reason: "self",
    });
    expect(decide({ text: YEAG_MIRROR_TEXT, senderId: BOT, botUserId: BOT }).trigger).toBe(false);
    expect(decide({ text: "yeag", senderId: undefined, botUserId: BOT }).trigger).toBe(true);
  });

  it("waits out a per-chat cooldown, treats 0 as no wait, and stays off when disabled", () => {
    expect(decide({ text: "YEAG", lastTriggerMs: NOW - 9_000, nowMs: NOW })).toEqual({
      trigger: false,
      reason: "cooldown",
    });
    expect(decide({ text: "Yeag", lastTriggerMs: NOW - 10_000, nowMs: NOW }).trigger).toBe(true);
    expect(decide({ text: "yeag", cooldownSec: 0, lastTriggerMs: NOW, nowMs: NOW }).trigger).toBe(true);
    expect(decide({ text: "yeag", enabled: false })).toEqual({ trigger: false, reason: "disabled" });
  });
});

describe("yeag mirror engine", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(options?: {
    yeagMirror?: { enabled?: boolean; cooldownSec?: number };
    llmCalls?: { count: number };
  }): { engine: ModerationEngine; client: MockXClient; store: Store } {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    const llm = options?.llmCalls
      ? {
          async complete() {
            options.llmCalls!.count += 1;
            throw new Error("yeag mirror must not call the model");
          },
        }
      : undefined;
    const engine = new ModerationEngine(store, client, runtime(), llm, {
      ...(options?.yeagMirror ? { yeagMirror: options.yeagMirror } : {}),
      imagine: {
        async generate() {
          throw new Error("yeag mirror must not call Imagine");
        },
      },
    });
    return { engine, client, store };
  }

  it("posts the plain text yeag once for each case variant and does not call a model", async () => {
    const llmCalls = { count: 0 };
    const rig = setup({ llmCalls, yeagMirror: { cooldownSec: 0 } });
    const hits = ["yeag", "YEAG", "Yeag", "yEaG", "yeag yeag"] as const;
    for (const [index, text] of hits.entries()) {
      await rig.engine.processEvent(message({ id: `hit-${index}`, senderId: alice.id, text }), NOW + index);
    }
    await rig.engine.processEvent(message({ id: "miss", senderId: alice.id, text: "yeager" }), NOW);
    expect(llmCalls.count).toBe(0);
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag", "yeag", "yeag", "yeag", "yeag"]);
    expect(rig.client.sent.every((sent) => sent.replyToSequenceId === undefined)).toBe(true);
    expect(rig.client.images).toHaveLength(0);
  });

  it("does not mirror the bot's own yeag, so the reply cannot loop", async () => {
    const rig = setup({ yeagMirror: { cooldownSec: 0 } });
    await rig.engine.processEvent(message({ id: "user", senderId: alice.id, text: "yeag" }), NOW);
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag"]);
    await rig.engine.processEvent(
      message({
        id: "echo",
        senderId: BOT,
        sender: { id: BOT, username: "miladybot" },
        text: rig.client.sent[0]!.text,
      }),
      NOW,
    );
    await rig.engine.processEvent(
      message({
        id: "echo-2",
        senderId: BOT,
        sender: { id: BOT, username: "miladybot" },
        text: "YEAG",
      }),
      NOW + 1,
    );
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag"]);
    await rig.engine.processEvent(message({ id: "again", senderId: alice.id, text: "yEaG" }), NOW + 2);
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag", "yeag"]);
  });

  it("skips a soft-muted member and still mirrors a muted admin", async () => {
    const rig = setup({ yeagMirror: { cooldownSec: 0 } });
    rig.store.mute(groupId, alice.id, NOW + 60_000, "mute");
    await rig.engine.processEvent(message({ id: "muted", senderId: alice.id, text: "yeag" }), NOW);
    expect(rig.client.sent).toHaveLength(0);
    await rig.engine.processEvent(
      message({
        id: "owner",
        senderId: "u-owner",
        sender: { id: "u-owner", username: "owner" },
        text: "YEAG",
      }),
      NOW,
    );
    rig.store.mute(groupId, "u-owner", NOW + 60_000, "mute");
    await rig.engine.processEvent(
      message({
        id: "owner-muted",
        senderId: "u-owner",
        sender: { id: "u-owner", username: "owner" },
        text: "Yeag",
      }),
      NOW + 1,
    );
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag", "yeag"]);
  });

  it("waits out the per-chat cooldown and lets another chat mirror", async () => {
    const rig = setup({ yeagMirror: { cooldownSec: 10 } });
    await rig.engine.processEvent(message({ id: "cool-1", senderId: alice.id, text: "yeag" }), NOW);
    await rig.engine.processEvent(
      message({ id: "cool-other", senderId: alice.id, text: "YEAG", conversationId: otherGroup }),
      NOW,
    );
    await rig.engine.processEvent(message({ id: "cool-2", senderId: alice.id, text: "Yeag" }), NOW + 1_000);
    expect(rig.client.sent).toHaveLength(2);
    await rig.engine.processEvent(message({ id: "cool-3", senderId: alice.id, text: "yEaG" }), NOW + 10_000);
    expect(rig.client.sent.map((sent) => sent.text)).toEqual(["yeag", "yeag", "yeag"]);
  });

  it("posts nothing when yeag mirror is off", async () => {
    const rig = setup({ yeagMirror: { enabled: false, cooldownSec: 0 } });
    await rig.engine.processEvent(message({ id: "off", senderId: alice.id, text: "yeag" }), NOW);
    expect(rig.client.sent).toHaveLength(0);
  });

  it("mentions yeag mirror in !help and the README", () => {
    const help = loadDefaults("config/default.yaml").help;
    expect(help).toMatch(/Yeag mirror/);
    expect(help).toMatch(/YEAG_MIRROR_ENABLED=false/);
    expect(help).toMatch(/yeag mirror off/);
    expect(help).toMatch(/YEAG_MIRROR_COOLDOWN_SEC/);
    expect(help).toMatch(/default 10/);
    const media = help.split("Games:")[0] ?? "";
    expect(media).toMatch(/Yeag mirror/);
    const readme = fs.readFileSync("README.md", "utf8");
    const section = readme.split("## Yeag mirror")[1]?.split("## Fathom Lines")[0] ?? "";
    expect(section).toMatch(/yeag mirror/i);
    expect(section).toMatch(/plain text `yeag`/);
    expect(section).toMatch(/YEAG_MIRROR_ENABLED/);
    expect(section).toMatch(/YEAG_MIRROR_COOLDOWN_SEC/);
    expect(section).toMatch(/does not call a model/);
    expect(section).toMatch(/does not trigger another one/);
    expect(section).toMatch(/at most once/);
    const overview = readme.split("## What X will not do")[0] ?? "";
    expect(overview).toMatch(/Yeag mirror/);
    expect(overview).toMatch(/YEAG_MIRROR_COOLDOWN_SEC/);
  });
});

describe("yeag mirror env", () => {
  it("reads the switch and per-chat cooldown", () => {
    process.env.BOT_OWNER_ID = process.env.BOT_OWNER_ID ?? "1";
    const previousEnabled = process.env.YEAG_MIRROR_ENABLED;
    const previousCooldown = process.env.YEAG_MIRROR_COOLDOWN_SEC;
    try {
      delete process.env.YEAG_MIRROR_ENABLED;
      delete process.env.YEAG_MIRROR_COOLDOWN_SEC;
      expect(loadEnv(true).yeagMirrorEnabled).toBeUndefined();
      expect(loadEnv(true).yeagMirrorCooldownSec).toBeUndefined();
      process.env.YEAG_MIRROR_ENABLED = "false";
      process.env.YEAG_MIRROR_COOLDOWN_SEC = "0";
      expect(loadEnv(true).yeagMirrorEnabled).toBe(false);
      expect(loadEnv(true).yeagMirrorCooldownSec).toBe(0);
      process.env.YEAG_MIRROR_ENABLED = "yes";
      process.env.YEAG_MIRROR_COOLDOWN_SEC = "15";
      expect(loadEnv(true).yeagMirrorEnabled).toBe(true);
      expect(loadEnv(true).yeagMirrorCooldownSec).toBe(15);
      process.env.YEAG_MIRROR_ENABLED = "maybe";
      expect(() => loadEnv(true)).toThrow(/YEAG_MIRROR_ENABLED/);
      process.env.YEAG_MIRROR_ENABLED = "true";
      process.env.YEAG_MIRROR_COOLDOWN_SEC = "-1";
      expect(() => loadEnv(true)).toThrow(/YEAG_MIRROR_COOLDOWN_SEC/);
    } finally {
      if (previousEnabled === undefined) delete process.env.YEAG_MIRROR_ENABLED;
      else process.env.YEAG_MIRROR_ENABLED = previousEnabled;
      if (previousCooldown === undefined) delete process.env.YEAG_MIRROR_COOLDOWN_SEC;
      else process.env.YEAG_MIRROR_COOLDOWN_SEC = previousCooldown;
    }
  });
});
