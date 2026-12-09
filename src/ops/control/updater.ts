import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const UPDATER_MISSING = "Updater not installed";

/** True when the self-update scripts from the updater are on disk. This build does not import them. */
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
  const fromEnv = env.XCOMBOT_UPDATE_STATE_DIR?.trim();
  const dir = fromEnv ? path.resolve(fromEnv) : path.join(resolvedRoot, ".xcombot-updater");
  const data = path.join(resolvedRoot, "data");
  if (dir === data || dir.startsWith(`${data}${path.sep}`)) return undefined;
  return dir;
}

export interface UpdateRequestFile {
  id: string;
  action: "update-now" | "rollback";
  ref?: string;
  at: string;
  source: "chat";
}

export function validUpdateRef(ref: string): boolean {
  return /^v?\d+\.\d+\.\d+$/.test(ref) || /^[0-9a-f]{7,40}$/i.test(ref);
}

export function writeUpdateRequest(stateDir: string, request: UpdateRequestFile): string {
  const dir = path.join(stateDir, "requests");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${request.at.replace(/[:.]/g, "-")}-${request.id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(request)}\n`, { mode: 0o600 });
  return file;
}

export function queueUpdateRequest(root: string, env: NodeJS.ProcessEnv, now = new Date()): { ok: boolean; message: string } {
  const dir = updaterStateDir(root, env);
  if (!dir) return { ok: false, message: UPDATER_MISSING };
  writeUpdateRequest(dir, {
    id: randomBytes(4).toString("hex"),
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
  writeUpdateRequest(dir, {
    id: randomBytes(4).toString("hex"),
    action: "rollback",
    ...(clean ? { ref: clean.replace(/^v/, "") } : {}),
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
  const state = readState(dir);
  if (!state) return empty;
  return {
    installed: true,
    paused: Boolean(state.pin && typeof state.pin === "object"),
    announceOn: state.announceEnabled !== false,
    ...(typeof state.currentVersion === "string" ? { version: state.currentVersion } : {}),
    ...(typeof state.currentSha === "string" ? { sha: state.currentSha } : {}),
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

function versionChoices(state: Record<string, unknown>): { label: string; ref: string }[] {
  const out: { label: string; ref: string }[] = [{ label: "Previous", ref: "" }];
  const seen = new Set<string>();
  const builds = Array.isArray(state.builds) ? state.builds : [];
  for (const row of builds) {
    if (!row || typeof row !== "object") continue;
    const version = (row as { version?: unknown }).version;
    if (typeof version !== "string" || !validUpdateRef(version) || seen.has(version)) continue;
    seen.add(version);
    out.push({ label: version, ref: version });
    if (out.length >= 8) break;
  }
  return out;
}

function historyEntries(state: Record<string, unknown>): UpdaterHistoryEntry[] {
  if (!Array.isArray(state.history)) return [];
  const out: UpdaterHistoryEntry[] = [];
  for (const row of state.history) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    if (typeof item.at !== "string" || typeof item.result !== "string") continue;
    out.push({
      sha: typeof item.sha === "string" ? item.sha.slice(0, 12) : "",
      version: typeof item.version === "string" ? item.version : "",
      at: item.at,
      result: item.result,
      action: typeof item.action === "string" ? item.action : "",
    });
  }
  return out;
}

function readState(dir: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function updateState(dir: string, mutate: (state: Record<string, unknown>) => void): boolean {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = acquireUpdaterLock(dir);
  if (!release) return false;
  const file = path.join(dir, "state.json");
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    let state: Record<string, unknown>;
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      state = parsed as Record<string, unknown>;
    } else {
      state = {
        version: 1,
        branch: "main",
        bad: [],
        history: [],
        builds: [],
        announcedShas: [],
        announcedGroups: {},
      };
    }
    mutate(state);
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The temp file was already renamed.
    }
    release();
  }
}

function acquireUpdaterLock(dir: string): (() => void) | undefined {
  const lock = path.join(dir, "updater.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lock);
        } catch {
          // Already released.
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return undefined;
      const recorded = Number.parseInt(fs.readFileSync(lock, "utf8").trim(), 10);
      if (Number.isInteger(recorded) && recorded > 0 && pidAlive(recorded)) return undefined;
      try {
        fs.unlinkSync(lock);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
