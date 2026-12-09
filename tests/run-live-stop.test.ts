import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = path.resolve("scripts/run-live.sh");

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("run-live stop", () => {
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

  it("exits on SIGTERM without starting a second child", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x-combot-stop-"));
    dirs.push(dir);
    const logPath = path.join(dir, "bot.log");
    const child = spawn("bash", [script], {
      env: {
        ...process.env,
        X_COMBOT_SUPERVISOR_TEST: "signal-stop",
        X_COMBOT_LOG: logPath,
        X_COMBOT_PIDFILE: path.join(dir, "supervisor.pid"),
        X_COMBOT_TERM_GRACE_SEC: "5",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const started = Date.now();
    while (!fs.existsSync(logPath) || !fs.readFileSync(logPath, "utf8").includes("supervisor starting")) {
      if (child.exitCode !== null) throw new Error(`supervisor exited early ${child.exitCode}: ${stderr}`);
      if (Date.now() - started > 5_000) throw new Error(`supervisor did not start: ${stderr}`);
      await delay(50);
    }

    child.kill("SIGTERM");
    const code = await Promise.race([
      new Promise<number | null>((resolve) => child.once("exit", (status) => resolve(status))),
      delay(8_000).then(() => {
        throw new Error(`supervisor did not exit after SIGTERM: ${stderr}\n${fs.readFileSync(logPath, "utf8")}`);
      }),
    ]);
    expect(code).toBe(0);
    const log = fs.readFileSync(logPath, "utf8");
    expect(log.match(/supervisor starting/g)?.length).toBe(1);
    expect(log.includes("restart in")).toBe(false);
    expect(fs.existsSync(path.join(dir, "supervisor.pid"))).toBe(false);
  });
});
