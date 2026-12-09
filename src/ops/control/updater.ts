import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveUpdatePaths } from "../../update/config.js";
import { newRequestId, writeRequest } from "../../update/requests.js";
import { acquireLock, loadState, lockPathFor, saveState, type UpdateState } from "../../update/state.js";

export const UPDATER_MISSING = "Updater not installed";

/** True when this checkout contains the self-updater. */
export function updaterInstalled(root: string): boolean {
  return (
    fs.existsSync(path.join(root, "scripts/xcombot-update.ts")) ||
    fs.existsSync(path.join(root, "src/update/requests.ts"))
  );
}

/**
 * Same directory the updater uses for request files.
 * Undefined when the updater is absent, or when the directory would sit inside data/.
 */
export function updaterStateDir(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!updaterInstalled(root)) return undefined;
  const resolvedRoot = path.resolve(root);
  const explicit = env.XCOMBOT_UPDATE_STATE_DIR?.trim() || path.join(resolvedRoot, ".xcombot-updater");
  try {
    return resolveUpdatePaths(root, explicit).stateDir;
  } catch {
    return undefined;
  }
}

export function validUpdateRef(ref: string): boolean {
  return /^v?\d+\.\d+\.\d+$/.test(ref) || /^[0-9a-f]{7,40}$/i.test(ref);
}

export function queueUpdateRequest(root: string, env: NodeJS.ProcessEnv, now = new Date()): { ok: boolean; message: string } {
  const dir = updaterStateDir(root, env);
  if (!dir) return { ok: false, message: UPDATER_MISSING };
  writeRequest(dir, {
    id: newRequestId(),
    action: "update-now",
    at: now.toISOString(),
    source: "chat",
  });
  return { ok: true, message: "Update queued. It runs on the next check." };
}

export function queueRollbackRequest(
  root: string,
  env: NodeJS.ProcessEnv,
  ref: string | undefined,
  now = new Date(),
): { ok: boolean; message: string } {
  const dir = updaterStateDir(root, env);
  if (!dir) return { ok: false, message: UPDATER_MISSING };
  const clean = ref?.trim();
  if (clean && !validUpdateRef(clean)) {
    return { ok: false, message: "Pass a version like 1.1.0 or a commit." };
  }
  writeRequest(dir, {
    id: newRequestId(),
    action: "rollback",
    ...(clean ? { ref: clean } : {}),
    at: now.toISOString(),
    source: "chat",
  });
  return { ok: true, message: clean ? "Rollback queued." : "Rollback to the previous version queued." };
}

export interface UpdaterHistoryEntry {
  sha: string;
  version: string;
  at: string;
  result: string;
  action: string;
}

export interface UpdaterSnapshot {
  installed: boolean;
  paused: boolean;
  announceOn: boolean;
  version?: string;
  sha?: string;
  versions: { label: string; ref: string }[];
  history: UpdaterHistoryEntry[];
}

export function readUpdater(root: string, env: NodeJS.ProcessEnv = process.env): UpdaterSnapshot {
  const empty: UpdaterSnapshot = {
    installed: updaterInstalled(root),
    paused: false,
    announceOn: true,
    versions: [],
    history: [],
  };
  const dir = updaterStateDir(root, env);
  if (!dir) return empty;
  const state = loadState(dir);
  return {
    installed: true,
    paused: Boolean(state.pin),
    announceOn: state.announceEnabled !== false,
    ...(state.currentVersion ? { version: state.currentVersion } : {}),
    ...(state.currentSha ? { sha: state.currentSha } : {}),
    versions: versionChoices(state),
    history: historyEntries(state),
  };
}

export function setUpdaterPin(root: string, env: NodeJS.ProcessEnv, paused: boolean, now = new Date()): string {
  const dir = updaterStateDir(root, env);
  if (!dir) return UPDATER_MISSING;
  const ok = updateState(dir, (state) => {
    if (paused) state.pin = { at: now.toISOString(), reason: "Paused by the owner." };
    else delete state.pin;
  });
  if (!ok) return "An update is already running. Try again in a minute.";
  return paused ? "Automatic updates are paused." : "Automatic updates are on.";
}

export function setUpdaterAnnounce(root: string, env: NodeJS.ProcessEnv, on: boolean): string {
  const dir = updaterStateDir(root, env);
  if (!dir) return UPDATER_MISSING;
  const ok = updateState(dir, (state) => {
    state.announceEnabled = on;
  });
  if (!ok) return "An update is already running. Try again in a minute.";
  return on ? "Release announcements are on." : "Release announcements are off.";
}

export function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function versionChoices(state: UpdateState): { label: string; ref: string }[] {
  const out: { label: string; ref: string }[] = [{ label: "Previous", ref: "" }];
  const seen = new Set<string>();
  for (const build of state.builds) {
    if (!validUpdateRef(build.version) || seen.has(build.version)) continue;
    seen.add(build.version);
    out.push({ label: build.version, ref: build.version });
    if (out.length >= 8) break;
  }
  return out;
}

function historyEntries(state: UpdateState): UpdaterHistoryEntry[] {
  return state.history
    .filter((row) => row.at && row.result)
    .map((row) => ({
      sha: row.sha.slice(0, 12),
      version: row.version,
      at: row.at,
      result: row.result,
      action: row.action,
    }));
}

function updateState(dir: string, mutate: (state: UpdateState) => void): boolean {
  let release: (() => void) | undefined;
  try {
    release = acquireLock(lockPathFor(dir));
    const state = loadState(dir);
    mutate(state);
    saveState(dir, state);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOCKED") return false;
    return false;
  } finally {
    release?.();
  }
}
