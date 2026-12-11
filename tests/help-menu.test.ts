import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { annotateImagineHelp, resetImagineToggleCacheForTests, writeImagineToggle } from "../src/bot/imagine-toggle.js";
import { loadDefaults, resolveConversationConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import type { DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const groupId = "1578398451921985538";

/** Stored short menu. Imagine and video are listed; the bot drops them when off. */
const SHORT_HELP = [
  "x-combot commands",
  "Chat:  !ask · !summarize · !search · !quote · !voice · !imagine · !video",
  "Fun:   !troll @user · !milady · !meow · !games",
  "Stats: !xp · !top · !leaderboard",
  "!rules · !help all for everything",
  "github.com/0xmatt11/x-combot",
].join("\n");

/** What bare !help posts when image and video generation are off. */
const SHORT_HELP_OFF = [
  "x-combot commands",
  "Chat:  !ask · !summarize · !search · !quote · !voice",
  "Fun:   !troll @user · !milady · !meow · !games",
  "Stats: !xp · !top · !leaderboard",
  "!rules · !help all for everything",
  "github.com/0xmatt11/x-combot",
].join("\n");

const SHORT_HELP_IMAGE = SHORT_HELP_OFF.replace(
  "Chat:  !ask · !summarize · !search · !quote · !voice",
  "Chat:  !ask · !summarize · !search · !quote · !voice · !imagine",
);

const SHORT_HELP_VIDEO = SHORT_HELP_OFF.replace(
  "Chat:  !ask · !summarize · !search · !quote · !voice",
  "Chat:  !ask · !summarize · !search · !quote · !voice · !video",
);

const stores: Store[] = [];
const dirs: string[] = [];

afterEach(() => {
  resetImagineToggleCacheForTests();
  for (const store of stores) store.close();
  stores.length = 0;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function message(id: string, text: string): DmEvent {
  return {
    id,
    eventType: "MessageCreate",
    conversationId: groupId,
    senderId: alice.id,
    sender: alice,
    participantIds: [],
    participants: [],
    mentions: [],
    text,
  };
}

function engineWith(loaded: ReturnType<typeof loadDefaults>, toggleFile?: string) {
  const store = new Store(":memory:");
  stores.push(store);
  const client = new MockXClient();
  client.addUser(alice);
  const engine = new ModerationEngine(
    store,
    client,
    { botUserId: "bot-1", ownerId: "owner-1", globalAdminIds: [], defaults: loaded },
    undefined,
    toggleFile ? { imagineTogglePath: toggleFile } : undefined,
  );
  return { engine, client };
}

describe("short !help menu", () => {
  it("is a grouped list and keeps aliases on the full catalog", () => {
    const loaded = loadDefaults("config/default.yaml");
    const menu = loaded.help_short?.trim() ?? "";
    expect(menu).toBe(SHORT_HELP);
    expect(menu.length).toBeLessThan(1000);
    expect(menu.endsWith("github.com/0xmatt11/x-combot")).toBe(true);
    expect(menu).not.toMatch(/Newer encryption/);
    expect(menu).not.toMatch(/failed to decrypt/);
    expect(menu).not.toMatch(/!catchup|!halloffame|!commands/);
    expect(menu.startsWith("x-combot commands\nChat:")).toBe(true);
    expect(menu).toMatch(/^Fun:   /m);
    expect(menu).toMatch(/^Stats: /m);

    for (const line of menu.split("\n")) {
      expect(line.length).toBeLessThan(80);
    }
    for (const line of SHORT_HELP_OFF.split("\n")) {
      expect(line.length).toBeLessThan(80);
    }

    expect(menu).not.toMatch(/yeag|MILADY_AUTO|Saying milady|in-bot workers|15 minutes|Admin commands/i);
    expect(menu).not.toMatch(/!warn|!auth|!status|!purge/);
    expect(loaded.help).toMatch(/Saying milady in any case/);
    expect(loaded.help).toMatch(/Admin commands: !admin/);
    expect(loaded.help).toMatch(/!catchup/);
    expect(loaded.help).toMatch(/!halloffame/);
    expect(loaded.help).toMatch(/!commands prints this list/);
    expect(loaded.admin_help).toMatch(/!warn @user/);
    expect(loaded.help_short).not.toMatch(/!warn @user/);

    const custom = resolveConversationConfig(loaded, { help: "custom full list" });
    expect(custom.help).toBe("custom full list");
    expect(custom.helpShort).toBe(SHORT_HELP);
  });

  it("posts the short menu for !help and the full list for !help all and !commands", async () => {
    const loaded = loadDefaults("config/default.yaml");
    const { engine, client } = engineWith(loaded);

    await engine.processEvent(message("short", "!help"));
    await engine.processEvent(message("slash", "/help"));
    await engine.processEvent(message("extra", "!help please"));
    await engine.processEvent(message("all", "!help all"));
    await engine.processEvent(message("commands", "!commands"));
    await engine.processEvent(message("slash-commands", "/commands"));

    const sent = client.sent.map((row) => row.text);
    expect(sent).toEqual([
      `@alice ${SHORT_HELP}`,
      `@alice ${SHORT_HELP}`,
      `@alice ${SHORT_HELP}`,
      `@alice ${loaded.help.trim()}`,
      `@alice ${loaded.help.trim()}`,
      `@alice ${loaded.help.trim()}`,
    ]);
    expect(sent[0]?.split("\n")).toHaveLength(SHORT_HELP.split("\n").length);
    expect(sent[0]).not.toMatch(/Newer encryption/);
    expect(sent[3]).toMatch(/!catchup/);
    expect(sent[3]).toMatch(/!halloffame/);
    expect(sent[3]).toMatch(/!commands/);
  });

  it("hides disabled imagine and video commands and shows them when enabled", async () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(annotateImagineHelp(SHORT_HELP, { image: false, video: false }, { omitDisabled: true })).toBe(
      SHORT_HELP_OFF,
    );
    expect(annotateImagineHelp(SHORT_HELP, { image: true, video: false }, { omitDisabled: true })).toBe(
      SHORT_HELP_IMAGE,
    );
    expect(annotateImagineHelp(SHORT_HELP, { image: false, video: true }, { omitDisabled: true })).toBe(
      SHORT_HELP_VIDEO,
    );
    expect(
      annotateImagineHelp(SHORT_HELP, { image: false, video: false, until: "2026-10-19T10:00:00-04:00" }, {
        omitDisabled: true,
      }),
    ).toBe(SHORT_HELP_OFF);
    expect(
      annotateImagineHelp("!imagine — make an image\n!voice — speak a line", { image: false, video: true }, {
        omitDisabled: true,
      }),
    ).toBe("!voice — speak a line");
    expect(SHORT_HELP_OFF).not.toMatch(/\(off\)/);
    expect(SHORT_HELP_IMAGE).toMatch(/!imagine\b/);
    expect(SHORT_HELP_IMAGE).not.toMatch(/!video\b/);
    expect(SHORT_HELP_VIDEO).toMatch(/!video\b/);
    expect(SHORT_HELP_VIDEO).not.toMatch(/!imagine\b/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "help-menu-"));
    dirs.push(dir);
    const file = path.join(dir, "imagine-toggle.json");
    writeImagineToggle(file, { image: false, video: false, updatedAt: "2026-10-12T14:06:00.000Z" });
    const off = engineWith(loaded, file);
    await off.engine.processEvent(message("off", "!help"));
    expect(off.client.sent[0]?.text).toBe(`@alice ${SHORT_HELP_OFF}`);
    expect(off.client.sent[0]?.text).not.toMatch(/!imagine|!video|\(off\)|Newer encryption/);

    await off.engine.processEvent(message("all-off", "!help all"));
    const full = off.client.sent[1]?.text ?? "";
    expect(full).toContain("!imagine <prompt> — image on grok.com/imagine (off)");
    expect(full).toContain("!video <prompt> — short video on grok.com/imagine (off)");
    expect(full).toMatch(/!catchup/);
    expect(full).toMatch(/!commands/);

    writeImagineToggle(file, { image: true, video: true, updatedAt: "2026-10-12T15:00:00.000Z" });
    await off.engine.processEvent(message("on", "!help"));
    expect(off.client.sent[2]?.text).toBe(`@alice ${SHORT_HELP}`);
    expect(off.client.sent[2]?.text).toMatch(/!imagine/);
    expect(off.client.sent[2]?.text).toMatch(/!video/);

    writeImagineToggle(file, { image: true, video: false, updatedAt: "2026-10-12T16:00:00.000Z" });
    await off.engine.processEvent(message("image", "!help"));
    expect(off.client.sent[3]?.text).toBe(`@alice ${SHORT_HELP_IMAGE}`);

    writeImagineToggle(file, { image: false, video: true, updatedAt: "2026-10-12T17:00:00.000Z" });
    await off.engine.processEvent(message("video", "!help"));
    expect(off.client.sent[4]?.text).toBe(`@alice ${SHORT_HELP_VIDEO}`);
    expect(off.client.sent).toHaveLength(5);
  });

  it("keeps bare !help on the old help text when help_short is omitted", async () => {
    const loaded = loadDefaults("config/default.yaml");
    const withoutShort = { ...loaded, help_short: undefined };
    const { engine, client } = engineWith(withoutShort);
    await engine.processEvent(message("legacy", "!help"));
    expect(client.sent[0]?.text).toBe(`@alice ${loaded.help.trim()}`);
  });
});
