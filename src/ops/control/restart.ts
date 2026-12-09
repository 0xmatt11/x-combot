import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Supervisor restarts on every code except 75. 77 is the operator restart. */
export const OPERATOR_RESTART_EXIT_CODE = 77;

export function serviceHelperPath(root: string, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  const file = path.join(root, "deploy", "sbin", "xcombot-service-ctl");
  return exists(file) ? file : undefined;
}

export function restartMode(helperPresent: boolean, unitActive: boolean): "systemd" | "exit" {
  return helperPresent && unitActive ? "systemd" : "exit";
}

/**
 * Exit 77 so the supervisor starts the process again.
 * When the updater's service helper is present and the unit is active, stop that unit
 * and start it again after it goes inactive. The host is not rebooted.
 */
export async function requestProcessRestart(options: {
  root: string;
  exit: (code: number) => void;
  spawnImpl?: typeof spawn;
  existsImpl?: (file: string) => boolean;
}): Promise<void> {
  const spawnImpl = options.spawnImpl ?? spawn;
  const helper = serviceHelperPath(options.root, options.existsImpl);
  if (!helper) {
    options.exit(OPERATOR_RESTART_EXIT_CODE);
    return;
  }
  const active = (await runCommand(spawnImpl, helper, ["is-active"])) === 0;
  if (!active) {
    options.exit(OPERATOR_RESTART_EXIT_CODE);
    return;
  }
  const script = path.join(options.root, "scripts", "control-restart.cjs");
  const child = spawnImpl(process.execPath, [script, helper], {
    detached: true,
    stdio: "ignore",
  } satisfies SpawnOptions);
  child.unref?.();
  const stopped = await runCommand(spawnImpl, helper, ["stop"]);
  if (stopped !== 0) {
    if (child.pid) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // The helper process already exited.
      }
    }
    options.exit(OPERATOR_RESTART_EXIT_CODE);
  }
}

function runCommand(spawnImpl: typeof spawn, file: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(file, args, { stdio: "ignore" });
    } catch {
      resolve(1);
      return;
    }
    child.once("error", () => resolve(1));
    child.once("close", (code) => resolve(code ?? 1));
  });
}
