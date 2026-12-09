import { spawn, type SpawnOptions } from "node:child_process";

export interface BackupResult {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
}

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
 * Run the configured backup program. Chat and alert callers only get ok/fail,
 * not the program's stdout (that stream can contain paths).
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
      const spawnOptions: SpawnOptions = { stdio: "ignore" };
      child = spawnImpl(argv[0]!, argv.slice(1), spawnOptions);
    } catch {
      finish({ ok: false, code: null, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      finish({ ok: false, code: null, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0 && !timedOut, code, timedOut });
    });
  });
}

export function backupChatLine(result: BackupResult): string {
  if (result.ok) return "Backup finished.";
  if (result.timedOut) return "Backup failed: timed out.";
  if (result.code === null) return "Backup failed: the command did not start.";
  return "Backup failed.";
}
