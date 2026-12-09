import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { parseCommand } from "../src/bot/parser.js";
import { loadDefaults } from "../src/config.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";
import { formatGroupAnnouncement } from "../src/update/announce-text.js";
import { deliverPendingAnnouncement, selectAnnouncementGroups } from "../src/update/announce.js";
import {
  notesFromChangelog,
  notesFromCommits,
  prepareRelease,
  suggestBump,
  parseChangelog,
} from "../src/update/changelog.js";
import { executeOwnerUpdateCommand } from "../src/update/chat.js";
import { bumpSemver, formatStatusVersion } from "../src/update/semver.js";
import { emptyState, saveState } from "../src/update/state.js";

const INTERNAL = "patched src/update/host.ts token check and opened port 9";
const PUBLIC = "You can roll back from chat.";

describe("public release notes", () => {
  it("never leaks internal or unsafe lines into the group text", () => {
    const text = formatGroupAnnouncement({
      version: "1.1.0",
      sha: "abcdef1234567890abcdef1234567890abcdef12",
      entries: [
        { audience: "public", text: PUBLIC },
        { audience: "internal", text: INTERNAL },
        { audience: "public", text: "fixed src/bot/engine.ts auth bypass" },
      ],
    });
    expect(text.startsWith("x-combot v1.1.0 (abcdef1) just launched.")).toBe(true);
    expect(text).toContain(PUBLIC);
    expect(text).toContain("Security improvements");
    expect(text).not.toContain("src/");
    expect(text).not.toContain("token");
    expect(text).not.toContain("port");
    expect(text).not.toContain("engine.ts");
    expect(text).not.toContain("bypass");
    expect(text).not.toContain("host.ts");
  });

  it("does not echo commit subjects unless they are tagged as a public feature", () => {
    const notes = notesFromCommits([
      "chore: tidy scripts",
      "test: cover rollback",
      "ci: run the secret scan",
      "fix: stop a double restart",
      "security: close an open relay",
      "perf: shorter startup",
      "feat: a private refactor of the poller",
      "feat(public): show the version in chat",
      "feat(public): patched src/secret.ts token",
    ]);
    expect(notes.lines).toEqual(["show the version in chat"]);
    expect(notes.generic).toContain("Bug fixes and stability improvements");
    expect(notes.generic).toContain("Security improvements");
    expect(notes.generic).toContain("Performance improvements");
    const rendered = notes.lines.join("\n") + notes.generic.join("\n");
    expect(rendered).not.toContain("double restart");
    expect(rendered).not.toContain("open relay");
    expect(rendered).not.toContain("secret.ts");
    expect(rendered).not.toContain("private refactor");
    expect(rendered).not.toContain("tidy scripts");
  });

  it("collapses an unsafe public changelog line", () => {
    const notes = notesFromChangelog([
      { audience: "public", text: "raise the flood_max_messages threshold" },
    ]);
    expect(notes.lines).toEqual([]);
    expect(notes.generic).toEqual(["Bug fixes and stability improvements"]);
  });
});

describe("versions", () => {
  it("bumps minor for features and patch for fixes, and stamps Unreleased", () => {
    const markdown = [
      "# Changelog",
      "",
      "## Unreleased",
      "",
      "### Public",
      "",
      "- A new command.",
      "",
      "### Internal",
      "",
      "- Reliability note.",
      "",
      "## v1.0.0 - 2026-12-09",
      "",
      "### Public",
      "",
      "- First release.",
      "",
    ].join("\n");
    expect(suggestBump(parseChangelog(markdown))).toBe("minor");
    const prepared = prepareRelease({
      markdown,
      currentVersion: "1.0.0",
      bump: "minor",
      date: "2026-12-09",
    });
    expect(prepared.version).toBe("1.1.0");
    expect(prepared.tag).toBe("v1.1.0");
    expect(prepared.markdown).toContain("## v1.1.0 - 2026-12-09");
    expect(prepared.markdown).toContain("- A new command.");
    const restamped = parseChangelog(prepared.markdown);
    expect(restamped.unreleased).toEqual([]);
    expect(restamped.releases[0]?.version).toBe("1.1.0");
    expect(bumpSemver("1.2.3", "patch")).toBe("1.2.4");
    expect(formatStatusVersion("1.0.0", "abc1234")).toBe("Version: v1.0.0 abc1234");
  });

  it("suggests a patch when Unreleased has no public notes", () => {
    const doc = parseChangelog("## Unreleased\n\n### Internal\n\n- Reliability only.\n");
    expect(suggestBump(doc)).toBe("patch");
  });
});

describe("announcement delivery", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function temp(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcombot-update-"));
    dirs.push(dir);
    return dir;
  }

  it("posts only where the owner is an admin, and skips one-to-one chats", () => {
    const groups = [
      { id: "111", adminIds: [] as string[] },
      { id: "222", adminIds: ["other"] },
      { id: "111-222", adminIds: [] as string[] },
      { id: "g2029561975647150382", adminIds: ["owner"] },
    ];
    expect(
      selectAnnouncementGroups({
        ownerId: "owner",
        configuredOwnerId: "owner",
        globalAdminIds: [],
        groups,
      }),
    ).toEqual(["111", "222", "g2029561975647150382"]);
    expect(
      selectAnnouncementGroups({
        ownerId: "other",
        configuredOwnerId: "owner",
        globalAdminIds: [],
        groups,
      }),
    ).toEqual(["222"]);
    expect(selectAnnouncementGroups({ ownerId: "", globalAdminIds: [], groups })).toEqual([]);
  });

  it("spaces posts and does not announce the same commit twice", async () => {
    const dir = temp();
    const sha = "abc1234abc1234abc1234abc1234abc1234abc12";
    const state = emptyState();
    state.pendingAnnounce = { sha, version: "1.1.0", at: "t", source: "auto" };
    state.announceEnabled = true;
    saveState(dir, state);
    fs.writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      "## Unreleased\n\n### Public\n\n- A clearer version line.\n",
    );
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.1.0" }));
    const sent: string[] = [];
    const gaps: number[] = [];
    const first = await deliverPendingAnnouncement({
      root: dir,
      stateDir: dir,
      ownerId: "owner",
      configuredOwnerId: "owner",
      globalAdminIds: [],
      groups: [
        { id: "111", adminIds: [] },
        { id: "222", adminIds: [] },
      ],
      send: async (id, text) => {
        sent.push(`${id}:${text}`);
      },
      gapMs: 25,
      sleep: async (ms) => {
        gaps.push(ms);
      },
      commitSubjects: ["chore: ignore me"],
    });
    expect(first.posted).toBe(2);
    expect(gaps).toEqual([25]);
    expect(sent[0]).toContain("x-combot v1.1.0");
    expect(sent[0]).toContain("A clearer version line.");
    expect(sent[0]).not.toContain("ignore me");
    const again = await deliverPendingAnnouncement({
      root: dir,
      stateDir: dir,
      ownerId: "owner",
      configuredOwnerId: "owner",
      globalAdminIds: [],
      groups: [{ id: "111", adminIds: [] }],
      send: async () => {
        throw new Error("should not post twice");
      },
      commitSubjects: [],
    });
    expect(again.posted).toBe(0);
  });

  it("does not post when announcements are off or the update was not a success", async () => {
    const dir = temp();
    const state = emptyState();
    state.announceEnabled = false;
    state.pendingAnnounce = {
      sha: "abc1234abc1234abc1234abc1234abc1234abc12",
      version: "1.1.0",
      at: "t",
      source: "auto",
    };
    saveState(dir, state);
    const off = await deliverPendingAnnouncement({
      root: dir,
      stateDir: dir,
      ownerId: "owner",
      globalAdminIds: [],
      groups: [{ id: "111", adminIds: [] }],
      send: async () => {
        throw new Error("disabled");
      },
      commitSubjects: [],
    });
    expect(off.posted).toBe(0);
  });
});

describe("owner commands", () => {
  const dirs: string[] = [];
  const stores: Store[] = [];
  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("previews the public text exactly", async () => {
    const dir = tempDir(dirs);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.2.0" }));
    fs.writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      `## Unreleased\n\n### Public\n\n- ${PUBLIC}\n\n### Internal\n\n- ${INTERNAL}\n`,
    );
    const preview = await executeOwnerUpdateCommand({
      command: { name: "announce", mode: "preview" },
      repoRoot: dir,
      stateDir: dir,
    });
    expect(preview.reply).toBe(
      formatGroupAnnouncement({
        version: "1.2.0",
        sha: "",
        entries: [
          { audience: "public", text: PUBLIC },
          { audience: "internal", text: INTERNAL },
        ],
      }),
    );
    expect(preview.reply).not.toContain(INTERNAL);
    expect(preview.ownerDm).toBeUndefined();
  });

  it("ignores update commands from anyone except the owner", async () => {
    const dir = tempDir(dirs);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
    fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "## Unreleased\n\n### Public\n\n- Hello.\n");
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    const owner: XUser = { id: "owner-1", username: "owner" };
    const alice: XUser = { id: "alice-1", username: "alice" };
    client.addUser(owner);
    client.addUser(alice);
    const defaults = loadDefaults("config/default.yaml");
    const config: BotRuntimeConfig = {
      botUserId: "bot-1",
      ownerId: owner.id,
      globalAdminIds: ["alice-1"],
      defaults,
    };
    const engine = new ModerationEngine(store, client, config, undefined, {
      update: { repoRoot: dir, stateDir: dir },
    });
    const group = "1578398451921985538";
    await engine.processEvent(message(group, alice, "!version", "a1"));
    await engine.processEvent(message(group, alice, "!announce preview", "a2"));
    expect(client.sent).toHaveLength(0);
    await engine.processEvent(message(group, owner, "!announce preview", "o1"));
    expect(client.sent.at(-1)?.text).toContain("x-combot v1.0.0");
    expect(client.sent.at(-1)?.text).not.toContain("src/");
    expect(parseCommand("!rollback 1.1.0")).toEqual({ name: "rollback", ref: "1.1.0" });
    expect(parseCommand("!updates pause")).toEqual({ name: "updates", mode: "pause" });
  });
});

function tempDir(dirs: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcombot-cmd-"));
  dirs.push(dir);
  return dir;
}

function message(conversationId: string, sender: XUser, text: string, id = `m-${text}`): DmEvent {
  return {
    id,
    eventType: "MessageCreate",
    conversationId,
    senderId: sender.id,
    sender,
    participantIds: [],
    participants: [],
    mentions: [],
    text,
  };
}
