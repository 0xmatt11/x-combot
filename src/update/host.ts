import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { withUpdaterToolDirs } from "../../scripts/xdg-tool-dirs.mjs";
import type { UpdateConfig } from "./config.js";
import type { UpdateHost } from "./cycle.js";
import { ignoreKeys, isProtectedRel, localEditPaths, porcelainEntries } from "./decide.js";
import { coercePackageVersion } from "./semver.js";

const exec = promisify(execFile);
const DEFAULT_REMOTE = "https://github.com/0xmatt11/x-combot.git";

export function createGitHost(config: UpdateConfig): UpdateHost {
  const root = config.root;
  return {
    fetch: () => observe(config),
    build: ({ sha, npmCi }) => buildTree(config, sha, npmCi),
    stopService: () => serviceVerb(config, "stop"),
    instancesRunning: () => countBotProcesses(),
    switchTo: (sha, input) => switchCheckout(config, sha, input),
    startService: () => serviceVerb(config, "start"),
    readHealth: (sinceMs) => readHealth(config, sinceMs),
    discardModuleBackup: async () => {
      fs.rmSync(moduleBackup(root), { recursive: true, force: true });
    },
    prune: (shas) => pruneBuilds(config, shas),
    commitSubjects: (fromSha, toSha) => subjectsBetween(root, fromSha, toSha),
  };
}

export function assertHttpsGitHub(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("The git remote must be an https GitHub URL.");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") {
    throw new Error("The git remote must be an https GitHub URL.");
  }
}

async function observe(config: UpdateConfig) {
  const remote = await resolveRemote(config);
  await git(config.root, ["fetch", remote, `refs/heads/${config.branch}:refs/remotes/origin/${config.branch}`]);
  const remoteSha = await git(config.root, ["rev-parse", `refs/remotes/origin/${config.branch}`]);
  const listed = await git(config.root, ["ls-remote", remote, `refs/heads/${config.branch}`]);
  const listedSha = listed.split(/\s+/)[0] ?? "";
  const currentSha = await git(config.root, ["rev-parse", "HEAD"]);
  const fastForward =
    currentSha === remoteSha
      ? true
      : (await gitCode(config.root, ["merge-base", "--is-ancestor", currentSha, remoteSha])).code === 0;
  const porcelain = await gitStatus(config.root);
  const overlay = overlayPaths(config.overlayDir);
  return {
    currentSha,
    currentVersion: await versionAt(config.root, "HEAD"),
    remoteSha,
    remoteVersion: await versionAt(config.root, remoteSha),
    fastForward,
    remoteVerified: listedSha === remoteSha && /^[0-9a-f]{40}$/i.test(remoteSha),
    dirtyPaths: await dirtyPathsFromStatus(config.root, porcelain, overlay),
    freeBytes: await freeBytes(config.buildsDir),
    currentLockHash: await blobHash(config.root, currentSha, "package-lock.json"),
    remoteLockHash: await blobHash(config.root, remoteSha, "package-lock.json"),
    kept: keptFromDisk(config),
  };
}

async function resolveRemote(config: UpdateConfig): Promise<string> {
  if (config.remoteUrl) {
    assertHttpsGitHub(config.remoteUrl);
    return config.remoteUrl;
  }
  try {
    const origin = (await git(config.root, ["remote", "get-url", "origin"])).trim();
    assertHttpsGitHub(origin);
    return origin;
  } catch {
    return DEFAULT_REMOTE;
  }
}

function keptFromDisk(config: UpdateConfig) {
  const stateFile = path.join(config.stateDir, "state.json");
  if (!fs.existsSync(stateFile)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { builds?: { sha: string; version: string; builtAt: string; lockHash: string }[] };
    return Array.isArray(raw.builds) ? raw.builds : [];
  } catch {
    return [];
  }
}

async function buildTree(config: UpdateConfig, sha: string, npmCi: boolean): Promise<{ ok: boolean; detail: string }> {
  const dir = path.join(config.buildsDir, sha);
  fs.mkdirSync(config.buildsDir, { recursive: true });
  if (!fs.existsSync(path.join(dir, "package.json"))) {
    await git(config.root, ["worktree", "add", "--detach", dir, sha]);
  }
  for (const name of [".env", ".env.local", ".env.production"]) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
  const env = childEnv();
  if (npmCi) {
    const installed = await run("npm", ["ci"], dir, env);
    if (installed.code !== 0) return { ok: false, detail: "Dependency install failed." };
  } else if (fs.existsSync(path.join(config.root, "node_modules")) && !fs.existsSync(path.join(dir, "node_modules"))) {
    const copied = await run("cp", ["-a", path.join(config.root, "node_modules"), path.join(dir, "node_modules")], config.root, env);
    if (copied.code !== 0) return { ok: false, detail: "Could not reuse installed dependencies." };
  }
  const steps: string[] = [];
  const typed = await run("npx", ["tsc", "--noEmit"], dir, env);
  steps.push(formatCheckStep("typecheck", typed));
  if (typed.code !== 0) {
    return { ok: false, detail: checkFailureDetail("Typecheck", saveCheckLog(config.stateDir, sha, steps.join(""))) };
  }
  const tests = await run("npm", ["test"], dir, env);
  steps.push(formatCheckStep("test", tests));
  const logFile = saveCheckLog(config.stateDir, sha, steps.join(""));
  if (tests.code !== 0) return { ok: false, detail: checkFailureDetail("Tests", logFile) };
  return { ok: true, detail: "" };
}

const CHECK_LOGS_KEPT = 10;

export function checkLogFile(stateDir: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{40}$/i.test(sha)) return undefined;
  return path.join(stateDir, "logs", `${sha.toLowerCase()}.log`);
}

export function formatCheckStep(
  name: string,
  result: { code: number; stdout: string; stderr: string },
): string {
  return `=== ${name} exit=${result.code} ===\n${withNewline(result.stdout)}${withNewline(result.stderr)}`;
}

function withNewline(text: string): string {
  if (!text) return "";
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** Failure line for the updater log. The path is not a notification. */
export function checkFailureDetail(step: string, logFile: string | undefined): string {
  return logFile ? `${step} failed. Log: ${logFile}` : `${step} failed.`;
}

export function saveCheckLog(stateDir: string, sha: string, body: string): string | undefined {
  const file = checkLogFile(stateDir, sha);
  if (!file) return undefined;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o600 });
    pruneCheckLogs(path.dirname(file), CHECK_LOGS_KEPT, file);
    return file;
  } catch {
    return undefined;
  }
}

export function pruneCheckLogs(dir: string, keep: number, preserve?: string): void {
  if (!fs.existsSync(dir)) return;
  const ranked = fs
    .readdirSync(dir)
    .filter((name) => /^[0-9a-f]{40}\.log$/i.test(name))
    .map((name) => {
      const full = path.join(dir, name);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => (b.mtime !== a.mtime ? b.mtime - a.mtime : a.full < b.full ? -1 : a.full > b.full ? 1 : 0));
  const pinned = preserve ? ranked.filter((file) => file.full === preserve) : [];
  const rest = ranked.filter((file) => file.full !== preserve);
  const survivors = new Set(
    [...pinned, ...rest.slice(0, Math.max(0, keep - pinned.length))].map((file) => file.full),
  );
  for (const extra of ranked) {
    if (!survivors.has(extra.full)) fs.rmSync(extra.full, { force: true });
  }
}

export function updaterNpmCacheDir(): string {
  return path.join(os.tmpdir(), "x-combot-npm-cache");
}

/** Dirty paths from `git status --porcelain`. Gitignored untracked files are not edits. */
export async function readLocalEdits(root: string, overlayRelPaths: readonly string[] = []): Promise<string[]> {
  return dirtyPathsFromStatus(root, await gitStatus(root), overlayRelPaths);
}

/** Porcelain starts with a space for an unstaged change. Do not trim it. */
async function gitStatus(root: string): Promise<string> {
  const result = await run(
    "git",
    ["-c", `safe.directory=${root}`, "status", "--porcelain", "--untracked-files=normal"],
    root,
    childEnv(),
  );
  if (result.code !== 0) throw new Error(result.stderr.trim() || "git status failed");
  return result.stdout;
}

async function dirtyPathsFromStatus(
  root: string,
  porcelain: string,
  overlayRelPaths: readonly string[],
): Promise<string[]> {
  const entries = porcelainEntries(porcelain);
  const untracked = entries.filter((entry) => entry.code === "??").map((entry) => entry.path);
  const ignored = await gitignoredUntracked(root, untracked);
  return localEditPaths(entries, overlayRelPaths, ignored);
}

async function gitignoredUntracked(root: string, paths: readonly string[]): Promise<string[]> {
  const candidates = [...new Set(paths.flatMap((value) => ignoreKeys(value)))];
  if (candidates.length === 0) return [];
  try {
    const result = await runStdin(
      "git",
      ["-c", `safe.directory=${root}`, "check-ignore", "--stdin"],
      root,
      childEnv(),
      `${candidates.join("\n")}\n`,
    );
    if (result.code !== 0 && result.code !== 1) return [];
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export type ModuleSwap = "keep" | "restore-backup" | "install-staged";

/** Which node_modules tree should be live after a checkout switch. */
export function planModuleSwap(input: {
  npmCi: boolean;
  restoreModules: boolean;
  hasBackup: boolean;
  hasStaged: boolean;
}): ModuleSwap {
  if (input.restoreModules && input.hasBackup) return "restore-backup";
  if (input.hasStaged && (input.npmCi || input.restoreModules)) return "install-staged";
  return "keep";
}

async function switchCheckout(
  config: UpdateConfig,
  sha: string,
  input: { npmCi: boolean; restoreModules: boolean },
): Promise<void> {
  const staged = path.join(config.buildsDir, sha, "node_modules");
  const live = path.join(config.root, "node_modules");
  const backup = moduleBackup(config.root);
  const action = planModuleSwap({
    npmCi: input.npmCi,
    restoreModules: input.restoreModules,
    hasBackup: fs.existsSync(backup),
    hasStaged: fs.existsSync(staged),
  });
  if (action === "restore-backup") {
    fs.rmSync(live, { recursive: true, force: true });
    fs.renameSync(backup, live);
  } else if (action === "install-staged") {
    fs.rmSync(backup, { recursive: true, force: true });
    if (fs.existsSync(live)) fs.renameSync(live, backup);
    const copied = await run("cp", ["-a", staged, live], config.root, childEnv());
    if (copied.code !== 0) throw new Error("Could not install the built dependencies.");
  }
  await git(config.root, ["checkout", "--detach", sha]);
  applyOverlay(config);
}

function applyOverlay(config: UpdateConfig): void {
  if (!config.overlayDir || !fs.existsSync(config.overlayDir)) return;
  for (const rel of overlayPaths(config.overlayDir)) {
    if (isProtectedRel(rel)) continue;
    const from = path.join(config.overlayDir, rel);
    const to = path.join(config.root, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

export function overlayPaths(dir: string | undefined): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string, prefix: string) => {
    for (const name of fs.readdirSync(current)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(current, name);
      if (fs.statSync(full).isDirectory()) walk(full, rel);
      else found.push(rel);
    }
  };
  walk(dir, "");
  return found;
}

async function pruneBuilds(config: UpdateConfig, shas: string[]): Promise<void> {
  for (const sha of shas) {
    const dir = path.join(config.buildsDir, sha);
    if (!fs.existsSync(dir)) continue;
    await git(config.root, ["worktree", "remove", "--force", dir]).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function subjectsBetween(root: string, fromSha: string | undefined, toSha: string): Promise<string[]> {
  if (!fromSha || fromSha === toSha) return [];
  try {
    const text = await git(root, ["log", "--format=%s", `${fromSha}..${toSha}`]);
    return text.split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function serviceVerb(config: UpdateConfig, verb: "stop" | "start" | "is-active"): Promise<void> {
  const [bin, args] = ctl(config, verb);
  const result = await run(bin, args, config.root, childEnv());
  if (verb === "is-active") {
    if (result.code !== 0) throw new Error("inactive");
    return;
  }
  if (result.code !== 0) throw new Error(`Could not ${verb} the service.`);
  if (verb === "stop") {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if ((await countBotProcesses()) === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function readHealth(config: UpdateConfig, sinceMs: number) {
  const active = await run(ctl(config, "is-active")[0], ctl(config, "is-active")[1], config.root, childEnv());
  return {
    serviceActive: active.code === 0 && active.stdout.trim() === "active" || (config.serviceCtl.length === 0 && active.code === 0),
    logExcerpt: readLogSince(config.botLog, sinceMs),
    heartbeatMs: mtime(config.heartbeatFile),
  };
}

function ctl(config: UpdateConfig, verb: "stop" | "start" | "is-active"): [string, string[]] {
  if (config.serviceCtl.length > 0) {
    const [bin, ...rest] = config.serviceCtl;
    return [bin ?? "systemctl", [...rest, verb]];
  }
  return ["systemctl", [verb, config.serviceName]];
}

async function countBotProcesses(): Promise<number> {
  const result = await run("pgrep", ["-f", "tsx src/index.ts"], process.cwd(), childEnv());
  if (result.code === 1) return 0;
  if (result.code !== 0) return 0;
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean).length;
}

const HEALTH_LOG_TAIL_BYTES = 1_000_000;

function readLogSince(file: string, sinceMs: number): string {
  if (!fs.existsSync(file)) return "";
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size <= 0) return "";
  const length = Math.min(stat.size, HEALTH_LOG_TAIL_BYTES);
  const start = stat.size - length;
  const fd = fs.openSync(file, "r");
  let text = "";
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    text = buffer.subarray(0, read).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  if (start > 0) {
    const newline = text.indexOf("\n");
    text = newline >= 0 ? text.slice(newline + 1) : "";
  }
  return text
    .split("\n")
    .filter((line) => {
      const match = /^\[([^\]]+)\]/.exec(line);
      if (!match?.[1]) return false;
      const ms = Date.parse(match[1]);
      return Number.isFinite(ms) && ms >= sinceMs;
    })
    .join("\n");
}

function mtime(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

async function versionAt(root: string, rev: string): Promise<string> {
  try {
    const raw = await git(root, ["show", `${rev}:package.json`]);
    const parsed = JSON.parse(raw) as { version?: unknown };
    return coercePackageVersion(typeof parsed.version === "string" ? parsed.version : undefined);
  } catch {
    return coercePackageVersion(undefined);
  }
}

async function blobHash(root: string, sha: string, file: string): Promise<string> {
  const result = await gitCode(root, ["rev-parse", `${sha}:${file}`]);
  if (result.code !== 0) return "";
  return result.stdout.trim();
}

async function freeBytes(dir: string): Promise<number> {
  fs.mkdirSync(dir, { recursive: true });
  const stats = await fs.promises.statfs(dir);
  return stats.bavail * stats.bsize;
}

function moduleBackup(root: string): string {
  return path.join(root, "node_modules.rollback-backup");
}

export function updaterCommandEnv(): NodeJS.ProcessEnv {
  return childEnv();
}

function childEnv(): NodeJS.ProcessEnv {
  const cache = updaterNpmCacheDir();
  // HOME stays whatever the unit set (the install directory). XDG homes are
  // redirected so Vitest's API token does not land in $HOME/.local.
  return withUpdaterToolDirs({
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: process.env.LANG ?? "C.UTF-8",
    CI: "true",
    npm_config_update_notifier: "false",
    npm_config_cache: cache,
    NPM_CONFIG_CACHE: cache,
  });
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await run("git", ["-c", `safe.directory=${root}`, ...args], root, childEnv());
  if (result.code !== 0) throw new Error(result.stderr.trim() || "git failed");
  return result.stdout.trim();
}

async function gitCode(root: string, args: string[]): Promise<{ code: number; stdout: string }> {
  const result = await run("git", ["-c", `safe.directory=${root}`, ...args], root, childEnv());
  return { code: result.code, stdout: result.stdout };
}

function runStdin(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 30_000);
    const finish = (result: { code: number; stdout: string; stderr: string } | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await exec(command, args, {
      cwd,
      env,
      timeout: 30 * 60 * 1000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    if (typeof err.code === "number") {
      return { code: err.code, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
    }
    throw error;
  }
}
