import fs from "node:fs";
import path from "node:path";

export interface HistoryEntry {
  sha: string;
  version: string;
  at: string;
  result: "success" | "failed" | "rolled-back";
  action: "deploy" | "rollback";
  note?: string;
}

export interface KeptBuild {
  sha: string;
  version: string;
  builtAt: string;
  lockHash: string;
}

export interface PendingAnnounce {
  sha: string;
  version: string;
  previousSha?: string;
  at: string;
  source: "auto" | "update-now";
}

export interface UpdateState {
  version: 1;
  branch: string;
  currentSha?: string;
  currentVersion?: string;
  knownGoodSha?: string;
  knownGoodVersion?: string;
  pin?: { at: string; reason: string };
  bad: { sha: string; at: string; reason: string }[];
  history: HistoryEntry[];
  builds: KeptBuild[];
  /** Commits already posted to groups. */
  announcedShas: string[];
  /** Group ids that already received a given commit. */
  announcedGroups: Record<string, string[]>;
  pendingAnnounce?: PendingAnnounce;
  /** Missing means announcements are on. */
  announceEnabled?: boolean;
  lastNoticeKey?: string;
}

export function emptyState(branch = "main"): UpdateState {
  return {
    version: 1,
    branch,
    bad: [],
    history: [],
    builds: [],
    announcedShas: [],
    announcedGroups: {},
  };
}

export function statePath(stateDir: string): string {
  return path.join(stateDir, "state.json");
}

export function loadState(stateDir: string, branch = "main"): UpdateState {
  const file = statePath(stateDir);
  if (!fs.existsSync(file)) return emptyState(branch);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UpdateState>;
    const base = emptyState(typeof raw.branch === "string" && raw.branch ? raw.branch : branch);
    return {
      ...base,
      ...raw,
      version: 1,
      bad: Array.isArray(raw.bad) ? raw.bad : [],
      history: Array.isArray(raw.history) ? raw.history : [],
      builds: Array.isArray(raw.builds) ? raw.builds : [],
      announcedShas: Array.isArray(raw.announcedShas) ? raw.announcedShas : [],
      announcedGroups: raw.announcedGroups && typeof raw.announcedGroups === "object" ? raw.announcedGroups : {},
    };
  } catch {
    return emptyState(branch);
  }
}

export function saveState(stateDir: string, state: UpdateState): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = statePath(stateDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function pushHistory(state: UpdateState, entry: HistoryEntry, cap = 40): void {
  state.history.unshift(entry);
  if (state.history.length > cap) state.history.length = cap;
}

export function rememberBuild(state: UpdateState, build: KeptBuild, keep: number): string[] {
  state.builds = [build, ...state.builds.filter((row) => row.sha !== build.sha)];
  state.builds.sort((a, b) => (a.builtAt < b.builtAt ? 1 : -1));
  const dropped = state.builds.slice(keep).map((row) => row.sha);
  state.builds = state.builds.slice(0, keep);
  return dropped;
}

export function markBad(state: UpdateState, sha: string, at: string, reason: string): void {
  state.bad = [{ sha, at, reason }, ...state.bad.filter((row) => row.sha !== sha)].slice(0, 30);
}

export function isBad(state: UpdateState, sha: string): boolean {
  return state.bad.some((row) => row.sha === sha);
}

/**
 * Exclusive lock. A dead pid does not block the next run.
 * The returned function removes the lock.
 */
export function acquireLock(lockPath: string): () => void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Already released.
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      const recorded = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
      if (Number.isInteger(recorded) && recorded > 0 && pidAlive(recorded)) {
        const busy = new Error("Another update is already running.");
        (busy as NodeJS.ErrnoException).code = "ELOCKED";
        throw busy;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // The other run released it between the checks.
      }
    }
  }
  throw new Error("Could not acquire the update lock.");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function lockPathFor(stateDir: string): string {
  return path.join(stateDir, "updater.lock");
}
