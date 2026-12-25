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
import {
  canAnnounceIn,
  deliverPendingAnnouncement,
  selectAnnouncementGroups,
  startReleaseAnnouncements,
} from "../src/update/announce.js";
import { applyEnvFile, loadUpdateConfig } from "../src/update/config.js";
import { planModuleSwap } from "../src/update/host.js";
import { nextTickTrigger, peekNextRequest, takeNextRequest, writeRequest } from "../src/update/requests.js";
import {
  notesFromChangelog,
  notesFromCommits,
  prepareRelease,
  suggestBump,
  parseChangelog,
} from "../src/update/changelog.js";
import { executeOwnerUpdateCommand } from "../src/update/chat.js";
import { bumpSemver, formatStatusVersion } from "../src/update/semver.js";
import { emptyState, loadState, saveState } from "../src/update/state.js";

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
    expect(canAnnounceIn("g2029561975647150382", () => false)).toBe(false);
    expect(canAnnounceIn("g2029561975647150382", () => true)).toBe(true);
    expect(canAnnounceIn("111", () => false)).toBe(true);
    expect(canAnnounceIn("111-222", () => true)).toBe(false);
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

  it("keeps a pause written while the posts are going out", async () => {
    const dir = temp();
    const sha = "abc1234abc1234abc1234abc1234abc1234abc12";
    const state = emptyState();
    state.currentSha = "old";
    state.pendingAnnounce = { sha, version: "1.1.0", at: "t", source: "auto" };
    saveState(dir, state);
    fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "## Unreleased\n\n### Public\n\n- A note.\n");
    await deliverPendingAnnouncement({
      root: dir,
      stateDir: dir,
      ownerId: "owner",
      configuredOwnerId: "owner",
      globalAdminIds: [],
      groups: [{ id: "111", adminIds: [] }],
      commitSubjects: [],
      gapMs: 0,
      sleep: async () => {},
      send: async () => {
        const latest = loadState(dir);
        latest.pin = { at: "t", reason: "Paused by the owner." };
        latest.currentSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
        saveState(dir, latest);
      },
    });
    const saved = loadState(dir);
    expect(saved.pin?.reason).toMatch(/paused/i);
    expect(saved.currentSha).toMatch(/^e+$/);
    expect(saved.pendingAnnounce).toBeUndefined();
    expect(saved.announcedGroups[sha]).toEqual(["111"]);
  });

  it("posts a note that was saved after the process had already looked", async () => {
    const dir = temp();
    fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "## Unreleased\n\n### Public\n\n- Hello.\n");
    const sent: string[] = [];
    const handle = startReleaseAnnouncements({
      root: dir,
      stateDir: dir,
      ownerId: "owner",
      globalAdminIds: [],
      pollMs: 20,
      groups: () => [{ id: "111", adminIds: [] }],
      sendMessage: async (id) => {
        sent.push(id);
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(sent).toEqual([]);
      const state = emptyState();
      state.pendingAnnounce = {
        sha: "abc1234abc1234abc1234abc1234abc1234abc12",
        version: "1.1.0",
        at: "t",
        source: "auto",
      };
      saveState(dir, state);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(sent).toEqual(["111"]);
    } finally {
      handle.stop();
    }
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

describe("updater safety", () => {
  it("quotes the service control command so systemd keeps the arguments", () => {
    const unit = fs.readFileSync("deploy/systemd/x-combot-update.service.in", "utf8");
    expect(unit).toContain(
      'Environment="XCOMBOT_UPDATE_SYSTEMCTL=/usr/bin/sudo -n /usr/local/sbin/xcombot-service-ctl"',
    );
  });

  it("installs the saved build dependencies on rollback and restores the backup after a failed switch", () => {
    expect(
      planModuleSwap({ npmCi: false, restoreModules: true, hasBackup: false, hasStaged: true }),
    ).toBe("install-staged");
    expect(
      planModuleSwap({ npmCi: false, restoreModules: true, hasBackup: true, hasStaged: true }),
    ).toBe("restore-backup");
    expect(planModuleSwap({ npmCi: true, restoreModules: false, hasBackup: false, hasStaged: true })).toBe(
      "install-staged",
    );
    expect(planModuleSwap({ npmCi: false, restoreModules: false, hasBackup: false, hasStaged: true })).toBe("keep");
  });

  it("lets an env file fill unset updater settings without overriding the process", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcombot-env-"));
    fs.writeFileSync(
      path.join(dir, ".env"),
      "XCOMBOT_UPDATE_BRANCH=develop\nXCOMBOT_UPDATE_KEEP=2\n",
    );
    const env: NodeJS.ProcessEnv = { XCOMBOT_UPDATE_KEEP: "9" };
    applyEnvFile(path.join(dir, ".env"), env);
    const config = loadUpdateConfig(env, dir);
    expect(config.branch).toBe("develop");
    expect(config.keepBuilds).toBe(9);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leaves a queued request in place during a dry run", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcombot-req-"));
    writeRequest(dir, { id: "abc", action: "update-now", at: "2026-12-09T00:00:00.000Z", source: "chat" });
    expect(nextTickTrigger(dir, true)).toEqual({ kind: "update-now" });
    expect(peekNextRequest(dir)?.action).toBe("update-now");
    expect(takeNextRequest(dir)?.action).toBe("update-now");
    expect(peekNextRequest(dir)).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips an invalid request and keeps the next valid one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcombot-req-"));
    const requests = path.join(dir, "requests");
    fs.mkdirSync(requests);
    fs.writeFileSync(path.join(requests, "2026-12-09T00-00-00-000Z-bad.json"), "{");
    writeRequest(dir, { id: "abc", action: "update-now", at: "2026-12-09T00:00:01.000Z", source: "chat" });
    expect(nextTickTrigger(dir, false)).toEqual({ kind: "update-now" });
    fs.rmSync(dir, { recursive: true, force: true });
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
