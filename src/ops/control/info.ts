import fs from "node:fs";
import path from "node:path";
import { spawn, type SpawnOptions } from "node:child_process";
import { formatBytes, diskUsage } from "../disk.js";
import { describeToken } from "../token.js";
import { formatUptime } from "../time.js";
import { parseBackupCommand } from "../backup.js";
import { outboundText } from "./policy.js";

export function publicUnreleasedNotes(markdown: string): string[] {
  const unreleased = sliceHeading(markdown, "## Unreleased", 2);
  const pub = sliceHeading(unreleased, "### Public", 3);
  const notes: string[] = [];
  for (const line of pub.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("- ")) continue;
    const text = trimmed.slice(2).trim();
    if (text) notes.push(text);
    if (notes.length >= 12) break;
  }
  return notes;
}

export function releasePreviewText(input: {
  changelog: string;
  override?: string;
  skippedHash?: string;
  previewHash: string;
  announceOn: boolean;
  installed: boolean;
}): string {
  const lines = ["Release notes"];
  const body = input.override?.trim()
    ? input.override.trim()
    : bulletList(publicUnreleasedNotes(input.changelog));
  lines.push(body || "No public changelog text yet.");
  if (input.override?.trim()) lines.push("(edited)");
  if (input.skippedHash && input.skippedHash === input.previewHash) lines.push("This preview is skipped.");
  lines.push(input.announceOn ? "Announcements: on" : "Announcements: off");
  lines.push(input.installed ? "The updater posts this after a healthy update." : "Updater not installed");
  return lines.join("\n");
}

export function safeGithubUrl(url: string, repo: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return undefined;
  const prefix = `/${repo}/`;
  if (parsed.pathname !== `/${repo}` && !parsed.pathname.startsWith(prefix)) return undefined;
  if (parsed.username || parsed.password) return undefined;
  return `https://github.com${parsed.pathname}`;
}

/** Bound for one Approvals lookup. The two lookups run together, so this is the wait. */
export const GITHUB_LOOKUP_MS = 3_000;

export async function fetchOpenPulls(
  repo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=8`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "x-combot" },
    signal: AbortSignal.timeout(GITHUB_LOOKUP_MS),
  });
  if (!response.ok) return "Open pull requests could not be read.";
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body) || body.length === 0) return "No open pull requests.";
  const lines: string[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const item = row as { title?: unknown; html_url?: unknown; number?: unknown };
    const title = typeof item.title === "string" ? outboundText(item.title).slice(0, 80) : "pull request";
    const href = typeof item.html_url === "string" ? safeGithubUrl(item.html_url, repo) : undefined;
    const number = typeof item.number === "number" ? `#${item.number}` : "PR";
    lines.push(href ? `${number} ${title}\n${href}` : `${number} ${title}`);
  }
  return lines.join("\n") || "No open pull requests.";
}

export async function fetchUndeployed(
  repo: string,
  sha: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<{ lines: string[]; count: number }> {
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) return { lines: ["Deployed commit is unknown."], count: 0 };
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/compare/${sha}...main`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "x-combot" },
    signal: AbortSignal.timeout(GITHUB_LOOKUP_MS),
  });
  if (!response.ok) return { lines: ["Undeployed commits could not be read."], count: 0 };
  const body = (await response.json()) as { commits?: unknown; status?: unknown };
  const commits = Array.isArray(body.commits) ? body.commits : [];
  if (commits.length === 0 || body.status === "identical" || body.status === "behind") {
    return { lines: ["No merged commits are waiting to deploy."], count: 0 };
  }
  const lines: string[] = [];
  for (const row of commits.slice(0, 8)) {
    if (!row || typeof row !== "object") continue;
    const item = row as { sha?: unknown; commit?: { message?: unknown } };
    const id = typeof item.sha === "string" ? item.sha.slice(0, 7) : "";
    const message = typeof item.commit?.message === "string" ? item.commit.message.split("\n")[0] : "";
    lines.push(`${id} ${outboundText(message ?? "").slice(0, 80)}`.trim());
  }
  return { lines: lines.length > 0 ? lines : ["No merged commits are waiting to deploy."], count: lines.length };
}

export function formatControlStatus(input: {
  nowMs: number;
  startedAtMs: number;
  version?: string;
  sha?: string;
  reauth: boolean;
  stream: string;
  lastEventAtMs?: number;
  keysLine: string;
  tokenExpiresAtMs?: number;
}): string {
  const version = [input.version ? `v${input.version}` : "", input.sha ?? ""].filter(Boolean).join(" ") || "n/a";
  const last = input.lastEventAtMs
    ? formatUptime(Math.max(0, input.nowMs - input.lastEventAtMs))
    : "none yet";
  const down = input.reauth || input.stream === "down" || input.stream === "degraded";
  return [
    `Status: ${down ? "down" : "up"}`,
    `Version: ${version}`,
    `Uptime: ${formatUptime(Math.max(0, input.nowMs - input.startedAtMs))}`,
    `X auth: ${input.reauth ? "re-auth needed" : "ok"}`,
    `Activity stream: ${input.stream || "n/a"}`,
    `Last event age: ${last}`,
    input.keysLine,
    formatTokenLine(input.nowMs, input.tokenExpiresAtMs),
  ].join("\n");
}

export function formatKeysLine(keys?: {
  fetchesOk?: number;
  fetchesFailed?: number;
  cachedUsers?: number;
  backoffMs?: number;
}): string {
  if (!keys) return "public_keys: n/a";
  const backoff = keys.backoffMs && keys.backoffMs > 0 ? " (backoff)" : "";
  return `public_keys: ${whole(keys.fetchesOk)} ok, ${whole(keys.fetchesFailed)} failed since startup, ${whole(keys.cachedUsers)} cached${backoff}`;
}

export function formatTokenLine(nowMs: number, expiresAtMs?: number): string {
  const token = describeToken(nowMs, expiresAtMs);
  if (token.ageMs === undefined) return "Token age: n/a";
  return `Token age: ${formatUptime(token.ageMs)}`;
}

export function formatVitals(input: {
  load?: string;
  memAvailableKb?: number;
  memTotalKb?: number;
  tempMilli?: number;
  disk?: { freeBytes: number; usedPercent: number };
}): string {
  const load = input.load?.trim() || "n/a";
  const mem =
    input.memAvailableKb !== undefined && input.memTotalKb
      ? `${Math.round(input.memAvailableKb / 1024)} MB free / ${Math.round(input.memTotalKb / 1024)} MB`
      : "n/a";
  const temp =
    input.tempMilli !== undefined && Number.isFinite(input.tempMilli)
      ? `${(input.tempMilli / 1000).toFixed(1)} C`
      : "n/a";
  const disk = input.disk
    ? `${formatBytes(input.disk.freeBytes)} free, ${input.disk.usedPercent.toFixed(0)}% used`
    : "n/a";
  return [`Load: ${load}`, `Memory: ${mem}`, `Temp: ${temp}`, `Disk: ${disk}`].join("\n");
}

export function readProcVitals(diskPath: string): string {
  return formatVitals({
    load: readLoad("/proc/loadavg"),
    ...readMem("/proc/meminfo"),
    tempMilli: readTemp("/sys/class/thermal/thermal_zone0/temp"),
    disk: diskUsage(diskPath),
  });
}

export async function readSecurityStatus(options: {
  command?: string;
  diskPath: string;
  spawnImpl?: typeof spawn;
}): Promise<string> {
  const local = readProcVitals(options.diskPath);
  if (!options.command?.trim()) return local;
  const argv = parseBackupCommand(options.command);
  if (!argv) return `The status command was rejected.\n${local}`;
  const output = await capture(argv, options.spawnImpl ?? spawn);
  return outboundText(output.trim() || "(no output)");
}

/** Last bytes of a log. A read that starts mid-file drops the partial first line. */
export function readLogWindow(file: string, maxBytes: number): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return "";
  }
  if (!stat.isFile() || stat.size <= 0) return "";
  const length = Math.min(stat.size, Math.max(1, maxBytes));
  const start = stat.size - length;
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    const text = buffer.subarray(0, read).toString("utf8");
    if (start === 0) return text;
    const newline = text.indexOf("\n");
    return newline >= 0 ? text.slice(newline + 1) : "";
  } finally {
    fs.closeSync(fd);
  }
}

export const LOG_TAIL_BYTES = 256_000;
export const LOG_SEARCH_BYTES = 2_000_000;

export function logTail(raw: string, count = 50): string {
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const slice = lines.slice(-count).map((line) => outboundText(line));
  return slice.join("\n") || "(empty)";
}

export function logSearch(raw: string, keyword: string, limit = 20): string {
  const needle = keyword.trim().toLowerCase();
  if (needle.length < 2 || needle.length > 40) return "Send a word between 2 and 40 characters.";
  const hits = raw
    .split(/\r?\n/)
    .filter((line) => line.toLowerCase().includes(needle))
    .slice(-limit)
    .map((line) => outboundText(line));
  return hits.join("\n") || "No matches.";
}

export function describeLatestBackup(dir: string | undefined): string {
  if (!dir) return "Backup directory is not set (OPS_BACKUP_DIR).";
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return "Backup directory is not readable.";
  }
  let best: { name: string; bytes: number; mtimeMs: number } | undefined;
  for (const name of names) {
    if (name.startsWith(".")) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(path.join(dir, name));
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (!best || stat.mtimeMs > best.mtimeMs) {
      best = { name, bytes: stat.size, mtimeMs: stat.mtimeMs };
    }
  }
  if (!best) return "No backup file yet.";
  return `Last backup: ${best.name}\nSize: ${formatBytes(best.bytes)}\nWhen: ${new Date(best.mtimeMs).toISOString()}`;
}

export function imagineStatusLine(input: {
  image: boolean;
  video: boolean;
  profileConfigured: boolean;
  cdpConfigured: boolean;
}): string {
  const session =
    input.profileConfigured || input.cdpConfigured
      ? "A Chrome session is configured. It was not opened, because that launches a browser."
      : "No Chrome session is configured.";
  return [
    `Image: ${input.image ? "on" : "off"}`,
    `Video: ${input.video ? "on" : "off"}`,
    session,
    "This panel does not call the billed image API.",
  ].join("\n");
}

const DASHBOARD_UNITS = [
  "/etc/systemd/system/x-combot-dashboard.service",
  "/lib/systemd/system/x-combot-dashboard.service",
  "/usr/lib/systemd/system/x-combot-dashboard.service",
];

export function dashboardUnitInstalled(exists: (file: string) => boolean = fs.existsSync): boolean {
  return DASHBOARD_UNITS.some((file) => exists(file));
}

export function parseConsoleMode(raw: string | undefined): "dashboard" | "log" | undefined {
  const value = raw?.trim();
  if (value === "dashboard" || value === "log") return value;
  return undefined;
}

export function readOpsNotice(file: string): string {
  try {
    const text = fs.readFileSync(file, "utf8");
    const line = text.split(/\r?\n/).find((row) => row.trim().length > 0);
    return line?.trim() ?? "";
  } catch {
    return "";
  }
}

export function buildMorningReport(input: {
  uptimeMs: number;
  messages: number;
  errors: number;
  newcomers: number;
  requests: string[];
  version?: string;
  sha?: string;
}): string {
  const version = [input.version ? `v${input.version}` : "", input.sha ?? ""].filter(Boolean).join(" ") || "n/a";
  const requests = input.requests.length > 0 ? input.requests.map((line) => `• ${line}`).join("\n") : "• none";
  return [
    "Morning report",
    `Uptime: ${formatUptime(Math.max(0, input.uptimeMs))}`,
    `Messages handled: ${input.messages}`,
    `Errors in the last hour: ${input.errors}`,
    `New members: ${input.newcomers}`,
    "Top requests:",
    requests,
    `Version: ${version}`,
  ].join("\n");
}

function bulletList(notes: string[]): string {
  return notes.map((note) => `• ${note}`).join("\n");
}

function sliceHeading(text: string, heading: string, level: number): string {
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.trim() === heading) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return "";
  const marker = `${"#".repeat(level)} `;
  let end = lines.length;
  for (let i = start; i < lines.length; i += 1) {
    if (lines[i]?.startsWith(marker)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function whole(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function readLoad(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8").trim().split(/\s+/).slice(0, 3).join(" ");
  } catch {
    return undefined;
  }
}

function readMem(file: string): { memAvailableKb?: number; memTotalKb?: number } {
  try {
    const text = fs.readFileSync(file, "utf8");
    return {
      memTotalKb: memKb(text, "MemTotal"),
      memAvailableKb: memKb(text, "MemAvailable") ?? memKb(text, "MemFree"),
    };
  } catch {
    return {};
  }
}

function memKb(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text);
  if (!match?.[1]) return undefined;
  return Number(match[1]);
}

function readTemp(file: string): number | undefined {
  try {
    const parsed = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function capture(argv: string[], spawnImpl: typeof spawn): Promise<string> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const options: SpawnOptions = { stdio: ["ignore", "pipe", "ignore"] };
      child = spawnImpl(argv[0]!, argv.slice(1), options);
    } catch {
      resolve("");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (size > 8_000) return;
      chunks.push(chunk);
      size += chunk.length;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    const finish = () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8").slice(0, 4_000));
    };
    child.once("error", finish);
    child.once("close", finish);
  });
}
