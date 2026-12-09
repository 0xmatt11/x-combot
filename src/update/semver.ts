/** `package.json` `version` is the only version number. Tags and chat text are derived from it. */
export const BASELINE_VERSION = "1.0.0";

const SEMVER_RE = /^(?:v)?(\d+)\.(\d+)\.(\d+)$/;

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

export type ReleaseBump = "major" | "minor" | "patch";

export function parseSemver(value: string | undefined | null): SemVer | undefined {
  if (!value) return undefined;
  const match = SEMVER_RE.exec(value.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function formatSemver(version: SemVer): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** Missing or non-semver package versions stay on the baseline instead of showing a bare major. */
export function coercePackageVersion(version: string | undefined | null): string {
  const parsed = parseSemver(version ?? "");
  return parsed ? formatSemver(parsed) : BASELINE_VERSION;
}

/** Chat and history label. `1.2.3` and `v1.2.3` both become `v1.2.3`. */
export function formatReleaseLabel(version: string | undefined | null): string | undefined {
  const parsed = parseSemver(version ?? "");
  if (!parsed) {
    const cleaned = version?.trim();
    return cleaned ? cleaned : undefined;
  }
  return `v${formatSemver(parsed)}`;
}

export function formatStatusVersion(version?: string, sha?: string): string | undefined {
  const label = formatReleaseLabel(version);
  const short = sha?.trim();
  if (label && short) return `Version: ${label} ${short}`;
  if (label) return `Version: ${label}`;
  if (short) return `Version: ${short}`;
  return undefined;
}

export function bumpSemver(current: string, bump: ReleaseBump): string {
  const parsed = parseSemver(current);
  if (!parsed) throw new Error(`Not a semver version: ${current}`);
  if (bump === "major") return formatSemver({ major: parsed.major + 1, minor: 0, patch: 0 });
  if (bump === "minor") return formatSemver({ major: parsed.major, minor: parsed.minor + 1, patch: 0 });
  return formatSemver({ major: parsed.major, minor: parsed.minor, patch: parsed.patch + 1 });
}

export function shortSha(sha: string | undefined): string {
  const trimmed = sha?.trim() ?? "";
  return /^[0-9a-f]{7,40}$/i.test(trimmed) ? trimmed.slice(0, 7) : trimmed.slice(0, 7);
}

export function sameVersion(left: string | undefined, right: string | undefined): boolean {
  const a = parseSemver(left ?? "");
  const b = parseSemver(right ?? "");
  if (!a || !b) return false;
  return a.major === b.major && a.minor === b.minor && a.patch === b.patch;
}
