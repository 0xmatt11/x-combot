import fs from "node:fs";
import { spawn, type SpawnOptions } from "node:child_process";

export interface BackupResult {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  /** The program never started, or sudo refused. This is not a failed backup. */
  permission?: boolean;
  /** The program was killed by a signal. This is a failed backup. */
  signaled?: boolean;
}

/** Root helper the service account runs with `sudo -n`. No arguments. */
export const BACKUP_HELPER_PATH = "/usr/local/sbin/xcombot-backup";
const ROOT_BACKUP_SCRIPT = "/usr/local/sbin/xcombot-backup.sh";

const SAFE_PART = /^[A-Za-z0-9_./:+-]+$/;

/**
 * Split a configured command into argv. No shell.
 * Rejects quotes, pipes, and other metacharacters so the value cannot become a script.
 */
export function parseBackupCommand(command: string): string[] | undefined {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return undefined;
  if (!parts.every((part) => SAFE_PART.test(part))) return undefined;
  return parts;
}

/**
 * The manual backup path uses the sudo helper when it is installed.
 * A custom command that is not the root-only script is left alone.
 */
export function manualBackupCommand(
  configured: string,
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const trimmed = configured.trim();
  if (trimmed === ROOT_BACKUP_SCRIPT && exists(BACKUP_HELPER_PATH)) return `/usr/bin/sudo -n ${BACKUP_HELPER_PATH}`;
  return trimmed;
}

/**
 * Run the configured backup program. Chat and alert callers only get ok/fail,
 * not the program's stdout (that stream can contain paths).
 * Stderr is read only to tell a sudo refusal from a backup that actually failed.
 */
export async function runExternalBackup(options: {
  command: string;
  timeoutMs: number;
  spawnImpl?: typeof spawn;
}): Promise<BackupResult> {
  const argv = parseBackupCommand(options.command);
  if (!argv) return { ok: false, code: null, timedOut: false };
  const spawnImpl = options.spawnImpl ?? spawn;
  return new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const finish = (result: BackupResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      const spawnOptions: SpawnOptions = { stdio: ["ignore", "ignore", "pipe"] };
      child = spawnImpl(argv[0]!, argv.slice(1), spawnOptions);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ ok: false, code: null, timedOut: false, ...(startDenied(code) ? { permission: true } : {}) });
      return;
    }
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBytes > 2_000) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderr.push(buffer);
      stderrBytes += buffer.length;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (timedOut) {
        finish({ ok: false, code: null, timedOut: true });
        return;
      }
      finish({
        ok: false,
        code: null,
        timedOut: false,
        ...(startDenied(error.code) ? { permission: true } : {}),
      });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const killed = Boolean(signal) && !timedOut;
      const denied = !timedOut && !killed && sudoRefused(Buffer.concat(stderr).toString("utf8"));
      finish({
        ok: code === 0 && !timedOut,
        code,
        timedOut,
        ...(denied ? { permission: true } : {}),
        ...(killed ? { signaled: true } : {}),
      });
    });
  });
}

function startDenied(code: string | undefined): boolean {
  return code === "EACCES" || code === "EPERM" || code === "ENOENT";
}

function sudoRefused(stderr: string): boolean {
  return /a password is required|not allowed to (?:run|execute)|no tty present|a terminal is required|sorry,/i.test(
    stderr,
  );
}

export function backupChatLine(result: BackupResult): string {
  if (result.ok) return "Backup finished.";
  if (result.timedOut) return "Backup failed: timed out.";
  if (result.permission) return "Backup did not start. The service account is not allowed to run it yet.";
  if (result.signaled) return "Backup failed.";
  if (result.code === null) return "Backup failed: the command did not start.";
  return "Backup failed.";
}
