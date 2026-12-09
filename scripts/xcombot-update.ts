import path from "node:path";
import { runCycle } from "../src/update/cycle.js";
import { applyEnvFile, loadUpdateConfig } from "../src/update/config.js";
import type { UpdateTrigger } from "../src/update/decide.js";
import { createGitHost } from "../src/update/host.js";
import { appendLog, notifierFromEnv } from "../src/update/notify.js";
import { nextTickTrigger } from "../src/update/requests.js";
import { formatReleaseLabel, shortSha } from "../src/update/semver.js";
import { acquireLock, loadState, lockPathFor, saveState } from "../src/update/state.js";

const command = process.argv[2] ?? "status";
const rest = process.argv.slice(3).filter((arg) => arg !== "--dry-run");
const dryFlag = process.argv.includes("--dry-run");

const root = process.env.XCOMBOT_UPDATE_ROOT?.trim() || process.cwd();
applyEnvFile(path.join(root, ".env"), process.env);
const config = loadUpdateConfig(process.env, root);
const dryRun = dryFlag || config.dryRun;

if (command === "status" || command === "versions") {
  printStatus(command === "versions");
  process.exit(0);
}

const release = acquireLockSafe();
if (!release) process.exit(0);

let code = 0;
try {
  const state = loadState(config.stateDir, config.branch);
  const trigger = triggerFor(command, rest, dryRun);
  if (!trigger) {
    usage();
    code = 2;
  } else {
    const host = createGitHost(config);
    const ran = await runCycle({
      trigger,
      state,
      host,
      nowMs: Date.now(),
      keepBuilds: config.keepBuilds,
      minFreeBuild: config.minFreeBuild,
      minFreeReuse: config.minFreeReuse,
      allowNonFastForward: config.allowNonFastForward,
      healthTimeoutMs: config.healthTimeoutMs,
      healthPollMs: config.healthPollMs,
      requireStream: config.requireStream,
      dryRun,
      notify: notifierFromEnv(config.logFile, `${config.stateDir}/outbox`),
      log: (line) => appendLog(config.logFile, line),
    });
    if (!dryRun) saveState(config.stateDir, ran.state);
    console.log(ran.result.message);
    code = ran.result.ok ? 0 : 1;
  }
} finally {
  release();
}
process.exit(code);

function triggerFor(name: string, args: string[], dry: boolean): UpdateTrigger | undefined {
  if (name === "tick") return nextTickTrigger(stateDir(), dry);
  if (name === "update-now") return { kind: "update-now" };
  if (name === "rollback") return { kind: "rollback", ref: args[0] };
  if (name === "pin" || name === "pause") return { kind: "pin" };
  if (name === "unpin" || name === "resume") return { kind: "unpin" };
  return undefined;
}

function stateDir(): string {
  return config.stateDir;
}

function printStatus(versionsOnly: boolean): void {
  const state = loadState(config.stateDir, config.branch);
  if (versionsOnly) {
    if (state.history.length === 0) {
      console.log("No deploys recorded yet.");
      return;
    }
    for (const entry of state.history) {
      const label = formatReleaseLabel(entry.version) ?? entry.version;
      console.log(`${entry.at}  ${label}  ${shortSha(entry.sha)}  ${entry.action}  ${entry.result}`);
    }
    return;
  }
  const label = formatReleaseLabel(state.currentVersion) ?? "v1.0.0";
  const commit = state.currentSha ? shortSha(state.currentSha) : "unknown";
  console.log(`Version: ${label} ${commit}`);
  console.log(state.pin ? "Automatic updates: paused" : "Automatic updates: on");
  console.log(state.announceEnabled === false ? "Announcements: off" : "Announcements: on");
  console.log(`Saved builds: ${state.builds.length}`);
  if (state.bad.length > 0) console.log(`Skipped commits: ${state.bad.map((row) => shortSha(row.sha)).join(", ")}`);
}

function acquireLockSafe(): (() => void) | undefined {
  try {
    return acquireLock(lockPathFor(config.stateDir));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOCKED") {
      console.log("Another update is already running.");
      return undefined;
    }
    throw error;
  }
}

function usage(): void {
  console.log("Usage: xcombot-update status|versions|tick|update-now|rollback [version|commit]|pin|unpin [--dry-run]");
}
