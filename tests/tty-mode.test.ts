import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("console mode", () => {
  it("switches the monitor when the mode file changes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "x-combot-tty-"));
    roots.push(root);
    const record = path.join(root, "record");
    const mode = path.join(root, "mode");
    const dash = path.join(root, "dash.sh");
    const log = path.join(root, "log.sh");
    writeFileSync(mode, "dashboard\n");
    writeFileSync(dash, `#!/bin/sh\necho dash >> "${record}"\ntrap 'exit 0' TERM INT\nwhile true; do sleep 5; done\n`);
    writeFileSync(log, `#!/bin/sh\necho log >> "${record}"\ntrap 'exit 0' TERM INT\nwhile true; do sleep 5; done\n`);
    chmodSync(dash, 0o755);
    chmodSync(log, 0o755);
    const child = spawn("bash", [path.resolve("scripts/tty1.sh")], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        X_COMBOT_TTY_MODE_FILE: mode,
        X_COMBOT_TTY_MODE: "dashboard",
        X_COMBOT_TTY_DASHBOARD_CMD: dash,
        X_COMBOT_TTY_TAIL_CMD: log,
        X_COMBOT_TTY_POLL_SEC: "0.4",
        X_COMBOT_LOG: path.join(root, "bot.log"),
      },
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    try {
      const started = await waitForRecord(record, "dash");
      expect(started).toContain("dash");
      writeFileSync(mode, "log\n");
      const switched = await waitForRecord(record, "log");
      expect(switched).toContain("log");
      const beforeStop = readFileSync(record, "utf8");
      if (child.pid) process.kill(child.pid, "SIGTERM");
      const code = await waitForExit(child);
      expect(code).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(readFileSync(record, "utf8")).toBe(beforeStop);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : "tty failed"}\n${stderr}`);
    } finally {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      }
    }
  }, 20_000);
});

function waitForExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForRecord(file: string, needle: string): Promise<string> {
  const started = Date.now();
  let text = "";
  while (Date.now() - started < 8_000) {
    try {
      text = readFileSync(file, "utf8");
    } catch {
      text = "";
    }
    if (text.includes(needle)) return text;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${needle}; saw ${text || "(empty)"}`);
}
