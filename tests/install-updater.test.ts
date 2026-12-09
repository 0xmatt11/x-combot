import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const script = path.resolve("scripts/install-updater.sh");

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [script, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      err += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, out, err }));
  });
}

describe("install-updater", () => {
  it("documents that backups are opt-in", async () => {
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/--with-backups/);
    expect(help.out).toMatch(/unless --with-backups/);
    expect(help.out).toMatch(/already installed/);
  });

  it("notices an existing backup timer and ignores an unrelated unit", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x-combot-units-"));
    const empty = await run([], { XCOMBOT_INSTALL_TEST: "backup-timers", XCOMBOT_SYSTEMD_DIRS: dir });
    expect(empty.code).toBe(1);
    fs.writeFileSync(path.join(dir, "something-else.timer"), "[Timer]\n");
    const unrelated = await run([], { XCOMBOT_INSTALL_TEST: "backup-timers", XCOMBOT_SYSTEMD_DIRS: dir });
    expect(unrelated.code).toBe(1);
    fs.writeFileSync(path.join(dir, "x-combot-backup.timer"), "[Timer]\n");
    const found = await run([], { XCOMBOT_INSTALL_TEST: "backup-timers", XCOMBOT_SYSTEMD_DIRS: dir });
    expect(found.code).toBe(0);
    expect(found.out).toContain("x-combot-backup.timer");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
