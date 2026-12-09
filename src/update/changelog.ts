import { bumpSemver, coercePackageVersion, formatReleaseLabel, type ReleaseBump } from "./semver.js";
import {
  categoryFor,
  isPublicSafe,
  withoutInternalLeaks,
  type GenericCategory,
} from "./safety.js";

export interface ChangelogEntry {
  audience: "public" | "internal";
  text: string;
}

export interface ChangelogRelease {
  version: string;
  date?: string;
  entries: ChangelogEntry[];
}

export interface ChangelogDoc {
  preamble: string;
  unreleased: ChangelogEntry[];
  releases: ChangelogRelease[];
}

const UNRELEASED_RE = /^##\s+unreleased\s*$/i;
const RELEASE_RE = /^##\s+v?(\d+\.\d+\.\d+)\s*(?:[-—]\s*(\d{4}-\d{2}-\d{2}))?\s*$/i;
const PUBLIC_RE = /^###\s+public\s*$/i;
const INTERNAL_RE = /^###\s+internal\s*$/i;

export function parseChangelog(markdown: string): ChangelogDoc {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let preamble = "";
  let mode: "preamble" | "unreleased" | "release" = "preamble";
  let audience: "public" | "internal" | undefined;
  const unreleased: ChangelogEntry[] = [];
  const releases: ChangelogRelease[] = [];
  let current: ChangelogRelease | undefined;

  const push = (entry: ChangelogEntry) => {
    if (mode === "unreleased") unreleased.push(entry);
    else if (current) current.entries.push(entry);
  };

  for (const line of lines) {
    if (UNRELEASED_RE.test(line.trim())) {
      mode = "unreleased";
      audience = undefined;
      current = undefined;
      continue;
    }
    const release = RELEASE_RE.exec(line.trim());
    if (release) {
      mode = "release";
      audience = undefined;
      current = { version: coercePackageVersion(release[1]), date: release[2], entries: [] };
      releases.push(current);
      continue;
    }
    if (mode === "preamble") {
      preamble += `${line}\n`;
      continue;
    }
    if (PUBLIC_RE.test(line.trim())) {
      audience = "public";
      continue;
    }
    if (INTERNAL_RE.test(line.trim())) {
      audience = "internal";
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line.trim());
    if (!bullet) continue;
    push(classifyBullet(bullet[1] ?? "", audience));
  }

  return { preamble, unreleased, releases };
}

function classifyBullet(text: string, section: "public" | "internal" | undefined): ChangelogEntry {
  const tagged = /^(public|internal)\s*:\s*(.*)$/i.exec(text.trim());
  if (tagged) {
    return {
      audience: tagged[1]?.toLowerCase() === "internal" ? "internal" : "public",
      text: (tagged[2] ?? "").trim(),
    };
  }
  return { audience: section ?? "public", text: text.trim() };
}

export function entriesForVersion(doc: ChangelogDoc, version: string): ChangelogEntry[] {
  const wanted = coercePackageVersion(version);
  return doc.releases.find((release) => release.version === wanted)?.entries ?? [];
}

/**
 * Notes for a deploy. Unreleased wins when a merge has not been stamped yet.
 * Otherwise the section for the package version is used.
 */
export function notesForDeploy(doc: ChangelogDoc, version: string): ChangelogEntry[] {
  if (doc.unreleased.length > 0) return doc.unreleased;
  return entriesForVersion(doc, version);
}

export function suggestBump(doc: ChangelogDoc): Exclude<ReleaseBump, "major"> {
  return doc.unreleased.some((entry) => entry.audience === "public") ? "minor" : "patch";
}

export function stampUnreleased(markdown: string, version: string, date: string): string {
  const doc = parseChangelog(markdown);
  if (doc.unreleased.length === 0) {
    throw new Error("CHANGELOG Unreleased is empty. Add an entry before releasing.");
  }
  const label = formatReleaseLabel(version) ?? `v${coercePackageVersion(version)}`;
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = /^##\s+unreleased\s*$/im.exec(normalized);
  if (!match || match.index === undefined) {
    throw new Error("CHANGELOG is missing an Unreleased section.");
  }
  const start = match.index;
  const rest = normalized.slice(start + match[0].length);
  const next = /\n##\s+/.exec(rest);
  const block = next ? rest.slice(0, next.index) : rest;
  const after = next ? rest.slice(next.index) : "";
  const fresh = [
    "## Unreleased",
    "",
    "### Public",
    "",
    "### Internal",
    "",
    `## ${label} - ${date}`,
    block.replace(/^\n/, "\n").replace(/\s*$/, "\n"),
  ].join("\n");
  return `${normalized.slice(0, start)}${fresh}${after.startsWith("\n") ? after : `\n${after}`}`;
}

export interface PublicNotes {
  lines: string[];
  generic: GenericCategory[];
}

const PUBLIC_COMMIT = /^(?:feat\(public\)|public|\[public\])(?:\([^)]*\))?!?:?\s+(.+)$/i;
const SKIP_COMMIT = /^(?:chore|test|tests|ci|docs|build|style)(?:\([^)]*\))?!?:/i;
const SECURITY_COMMIT = /^(?:security|sec|harden)(?:\([^)]*\))?!?:/i;
const PERF_COMMIT = /^(?:perf|performance)(?:\([^)]*\))?!?:/i;
const FIX_COMMIT = /^(?:fix|bugfix|refactor)(?:\([^)]*\))?!?:/i;

export function notesFromChangelog(entries: readonly ChangelogEntry[]): PublicNotes {
  const internalTexts = entries.filter((entry) => entry.audience === "internal").map((entry) => entry.text);
  const lines: string[] = [];
  const generic: GenericCategory[] = [];
  const addGeneric = (category: GenericCategory) => {
    if (!generic.includes(category)) generic.push(category);
  };
  for (const entry of entries) {
    if (!entry.text.trim()) continue;
    if (entry.audience === "internal") {
      addGeneric(categoryFor(entry.text));
      continue;
    }
    if (!isPublicSafe(entry.text)) {
      addGeneric(categoryFor(entry.text));
      continue;
    }
    lines.push(trimLine(entry.text));
  }
  return { lines: withoutInternalLeaks(lines, internalTexts).slice(0, 8), generic };
}

/**
 * Commit subjects are not quoted. Only a subject explicitly tagged as a public
 * feature can become a bullet, and only after the same safety check.
 * chore, test, and ci commits are ignored.
 */
export function notesFromCommits(subjects: readonly string[]): PublicNotes {
  const lines: string[] = [];
  const generic: GenericCategory[] = [];
  const addGeneric = (category: GenericCategory) => {
    if (!generic.includes(category)) generic.push(category);
  };
  for (const subject of subjects) {
    const text = subject.trim();
    if (!text || SKIP_COMMIT.test(text)) continue;
    const tagged = PUBLIC_COMMIT.exec(text);
    if (tagged) {
      const feature = (tagged[1] ?? "").trim();
      if (feature && isPublicSafe(feature)) lines.push(trimLine(feature));
      else addGeneric(categoryFor(feature || text));
      continue;
    }
    if (SECURITY_COMMIT.test(text)) {
      addGeneric("Security improvements");
      continue;
    }
    if (PERF_COMMIT.test(text)) {
      addGeneric("Performance improvements");
      continue;
    }
    if (FIX_COMMIT.test(text)) {
      addGeneric("Bug fixes and stability improvements");
    }
  }
  return { lines: lines.slice(0, 8), generic };
}

export function notesForAnnouncement(
  entries: readonly ChangelogEntry[],
  subjects: readonly string[],
): PublicNotes {
  if (entries.length > 0) return notesFromChangelog(entries);
  return notesFromCommits(subjects);
}

function trimLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

export function prepareRelease(input: {
  markdown: string;
  currentVersion: string;
  bump: ReleaseBump;
  date: string;
}): { version: string; markdown: string; tag: string } {
  const version = bumpSemver(coercePackageVersion(input.currentVersion), input.bump);
  return {
    version,
    tag: `v${version}`,
    markdown: stampUnreleased(input.markdown, version, input.date),
  };
}
