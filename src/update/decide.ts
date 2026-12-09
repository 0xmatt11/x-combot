import { sameVersion } from "./semver.js";
import { isBad, type KeptBuild, type UpdateState } from "./state.js";

export type UpdateTrigger =
  | { kind: "auto" }
  | { kind: "update-now" }
  | { kind: "rollback"; ref?: string }
  | { kind: "pin"; reason?: string }
  | { kind: "unpin" };

export interface UpdateObservation {
  currentSha: string;
  currentVersion: string;
  remoteSha: string;
  remoteVersion: string;
  /** Deployed commit is an ancestor of the new tip. */
  fastForward: boolean;
  /** Fetched tip matches the public branch tip. */
  remoteVerified: boolean;
  dirtyPaths: string[];
  freeBytes: number;
  currentLockHash: string;
  remoteLockHash: string;
  kept: KeptBuild[];
}

export type SkipCode =
  | "up-to-date"
  | "pinned"
  | "bad-commit"
  | "dirty"
  | "disk"
  | "not-fast-forward"
  | "unverified-tip"
  | "unknown-target"
  | "build-not-kept";

export type UpdatePlan =
  | { action: "none"; code: SkipCode; reason: string; notify: boolean }
  | { action: "pin"; reason: string }
  | { action: "unpin"; reason: string }
  | { action: "deploy"; sha: string; version: string; npmCi: boolean; reason: string }
  | { action: "rollback"; sha: string; version: string; reason: string; manual: boolean };

const HEX = /^[0-9a-f]{7,40}$/i;

export function decide(input: {
  trigger: UpdateTrigger;
  state: UpdateState;
  observed: UpdateObservation;
  minFreeBuild: number;
  minFreeReuse: number;
  allowNonFastForward: boolean;
}): UpdatePlan {
  const { trigger, state, observed } = input;
  if (trigger.kind === "pin") {
    return { action: "pin", reason: trigger.reason?.trim() || "Automatic updates are paused." };
  }
  if (trigger.kind === "unpin") {
    return { action: "unpin", reason: "Automatic updates are on." };
  }
  if (trigger.kind === "rollback") {
    return planRollback(trigger.ref, state, observed);
  }

  const explicit = trigger.kind === "update-now";
  if (!explicit && state.pin) {
    return { action: "none", code: "pinned", reason: "Automatic updates are paused.", notify: false };
  }
  if (!observed.remoteVerified) {
    return {
      action: "none",
      code: "unverified-tip",
      reason: "The fetched tip does not match the public branch.",
      notify: true,
    };
  }
  if (observed.remoteSha === observed.currentSha) {
    return { action: "none", code: "up-to-date", reason: "Already on the latest commit.", notify: false };
  }
  if (isBad(state, observed.remoteSha)) {
    return {
      action: "none",
      code: "bad-commit",
      reason: "That commit failed once and will be skipped until a newer one is published.",
      notify: true,
    };
  }
  if (!observed.fastForward && !input.allowNonFastForward) {
    return {
      action: "none",
      code: "not-fast-forward",
      reason: "The new tip is not a fast-forward of the deployed commit.",
      notify: true,
    };
  }
  if (observed.dirtyPaths.length > 0) {
    return {
      action: "none",
      code: "dirty",
      reason: "The checkout has local edits, so it was left alone.",
      notify: true,
    };
  }
  const npmCi = observed.currentLockHash !== observed.remoteLockHash;
  const required = npmCi ? input.minFreeBuild : input.minFreeReuse;
  if (observed.freeBytes < required) {
    return {
      action: "none",
      code: "disk",
      reason: "Not enough free disk to build the new version.",
      notify: true,
    };
  }
  return {
    action: "deploy",
    sha: observed.remoteSha,
    version: observed.remoteVersion,
    npmCi,
    reason: explicit ? "Updating to the latest commit." : "A new commit is on the tracked branch.",
  };
}

function planRollback(ref: string | undefined, state: UpdateState, observed: UpdateObservation): UpdatePlan {
  if (observed.dirtyPaths.length > 0) {
    return {
      action: "none",
      code: "dirty",
      reason: "The checkout has local edits, so it was left alone.",
      notify: true,
    };
  }
  const target = resolveRollback(ref, state, observed);
  if (!target) {
    const kept = observed.kept.length > 0;
    return {
      action: "none",
      code: kept ? "unknown-target" : "build-not-kept",
      reason: ref
        ? "That version is not one of the saved builds."
        : "There is no saved build to roll back to.",
      notify: true,
    };
  }
  if (target.sha === observed.currentSha) {
    return { action: "none", code: "up-to-date", reason: "Already on that version.", notify: false };
  }
  return {
    action: "rollback",
    sha: target.sha,
    version: target.version,
    reason: `Rolling back to ${target.version}.`,
    manual: true,
  };
}

export function resolveRollback(
  ref: string | undefined,
  state: UpdateState,
  observed: UpdateObservation,
): { sha: string; version: string } | undefined {
  const kept = observed.kept;
  const current = observed.currentSha;
  if (!ref) {
    if (state.knownGoodSha && state.knownGoodSha !== current && kept.some((row) => row.sha === state.knownGoodSha)) {
      const row = kept.find((item) => item.sha === state.knownGoodSha);
      return row ? { sha: row.sha, version: row.version } : undefined;
    }
    const previous = state.history.find(
      (entry) => entry.result === "success" && entry.sha !== current && kept.some((row) => row.sha === entry.sha),
    );
    if (!previous) return undefined;
    const row = kept.find((item) => item.sha === previous.sha);
    return row ? { sha: row.sha, version: row.version } : undefined;
  }
  const trimmed = ref.trim();
  if (/^v?\d+\.\d+\.\d+$/.test(trimmed)) {
    const matches = kept
      .filter((row) => sameVersion(row.version, trimmed))
      .sort((a, b) => (a.builtAt < b.builtAt ? 1 : -1));
    const newest = matches[0];
    return newest ? { sha: newest.sha, version: newest.version } : undefined;
  }
  if (!HEX.test(trimmed)) return undefined;
  const prefix = trimmed.toLowerCase();
  const matches = kept.filter((row) => row.sha.toLowerCase().startsWith(prefix));
  if (matches.length !== 1) return undefined;
  return { sha: matches[0]!.sha, version: matches[0]!.version };
}

export function unexpectedDirty(paths: readonly string[], overlayRelPaths: readonly string[]): string[] {
  const allowed = new Set(overlayRelPaths.map(normalizeRel));
  return paths.map(normalizeRel).filter((rel) => rel && !allowed.has(rel));
}

export interface PorcelainEntry {
  /** Two-character porcelain status, such as ` M` or `??`. */
  code: string;
  path: string;
}

export function porcelainEntries(text: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const body = line.slice(3).trim();
    const renamed = body.includes(" -> ") ? body.split(" -> ").pop() ?? body : body;
    if (renamed) entries.push({ code, path: renamed });
  }
  return entries;
}

/** Paths `git check-ignore` may print for one porcelain path. */
export function ignoreKeys(value: string): string[] {
  const norm = normalizeRel(value);
  if (!norm) return [];
  const stripped = norm.replace(/\/+$/, "");
  return stripped && stripped !== norm ? [norm, stripped] : [norm];
}

/**
 * Local edits that should stop an update.
 * Untracked paths that git ignores are not edits. A tracked change still counts.
 * Overlay paths are allowed.
 */
export function localEditPaths(
  entries: readonly PorcelainEntry[],
  overlayRelPaths: readonly string[],
  ignoredUntracked: readonly string[] = [],
): string[] {
  const ignored = new Set(ignoredUntracked.flatMap((value) => ignoreKeys(value)));
  const paths = entries
    .filter((entry) => entry.code !== "??" || !ignoreKeys(entry.path).some((key) => ignored.has(key)))
    .map((entry) => entry.path);
  return unexpectedDirty(paths, overlayRelPaths);
}

export function normalizeRel(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function isProtectedRel(value: string): boolean {
  const rel = normalizeRel(value);
  if (!rel || rel.split("/").includes("..")) return true;
  return rel === ".env" || rel.startsWith(".env.") || rel === "data" || rel.startsWith("data/");
}

export function porcelainPaths(text: string): string[] {
  return porcelainEntries(text).map((entry) => entry.path);
}
