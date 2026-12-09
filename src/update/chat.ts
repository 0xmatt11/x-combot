import fs from "node:fs";
import path from "node:path";
import type { ParsedCommand } from "../bot/parser.js";
import { previewAnnouncement, readChangelogEntries, readPackageVersion } from "./announce.js";
import { notesFromChangelog, parseChangelog } from "./changelog.js";
import { resolveUpdatePaths } from "./config.js";
import { acquireLock, loadState, lockPathFor, saveState } from "./state.js";
import { formatReleaseLabel, shortSha } from "./semver.js";
import { newRequestId, writeRequest } from "./requests.js";

export async function executeOwnerUpdateCommand(input: {
  command: ParsedCommand;
  repoRoot: string;
  stateDir?: string;
  kick?: () => Promise<void>;
  now?: Date;
}): Promise<{ reply: string; ownerDm?: string }> {
  const paths = resolveUpdatePaths(input.repoRoot, input.stateDir);
  const command = input.command;
  if (command.name === "version") return versionReply(paths.root, paths.stateDir);
  if (command.name === "announce" && command.mode === "preview") {
    return { reply: previewAnnouncement(paths.root, paths.stateDir) };
  }
  if (command.name === "announce") return announceSwitch(paths.stateDir, command.mode);
  if (command.name === "updates") return updatesSwitch(paths.stateDir, command.mode);
  if (command.name === "update") return queueUpdate(paths.stateDir, input.kick, input.now);
  if (command.name === "rollback") return queueRollback(paths.stateDir, command.ref, input.kick, input.now);
  return { reply: "That update command was not recognized." };
}

function versionReply(root: string, stateDir: string): { reply: string; ownerDm?: string } {
  const state = loadState(stateDir);
  const version = state.currentVersion ?? readPackageVersion(root);
  const sha = state.currentSha ?? "";
  const label = formatReleaseLabel(version) ?? version;
  const commit = shortSha(sha);
  const entries = readChangelogEntries(root, version);
  const notes = notesFromChangelog(entries);
  const internal = entries.filter((entry) => entry.audience === "internal").map((entry) => entry.text);
  const lines = [`Running ${label}${commit ? ` (${commit})` : ""}.`];
  if (state.pin) lines.push("Automatic updates are paused.");
  for (const line of notes.lines) lines.push(`• ${line}`);
  const doc = fs.existsSync(path.join(root, "CHANGELOG.md"));
  return {
    reply: lines.join("\n"),
    ...(internal.length > 0 && doc
      ? { ownerDm: ["Internal notes for this version:", ...internal.map((line) => `• ${line}`)].join("\n") }
      : {}),
  };
}

function announceSwitch(stateDir: string, mode: "on" | "off" | "preview" | "status"): { reply: string } {
  if (mode === "preview") return { reply: "Preview is unavailable." };
  return withState(stateDir, (state) => {
    if (mode === "on") state.announceEnabled = true;
    if (mode === "off") state.announceEnabled = false;
    const on = state.announceEnabled !== false;
    return { reply: on ? "Release announcements are on." : "Release announcements are off." };
  });
}

function updatesSwitch(stateDir: string, mode: "pause" | "resume" | "status"): { reply: string } {
  return withState(stateDir, (state) => {
    if (mode === "pause") state.pin = { at: new Date().toISOString(), reason: "Paused by the owner." };
    if (mode === "resume") delete state.pin;
    return { reply: state.pin ? "Automatic updates are paused." : "Automatic updates are on." };
  });
}

async function queueUpdate(
  stateDir: string,
  kick: (() => Promise<void>) | undefined,
  now?: Date,
): Promise<{ reply: string }> {
  writeRequest(stateDir, {
    id: newRequestId(),
    action: "update-now",
    at: (now ?? new Date()).toISOString(),
    source: "chat",
  });
  await kick?.().catch(() => undefined);
  return { reply: "Update queued. It runs on the next check." };
}

async function queueRollback(
  stateDir: string,
  ref: string | undefined,
  kick: (() => Promise<void>) | undefined,
  now?: Date,
): Promise<{ reply: string }> {
  if (ref && !/^v?\d+\.\d+\.\d+$/.test(ref) && !/^[0-9a-f]{7,40}$/i.test(ref)) {
    return { reply: "Pass a version like 1.1.0 or a commit, or use !rollback for the previous one." };
  }
  writeRequest(stateDir, {
    id: newRequestId(),
    action: "rollback",
    ...(ref ? { ref } : {}),
    at: (now ?? new Date()).toISOString(),
    source: "chat",
  });
  await kick?.().catch(() => undefined);
  return { reply: ref ? "Rollback queued." : "Rollback to the previous version queued." };
}

function withState(stateDir: string, change: (state: ReturnType<typeof loadState>) => { reply: string }): { reply: string } {
  fs.mkdirSync(stateDir, { recursive: true });
  let release: (() => void) | undefined;
  try {
    release = acquireLock(lockPathFor(stateDir));
    const state = loadState(stateDir);
    const result = change(state);
    saveState(stateDir, state);
    return result;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOCKED") return { reply: "An update is already running. Try again in a minute." };
    throw error;
  } finally {
    release?.();
  }
}

export function internalNotes(root: string, version: string): string[] {
  const file = path.join(root, "CHANGELOG.md");
  if (!fs.existsSync(file)) return [];
  const doc = parseChangelog(fs.readFileSync(file, "utf8"));
  return doc.unreleased
    .concat(doc.releases.flatMap((release) => release.entries))
    .filter((entry) => entry.audience === "internal")
    .map((entry) => entry.text);
}
