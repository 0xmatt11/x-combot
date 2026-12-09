import fs from "node:fs";
import path from "node:path";
import { isAdmin } from "../bot/parser.js";
import { isGroupConversation } from "../x/client.js";
import { formatGroupAnnouncement } from "./announce-text.js";
import { notesForDeploy, parseChangelog, type ChangelogEntry } from "./changelog.js";
import { loadUpdateConfig } from "./config.js";
import { drainOwnerOutbox } from "./notify.js";
import { createGitHost } from "./host.js";
import { loadState, saveState } from "./state.js";
import { coercePackageVersion } from "./semver.js";

export interface AnnounceGroup {
  id: string;
  adminIds: readonly string[];
}

/**
 * Groups where the resolved owner is an admin in the bot's admin lists.
 * One-to-one conversation ids are not groups.
 */
export function selectAnnouncementGroups(input: {
  ownerId?: string;
  configuredOwnerId?: string;
  globalAdminIds: readonly string[];
  groups: readonly AnnounceGroup[];
  excludeIds?: readonly string[];
}): string[] {
  const ownerId = input.ownerId?.trim();
  if (!ownerId) return [];
  const configured = input.configuredOwnerId?.trim() || ownerId;
  const exclude = new Set(input.excludeIds ?? []);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const group of input.groups) {
    const id = group.id.trim();
    if (!id || seen.has(id) || exclude.has(id)) continue;
    if (!isGroupConversation(id)) continue;
    if (!isAdmin(ownerId, configured, [...input.globalAdminIds], [...group.adminIds])) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export async function resolveOwnerId(input: {
  configuredOwnerId?: string;
  lookupUsername?: string;
  lookup?: (username: string) => Promise<{ id: string } | undefined>;
}): Promise<string | undefined> {
  const configured = input.configuredOwnerId?.trim();
  if (configured) return configured;
  const username = input.lookupUsername?.trim().replace(/^@/, "");
  if (!username || !input.lookup) return undefined;
  const user = await input.lookup(username);
  return user?.id?.trim() || undefined;
}

export function readPackageVersion(root: string): string {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown };
    return coercePackageVersion(typeof raw.version === "string" ? raw.version : undefined);
  } catch {
    return coercePackageVersion(undefined);
  }
}

export function readChangelogEntries(root: string, version: string): ChangelogEntry[] {
  const file = path.join(root, "CHANGELOG.md");
  if (!fs.existsSync(file)) return [];
  return notesForDeploy(parseChangelog(fs.readFileSync(file, "utf8")), version);
}

export function previewAnnouncement(root: string, stateDir: string): string {
  const state = loadState(stateDir);
  const version = state.pendingAnnounce?.version ?? state.currentVersion ?? readPackageVersion(root);
  const sha = state.pendingAnnounce?.sha ?? state.currentSha ?? "";
  return formatGroupAnnouncement({
    version,
    sha,
    entries: readChangelogEntries(root, version),
  });
}

export async function deliverPendingAnnouncement(input: {
  root: string;
  stateDir: string;
  ownerId?: string;
  configuredOwnerId?: string;
  globalAdminIds: readonly string[];
  groups: readonly AnnounceGroup[];
  excludeIds?: readonly string[];
  send: (conversationId: string, text: string) => Promise<void>;
  gapMs?: number;
  maxGroups?: number;
  sleep?: (ms: number) => Promise<void>;
  commitSubjects?: string[];
  isStopped?: () => boolean;
}): Promise<{ posted: number; text?: string }> {
  const state = loadState(input.stateDir);
  const pending = state.pendingAnnounce;
  if (!pending) return { posted: 0 };
  if (state.announceEnabled === false) return { posted: 0 };
  if (state.announcedShas.includes(pending.sha)) {
    delete state.pendingAnnounce;
    saveState(input.stateDir, state);
    return { posted: 0 };
  }
  let subjects = input.commitSubjects;
  if (!subjects) {
    try {
      const host = createGitHost(loadUpdateConfig(process.env, input.root));
      subjects = await host.commitSubjects(pending.previousSha, pending.sha);
    } catch {
      subjects = [];
    }
  }
  const entries = readChangelogEntries(input.root, pending.version);
  const text = formatGroupAnnouncement({
    version: pending.version,
    sha: pending.sha,
    entries,
    commitSubjects: entries.length > 0 ? [] : subjects,
  });
  const all = selectAnnouncementGroups(input);
  const pendingIds = all.filter((id) => !alreadyPosted(state, pending.sha, id));
  const gap = input.gapMs ?? 2000;
  const max = input.maxGroups ?? 30;
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let posted = 0;
  for (const id of pendingIds.slice(0, max)) {
    if (input.isStopped?.()) break;
    if (posted > 0) await sleep(gap);
    if (input.isStopped?.()) break;
    try {
      await input.send(id, text);
      const prior = state.announcedGroups[pending.sha] ?? [];
      state.announcedGroups[pending.sha] = [...prior, id];
      posted += 1;
    } catch {
      // One group failing does not stop the others. The commit is not marked done.
    }
  }
  const done = all.length === 0 || all.every((id) => (state.announcedGroups[pending.sha] ?? []).includes(id));
  if (done) {
    if (!state.announcedShas.includes(pending.sha)) state.announcedShas.push(pending.sha);
    state.announcedShas = state.announcedShas.slice(-20);
    delete state.pendingAnnounce;
  }
  saveState(input.stateDir, state);
  return { posted, text };
}

function alreadyPosted(state: { announcedGroups: Record<string, string[]> }, sha: string, id: string): boolean {
  return (state.announcedGroups[sha] ?? []).includes(id);
}

export function startReleaseAnnouncements(input: {
  root: string;
  stateDir?: string;
  ownerId?: string;
  globalAdminIds: readonly string[];
  groups: () => readonly AnnounceGroup[];
  excludeIds?: () => readonly string[];
  sendMessage: (conversationId: string, text: string) => Promise<void>;
  sendDirectMessage?: (userId: string, text: string) => Promise<void>;
  lookupUsername?: string;
  lookup?: (username: string) => Promise<{ id: string } | undefined>;
}): { stop(): void } {
  let stopped = false;
  const paths = loadUpdateConfig(process.env, input.root);
  void run().catch(() => undefined);
  return {
    stop() {
      stopped = true;
    },
  };

  async function run(): Promise<void> {
    const ownerId = await resolveOwnerId({
      configuredOwnerId: input.ownerId,
      lookupUsername: input.lookupUsername ?? process.env.XCOMBOT_OWNER_USERNAME,
      lookup: input.lookup,
    });
    if (input.sendDirectMessage && ownerId) {
      await drainOwnerOutbox(path.join(paths.stateDir, "outbox"), (text) => input.sendDirectMessage!(ownerId, text));
    }
    await deliverPendingAnnouncement({
      root: input.root,
      stateDir: paths.stateDir,
      ownerId,
      configuredOwnerId: input.ownerId,
      globalAdminIds: input.globalAdminIds,
      groups: input.groups(),
      excludeIds: input.excludeIds?.(),
      send: input.sendMessage,
      gapMs: paths.announceGapMs,
      maxGroups: paths.announceMaxGroups,
      isStopped: () => stopped,
    });
  }
}
