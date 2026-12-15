import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { UpdateConfig } from "../src/update/config.js";
import { runCycle, type UpdateHost } from "../src/update/cycle.js";
import type { UpdateObservation } from "../src/update/decide.js";
import { checkLogFile, createGitHost } from "../src/update/host.js";
import { emptyState, type UpdateState } from "../src/update/state.js";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup().catch(() => undefined);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  }).trim();
}

const GOOD_SOURCE = "export function label(value: string): string {\n  return value;\n}\n";
const BAD_SOURCE = "export function label(value) {\n  return value;\n}\n";

function writeTree(repo: string, source: string): void {
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "package.json"),
    `${JSON.stringify(
      {
        name: "updater-fixture",
        version: "1.0.0",
        private: true,
        scripts: { test: "node -e \"process.exit(0)\"" },
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(
    path.join(repo, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src"],
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(path.join(repo, "src", "sample.ts"), source);
}

function commit(repo: string, source: string, message: string): string {
  writeTree(repo, source);
  git(repo, ["add", "package.json", "tsconfig.json", "src/sample.ts"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function hostConfig(root: string, stateDir: string, buildsDir: string): UpdateConfig {
  return {
    root,
    stateDir,
    buildsDir,
    branch: "main",
    keepBuilds: 2,
    minFreeBuild: 1,
    minFreeReuse: 1,
    healthTimeoutMs: 0,
    healthPollMs: 1,
    allowNonFastForward: false,
    requireStream: "off",
    serviceName: "x-combot.service",
    serviceCtl: [],
    logFile: path.join(stateDir, "updater.log"),
    botLog: path.join(stateDir, "bot.log"),
    heartbeatFile: path.join(stateDir, "heartbeat"),
    dryRun: false,
    announceGapMs: 1,
    announceMaxGroups: 1,
  };
}

describe("update candidate checks", () => {
  it("skips a commit that failed typecheck and deploys a newer commit whose checks pass", async () => {
    const repo = temp("xcombot-candidate-");
    const stateDir = temp("xcombot-candidate-state-");
    const buildsDir = path.join(stateDir, "builds");
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "dev@example.com"]);
    git(repo, ["config", "user.name", "Dev"]);
    const base = commit(repo, GOOD_SOURCE, "base");
    const failed = commit(repo, BAD_SOURCE, "bad typecheck");
    const fixed = commit(repo, GOOD_SOURCE, "typecheck clean");

    const modules = path.join(repo, "node_modules");
    fs.mkdirSync(path.join(modules, ".bin"), { recursive: true });
    fs.symlinkSync(path.resolve("node_modules/typescript"), path.join(modules, "typescript"), "dir");
    fs.symlinkSync("../typescript/bin/tsc", path.join(modules, ".bin", "tsc"));

    const gitHost = createGitHost(hostConfig(repo, stateDir, buildsDir));
    cleanups.push(async () => {
      await gitHost.prune([failed, fixed, base]);
    });

    let remote = failed;
    const built: string[] = [];
    const switched: string[] = [];
    const host: UpdateHost = {
      async fetch() {
        const observed: UpdateObservation = {
          currentSha: base,
          currentVersion: "1.0.0",
          remoteSha: remote,
          remoteVersion: "1.0.0",
          fastForward: true,
          remoteVerified: true,
          dirtyPaths: [],
          freeBytes: 5_000_000_000,
          currentLockHash: "lock",
          remoteLockHash: "lock",
          kept: [],
        };
        return observed;
      },
      async build(input) {
        built.push(input.sha);
        return gitHost.build(input);
      },
      async stopService() {},
      async instancesRunning() {
        return 0;
      },
      async switchTo(sha) {
        switched.push(sha);
      },
      async startService() {},
      async readHealth() {
        return { serviceActive: true, logExcerpt: "Authenticated as @bot\n" };
      },
      async discardModuleBackup() {},
      prune: (shas) => gitHost.prune(shas),
      async commitSubjects() {
        return [];
      },
    };

    const cycle = {
      nowMs: 1_000,
      keepBuilds: 2,
      minFreeBuild: 1,
      minFreeReuse: 1,
      allowNonFastForward: false,
      healthTimeoutMs: 0,
      healthPollMs: 1,
      requireStream: "off" as const,
      sleep: async () => {},
    };
    let state: UpdateState = {
      ...emptyState("main"),
      currentSha: base,
      currentVersion: "1.0.0",
      knownGoodSha: base,
      knownGoodVersion: "1.0.0",
    };

    const first = await runCycle({ trigger: { kind: "auto" }, state, host, ...cycle });
    expect(first.result.ok).toBe(false);
    expect(first.result.plan).toMatchObject({ action: "deploy", sha: failed });
    expect(first.state.currentSha).toBe(base);
    expect(first.state.bad.map((row) => row.sha)).toEqual([failed]);
    expect(switched).toEqual([]);
    const failedLog = checkLogFile(stateDir, failed);
    expect(failedLog && fs.readFileSync(failedLog, "utf8")).toMatch(/typecheck exit=2/);
    expect(failedLog && fs.readFileSync(failedLog, "utf8")).toMatch(/TS7006/);

    state = first.state;
    const second = await runCycle({ trigger: { kind: "auto" }, state, host, ...cycle });
    expect(second.result.plan).toMatchObject({ action: "none", code: "bad-commit" });
    expect(second.state.currentSha).toBe(base);
    expect(built).toEqual([failed]);

    remote = fixed;
    state = second.state;
    const third = await runCycle({ trigger: { kind: "auto" }, state, host, ...cycle });
    expect(third.result.ok).toBe(true);
    expect(third.result.plan).toMatchObject({ action: "deploy", sha: fixed });
    expect(third.state.currentSha).toBe(fixed);
    expect(third.state.knownGoodSha).toBe(fixed);
    expect(third.state.bad.map((row) => row.sha)).toEqual([failed]);
    expect(built).toEqual([failed, fixed]);
    expect(switched).toEqual([fixed]);
    const passedLog = checkLogFile(stateDir, fixed);
    const passed = passedLog ? fs.readFileSync(passedLog, "utf8") : "";
    expect(passed).toMatch(/typecheck exit=0/);
    expect(passed).toMatch(/test exit=0/);
  }, 120_000);
});
