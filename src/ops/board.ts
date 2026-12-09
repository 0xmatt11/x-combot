import { formatBytes, type DiskUsage } from "./disk.js";
import { displayHandle, maskGroup, redactLine } from "./redact.js";
import { formatUptime, formatZonedDate, formatZonedTime } from "./time.js";
import { describeToken } from "./token.js";

export interface StatusBoard {
  nowMs: number;
  timezone: string;
  startedAtMs: number;
  version?: string;
  sha?: string;
  /** `connected`, `down`, `off`, or a short pipeline word. */
  stream: string;
  lastEventAtMs?: number;
  tokenExpiresAtMs?: number;
  groups: { id: string; count: number; lastAtMs: number }[];
  commands: { name: string; count: number }[];
  recentErrors: number;
  disk?: DiskUsage;
  hall: string[];
  logTail: string[];
}

export function renderStatusBoard(board: StatusBoard): string {
  const zone = board.timezone;
  const token = describeToken(board.nowMs, board.tokenExpiresAtMs);
  const lines = [
    `x-combot  ${formatZonedDate(board.nowMs, zone)}  ${formatZonedTime(board.nowMs, zone)}`,
    `Up ${formatUptime(board.nowMs - board.startedAtMs)}   ${versionLabel(board)}`,
    `Stream: ${board.stream}`,
    `Last event: ${board.lastEventAtMs ? formatZonedTime(board.lastEventAtMs, zone) : "none yet"}`,
    tokenLine(token),
    diskLine(board.disk),
    `Errors in the last hour: ${board.recentErrors}`,
    "",
    "Groups",
    ...groupLines(board, zone),
    "",
    "Commands",
    ...commandLines(board),
    "",
    "Hall of fame",
    ...(board.hall.length > 0 ? board.hall.map((line) => `  ${line}`) : ["  none yet"]),
    "",
    "Log",
    ...(board.logTail.length > 0
      ? board.logTail.map((line) => `  ${clip(redactLine(line), 120)}`)
      : ["  (empty)"]),
  ];
  return lines.join("\n");
}

function versionLabel(board: StatusBoard): string {
  const version = board.version?.trim();
  const sha = board.sha?.trim();
  if (version && sha) return `v${version} ${sha}`;
  if (version) return `v${version}`;
  if (sha) return sha;
  return "version n/a";
}

function tokenLine(token: { ageMs?: number; refreshInMs?: number }): string {
  if (token.ageMs === undefined || token.refreshInMs === undefined) return "Token: age n/a";
  const refresh =
    token.refreshInMs <= 0 ? "refresh due" : `refresh in ${formatUptime(token.refreshInMs)}`;
  return `Token: age ~${formatUptime(token.ageMs)} (2h estimate), ${refresh}`;
}

function diskLine(disk: DiskUsage | undefined): string {
  if (!disk) return "Disk: n/a";
  return `Disk: ${formatBytes(disk.freeBytes)} free, ${disk.usedPercent.toFixed(0)}% used`;
}

function groupLines(board: StatusBoard, zone: string): string[] {
  if (board.groups.length === 0) return ["  no messages yet"];
  return board.groups.map(
    (group) =>
      `  ${maskGroup(group.id)}  ${group.count} msgs  last ${formatZonedTime(group.lastAtMs, zone)}`,
  );
}

function commandLines(board: StatusBoard): string[] {
  if (board.commands.length === 0) return ["  none yet"];
  return board.commands.map((row) => `  !${row.name}  ${row.count}`);
}

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export function hallLine(season: string, username: string | undefined, xp: number): string {
  return `${season}  ${displayHandle(username)}  ${xp} xp`;
}
