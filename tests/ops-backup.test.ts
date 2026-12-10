import { execFile, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { backupChatLine, parseBackupCommand, runExternalBackup } from "../src/ops/backup.js";

describe("backup command", () => {
  it("rejects a shell pipeline", () => {
    expect(parseBackupCommand("echo hi; rm -rf /")).toBeUndefined();
    expect(parseBackupCommand("/bin/true")).toEqual(["/bin/true"]);
  });

  it("reports success and failure without returning program output", async () => {
    const ok = await runExternalBackup({ command: "/bin/true", timeoutMs: 5_000 });
    expect(ok).toEqual({ ok: true, code: 0, timedOut: false });
    expect(backupChatLine(ok)).toBe("Backup finished.");
    const failed = await runExternalBackup({ command: "/bin/false", timeoutMs: 5_000 });
    expect(failed.ok).toBe(false);
    expect(backupChatLine(failed)).toBe("Backup failed.");
    const timed = await runExternalBackup({ command: "/bin/sleep 30", timeoutMs: 200 });
    expect(timed.timedOut).toBe(true);
    expect(backupChatLine(timed)).toContain("timed out");
  });

  it("treats a signal kill as a failed backup, not a missing permission", async () => {
    const result = await runExternalBackup({
      command: "/bin/true",
      timeoutMs: 5_000,
      spawnImpl: (() => {
        const child = new EventEmitter() as ChildProcess;
        child.kill = () => true;
        queueMicrotask(() => child.emit("close", null, "SIGKILL"));
        return child;
      }) as unknown as typeof spawn,
    });
    expect(result.permission).toBeUndefined();
    expect(result.signaled).toBe(true);
    expect(result.ok).toBe(false);
    expect(backupChatLine(result)).toBe("Backup failed.");
  });
});

describe("restore script", () => {
  const script = path.resolve("scripts/restore.sh");

  it("refuses while the service is active and copies when it is not", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-restore-"));
    const src = path.join(root, "src");
    fs.mkdirSync(src);
    for (const name of ["bot.sqlite", "chat-keys.json", "chat-remote-keys.json", "tokens.json", ".env"]) {
      fs.writeFileSync(path.join(src, name), `${name}\n`);
    }
    const active = await run(script, [src], {
      X_COMBOT_RESTORE_ROOT: root,
      X_COMBOT_RESTORE_ACTIVE_CMD: "exit 0",
    });
    expect(active.code).not.toBe(0);
    expect(active.stderr).toContain("Refusing");
    expect(fs.existsSync(path.join(root, "data", "bot.sqlite"))).toBe(false);

    const quiet = await run(script, [src], {
      X_COMBOT_RESTORE_ROOT: root,
      X_COMBOT_RESTORE_ACTIVE_CMD: "exit 1",
    });
    expect(quiet.code).toBe(0);
    expect(fs.readFileSync(path.join(root, "data", "chat-keys.json"), "utf8")).toContain("chat-keys");
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toContain(".env");
    const mode = fs.statSync(path.join(root, "data", "tokens.json")).mode & 0o777;
    expect(mode).toBe(0o600);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("drops a leftover WAL so it cannot replay over the restored database", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-restore-wal-"));
    const data = path.join(root, "data");
    fs.mkdirSync(data);
    const livePath = path.join(data, "bot.sqlite");
    const live = new Database(livePath);
    live.pragma("journal_mode = WAL");
    live.exec("CREATE TABLE sample (v TEXT)");
    live.prepare("INSERT INTO sample (v) VALUES (?)").run("base");
    live.pragma("wal_checkpoint(TRUNCATE)");
    live.prepare("INSERT INTO sample (v) VALUES (?)").run("stale");
    const staleDb = fs.readFileSync(livePath);
    const staleWal = fs.readFileSync(`${livePath}-wal`);
    const staleShm = fs.readFileSync(`${livePath}-shm`);
    live.close();
    fs.writeFileSync(livePath, staleDb);
    fs.writeFileSync(`${livePath}-wal`, staleWal);
    fs.writeFileSync(`${livePath}-shm`, staleShm);

    const src = path.join(root, "src");
    fs.mkdirSync(src);
    const backup = new Database(path.join(src, "bot.sqlite"));
    backup.exec("CREATE TABLE sample (v TEXT)");
    backup.prepare("INSERT INTO sample (v) VALUES (?)").run("fresh");
    backup.pragma("wal_checkpoint(TRUNCATE)");
    backup.close();
    fs.rmSync(path.join(src, "bot.sqlite-wal"), { force: true });
    fs.rmSync(path.join(src, "bot.sqlite-shm"), { force: true });
    for (const name of ["chat-keys.json", "chat-remote-keys.json", "tokens.json", ".env"]) {
      fs.writeFileSync(path.join(src, name), `${name}\n`);
    }

    const result = await run(script, [src], {
      X_COMBOT_RESTORE_ROOT: root,
      X_COMBOT_RESTORE_ACTIVE_CMD: "exit 1",
    });
    expect(result.code).toBe(0);
    const opened = new Database(livePath);
    const rows = opened.prepare("SELECT v FROM sample").all() as { v: string }[];
    opened.close();
    expect(rows.map((row) => row.v)).toEqual(["fresh"]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env: { ...process.env, ...env } }, (error, _stdout, stderr) => {
      const code = typeof error === "object" && error && "code" in error ? Number(error.code) : 0;
      resolve({ code: Number.isFinite(code) ? code : 1, stderr });
    });
  });
}
