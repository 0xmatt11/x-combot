import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkFailureDetail,
  formatCheckStep,
  pruneCheckLogs,
  readLocalEdits,
  saveCheckLog,
  updaterCommandEnv,
  updaterNpmCacheDir,
} from "../src/update/host.js";

const ROOT = path.resolve(".");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sha(n: number): string {
  return n.toString(16).padStart(40, "0");
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  });
}

describe("update check logs", () => {
  it("saves the full typecheck and test output, and the failure line only names the file", () => {
    const dir = temp("xcombot-logs-");
    const stdout = "FAIL tests/example.test.ts\n".repeat(4);
    const body =
      formatCheckStep("typecheck", { code: 0, stdout: "ok\n", stderr: "" }) +
      formatCheckStep("test", { code: 1, stdout, stderr: "boom\n" });
    const file = saveCheckLog(dir, sha(1), body);
    expect(file && fs.readFileSync(file, "utf8")).toBe(body);
    const detail = checkFailureDetail("Tests", file);
    expect(detail).toBe(`Tests failed. Log: ${file}`);
    expect(detail).not.toContain("FAIL");
    expect(detail).not.toContain("boom");
    expect(checkFailureDetail("Typecheck", undefined)).toBe("Typecheck failed.");
  });

  it("keeps the last 10 commit logs", () => {
    const logs = path.join(temp("xcombot-logs-"), "logs");
    fs.mkdirSync(logs);
    const names: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const name = `${sha(i)}.log`;
      const full = path.join(logs, name);
      fs.writeFileSync(full, `log ${i}\n`);
      const when = new Date(1_700_000_000_000 + i * 1000);
      fs.utimesSync(full, when, when);
      names.push(name);
    }
    fs.writeFileSync(path.join(logs, "notes.txt"), "keep me\n");
    pruneCheckLogs(logs, 10, path.join(logs, names[11]!));
    const left = fs.readdirSync(logs).filter((name) => name.endsWith(".log"));
    expect(left).toHaveLength(10);
    expect(left).not.toContain(names[0]);
    expect(left).not.toContain(names[1]);
    expect(left).toContain(names[11]);
    expect(fs.existsSync(path.join(logs, "notes.txt"))).toBe(true);
  });

  it("does not write a log for a sha that is not a commit id", () => {
    const dir = temp("xcombot-logs-");
    expect(saveCheckLog(dir, "../secrets", "nope")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "logs"))).toBe(false);
  });
});

describe("update local edits", () => {
  it("keeps the npm cache outside the checkout", () => {
    const cache = updaterNpmCacheDir();
    const rel = path.relative(ROOT, cache);
    expect(rel.startsWith("..") || path.isAbsolute(rel)).toBe(true);
    const env = updaterCommandEnv();
    expect(env.npm_config_cache).toBe(cache);
    expect(env.NPM_CONFIG_CACHE).toBe(cache);
    expect(fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8")).toMatch(/^\.npm\/$/m);
  });

  it("ignores an untracked npm cache and still reports real edits", async () => {
    const root = temp("xcombot-edits-");
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "dev@example.com"]);
    git(root, ["config", "user.name", "Dev"]);
    fs.writeFileSync(path.join(root, ".gitignore"), ".npm/\n");
    fs.writeFileSync(path.join(root, "kept.txt"), "one\n");
    git(root, ["add", ".gitignore", "kept.txt"]);
    git(root, ["commit", "-q", "-m", "init"]);
    fs.mkdirSync(path.join(root, ".npm"));
    fs.writeFileSync(path.join(root, ".npm", "cache"), "tarball\n");
    fs.mkdirSync(path.join(root, ".npm", "tracked"), { recursive: true });
    fs.writeFileSync(path.join(root, "kept.txt"), "two\n");
    fs.writeFileSync(path.join(root, "stray.ts"), "export {}\n");
    fs.writeFileSync(path.join(root, "settings.json"), "{}\n");
    const dirty = await readLocalEdits(root, ["settings.json"]);
    expect(dirty).toContain("kept.txt");
    expect(dirty).toContain("stray.ts");
    expect(dirty).not.toContain(".npm");
    expect(dirty).not.toContain(".npm/");
    expect(dirty).not.toContain(".npm/cache");
    expect(dirty).not.toContain("settings.json");
    expect(dirty).toHaveLength(2);
  });

  it("still reports a tracked change inside an ignored directory", async () => {
    const root = temp("xcombot-edits-");
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "dev@example.com"]);
    git(root, ["config", "user.name", "Dev"]);
    fs.writeFileSync(path.join(root, ".gitignore"), ".npm/\n");
    fs.mkdirSync(path.join(root, ".npm"));
    fs.writeFileSync(path.join(root, ".npm", "tracked"), "a\n");
    fs.writeFileSync(path.join(root, "kept.txt"), "one\n");
    git(root, ["add", ".gitignore", "kept.txt"]);
    git(root, ["add", "-f", ".npm/tracked"]);
    git(root, ["commit", "-q", "-m", "init"]);
    fs.writeFileSync(path.join(root, ".npm", "tracked"), "b\n");
    fs.writeFileSync(path.join(root, ".npm", "cache"), "loose\n");
    const dirty = await readLocalEdits(root);
    expect(dirty).toContain(".npm/tracked");
    expect(dirty.some((rel) => rel === ".npm" || rel === ".npm/" || rel === ".npm/cache")).toBe(false);
  });
});
