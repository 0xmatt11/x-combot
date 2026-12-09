import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("live bot pid matching", { timeout: 20_000 }, () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function repo(): { root: string; index: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "x-combot-guard-"));
    dirs.push(root);
    fs.mkdirSync(path.join(root, "src"));
    const index = path.join(root, "src", "index.ts");
    fs.writeFileSync(index, "setInterval(() => {}, 1e9);\n");
    return { root, index };
  }

  function listed(root: string, exclude = "1"): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const probe = spawn(
        "bash",
        ["-c", `source ${JSON.stringify(path.resolve("scripts/live-bot-pids.sh"))}; live_bot_pids ${JSON.stringify(root)} ${exclude}`],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      let err = "";
      probe.stdout.setEncoding("utf8");
      probe.stderr.setEncoding("utf8");
      probe.stdout.on("data", (chunk: string) => {
        out += chunk;
      });
      probe.stderr.on("data", (chunk: string) => {
        err += chunk;
      });
      probe.once("error", reject);
      probe.once("exit", (code) => {
        if (code !== 0) reject(new Error(err || `list failed ${code}`));
        else resolve(out.split("\n").map((line) => line.trim()).filter(Boolean));
      });
    });
  }

  it("counts a real node process and ignores a shell that only mentions the path", async () => {
    const { root, index } = repo();
    const bot = spawn(process.execPath, [index], { cwd: root, stdio: "ignore" });
    children.push(bot);
    const decoy = spawn("bash", ["-c", `sleep 30 # tsx ${index}`], { stdio: "ignore" });
    children.push(decoy);
    await delay(100);
    const pids = await listed(root);
    expect(pids).toContain(String(bot.pid));
    expect(pids).not.toContain(String(decoy.pid));
  }, 20_000);

  it("still sees two real copies, and can exclude one pid", async () => {
    const { root, index } = repo();
    const first = spawn(process.execPath, [index], { cwd: root, stdio: "ignore" });
    const second = spawn(process.execPath, [index], { cwd: root, stdio: "ignore" });
    children.push(first, second);
    await delay(100);
    const both = await listed(root);
    expect(both).toEqual(expect.arrayContaining([String(first.pid), String(second.pid)]));
    const rest = await listed(root, String(first.pid));
    expect(rest).not.toContain(String(first.pid));
    expect(rest).toContain(String(second.pid));
  }, 20_000);
});
