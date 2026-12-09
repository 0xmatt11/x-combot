import { notesForAnnouncement, type ChangelogEntry } from "./changelog.js";
import { formatReleaseLabel, shortSha } from "./semver.js";
import type { GenericCategory } from "./safety.js";

export function formatLaunchLine(version: string, sha: string): string {
  const label = formatReleaseLabel(version) ?? "v1.0.0";
  const commit = shortSha(sha);
  return commit ? `x-combot ${label} (${commit}) just launched.` : `x-combot ${label} just launched.`;
}

export function formatGroupAnnouncement(input: {
  version: string;
  sha: string;
  entries: readonly ChangelogEntry[];
  commitSubjects?: readonly string[];
}): string {
  const notes = notesForAnnouncement(input.entries, input.commitSubjects ?? []);
  return joinAnnouncement(formatLaunchLine(input.version, input.sha), notes.lines, notes.generic);
}

export function joinAnnouncement(
  headline: string,
  lines: readonly string[],
  generic: readonly GenericCategory[],
): string {
  const parts = [headline];
  for (const line of lines) parts.push(`• ${line}`);
  for (const line of generic) parts.push(line);
  return parts.join("\n");
}
