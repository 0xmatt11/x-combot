import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { annotateImagineHelp, writeImagineToggle } from "../src/bot/imagine-toggle.js";
import { loadDefaults, resolveConversationConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import type { DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const groupId = "1578398451921985538";

/** What bare !help posts, before the @handle prefix. */
const SHORT_HELP = [
  "!ask — ask the bot, or reply to it",
  "!rules — group rules",
  "!summarize / !catchup — recap this chat",
  "!search / !quote — find or save a line",
  "Newer encryption — messages that failed to decrypt now show up",
  "!imagine — make an image",
  "!video — short video",
  "!voice — speak a line",
  "!troll @user — roast someone",
  "!xp / !top — level and leaderboard",
  "!leaderboard / !halloffame — season board",
  "!games — game list",
  "!milady / !meow — a meme or a kitten",
  "!help all — every command (!commands)",
  "More questions: https://github.com/0xmatt11/x-combot",
].join("\n");

const stores: Store[] = [];
const dirs: string[] = [];

afterEach(() => {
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

describe("short !help menu", () => {
  it("is a short list and keeps the full catalog on !help all", () => {
    const loaded = loadDefaults("config/default.yaml");
    const menu = loaded.help_short?.trim() ?? "";
    expect(menu).toBe(SHORT_HELP);
    expect(menu.length).toBeLessThan(1000);
    expect(menu.endsWith("https://github.com/0xmatt11/x-combot")).toBe(true);

    const commandLines = menu.split("\n").filter((line) => line.startsWith("!"));
    expect(commandLines.length).toBeGreaterThanOrEqual(8);
    expect(commandLines.length).toBeLessThanOrEqual(16);
    for (const line of menu.split("\n")) {
      expect(line.length).toBeLessThan(80);
    }

    expect(menu).not.toMatch(/yeag|MILADY_AUTO|Saying milady|in-bot workers|15 minutes|Admin commands/i);
    expect(menu).not.toMatch(/!warn|!auth|!status|!purge/);
    expect(loaded.help).toMatch(/Saying milady in any case/);
    expect(loaded.help).toMatch(/Admin commands: !admin/);
    expect(loaded.admin_help).toMatch(/!warn @user/);
    expect(loaded.help_short).not.toMatch(/!warn @user/);

    const custom = resolveConversationConfig(loaded, { help: "custom full list" });
    expect(custom.help).toBe("custom full list");
    expect(custom.helpShort).toBe(SHORT_HELP);
  });

  it("posts the short menu for !help and the full list for !help all and !commands", async () => {
    const loaded = loadDefaults("config/default.yaml");
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    const engine = new ModerationEngine(store, client, {
      botUserId: "bot-1",
      ownerId: "owner-1",
      globalAdminIds: [],
      defaults: loaded,
    });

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
  });

  it("marks !imagine and !video on the short menu when they are off", async () => {
    const loaded = loadDefaults("config/default.yaml");
    const marked = annotateImagineHelp(SHORT_HELP, { image: false, video: true });
    expect(marked).toContain("!imagine — make an image (off)");
    expect(marked).toContain("!video — short video\n");
    expect(marked).not.toMatch(/!video — short video \(off\)/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "help-menu-"));
    dirs.push(dir);
    const file = path.join(dir, "imagine-toggle.json");
    writeImagineToggle(file, { image: false, video: false, updatedAt: "2026-10-12T14:06:00.000Z" });
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    const engine = new ModerationEngine(
      store,
      client,
      { botUserId: "bot-1", ownerId: "owner-1", globalAdminIds: [], defaults: loaded },
      undefined,
      { imagineTogglePath: file },
    );
    await engine.processEvent(message("off", "!help"));
    const text = client.sent[0]?.text ?? "";
    expect(text).toContain("!imagine — make an image (off)");
    expect(text).toContain("!video — short video (off)");
    expect(text).toContain("https://github.com/0xmatt11/x-combot");
    expect(client.sent).toHaveLength(1);
  });

  it("keeps bare !help on the old help text when help_short is omitted", async () => {
    const loaded = loadDefaults("config/default.yaml");
    const withoutShort = { ...loaded, help_short: undefined };
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    const engine = new ModerationEngine(store, client, {
      botUserId: "bot-1",
      ownerId: "owner-1",
      globalAdminIds: [],
      defaults: withoutShort,
    });
    await engine.processEvent(message("legacy", "!help"));
    expect(client.sent[0]?.text).toBe(`@alice ${loaded.help.trim()}`);
  });
});
