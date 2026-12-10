import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Supervisor restarts on every code except 75. 77 is the operator restart. */
export const OPERATOR_RESTART_EXIT_CODE = 77;

/** Installed helper. The updater unit calls it the same way: `sudo -n` and this path. */
export const INSTALLED_SERVICE_HELPER = "/usr/local/sbin/xcombot-service-ctl";

export function serviceHelperPath(root: string, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  const file = path.join(root, "deploy", "sbin", "xcombot-service-ctl");
  return exists(file) ? file : undefined;
}

export function restartMode(helperPresent: boolean, unitActive: boolean): "systemd" | "exit" {
  return helperPresent && unitActive ? "systemd" : "exit";
}

export interface ServiceControlInvocation {
  bin: string;
  args: string[];
}

/**
 * Same command the updater uses. `XCOMBOT_UPDATE_SYSTEMCTL` wins.
 * Otherwise `sudo -n` plus the installed helper. The copy in the checkout
 * is only for a machine that has not installed the helper.
 */
export function serviceControlInvocation(
  env: NodeJS.ProcessEnv,
  root: string,
  exists: (file: string) => boolean = fs.existsSync,
): ServiceControlInvocation | undefined {
  const configured = (env.XCOMBOT_UPDATE_SYSTEMCTL ?? "").trim().split(/\s+/).filter(Boolean);
  if (configured.length > 0 && configured[0]) {
    return { bin: configured[0], args: configured.slice(1) };
  }
  if (exists(INSTALLED_SERVICE_HELPER)) {
    return { bin: "/usr/bin/sudo", args: ["-n", INSTALLED_SERVICE_HELPER] };
  }
  const local = serviceHelperPath(root, exists);
  if (!local) return undefined;
  return { bin: local, args: [] };
}

/**
 * The detached restarter only starts the service helper, directly or with `sudo -n`.
 * A custom wrapper would be stopped here and never started again.
 */
export function detachedRestarterAccepts(spec: ServiceControlInvocation): boolean {
  if (spec.args.length === 0 && path.basename(spec.bin) === "xcombot-service-ctl") return true;
  return (
    path.basename(spec.bin) === "sudo" &&
    spec.args.length === 2 &&
    spec.args[0] === "-n" &&
    path.basename(spec.args[1] ?? "") === "xcombot-service-ctl"
  );
}

/**
 * Exit 77 so the supervisor starts the process again.
 * When the service helper can see an active unit, stop that unit and start it
 * again after it goes inactive. The helper is invoked with the same sudo path
 * as the updater. The host is not rebooted.
 */
export async function requestProcessRestart(options: {
  root: string;
  exit: (code: number) => void;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  existsImpl?: (file: string) => boolean;
}): Promise<void> {
  const spawnImpl = options.spawnImpl ?? spawn;
  const spec = serviceControlInvocation(options.env ?? {}, options.root, options.existsImpl ?? fs.existsSync);
  if (!spec || !detachedRestarterAccepts(spec)) {
    options.exit(OPERATOR_RESTART_EXIT_CODE);
    return;
  }
  const active = (await runCommand(spawnImpl, spec.bin, [...spec.args, "is-active"])) === 0;
  if (!active) {
    options.exit(OPERATOR_RESTART_EXIT_CODE);
    return;
  }
  const script = path.join(options.root, "scripts", "control-restart.cjs");
  const child = spawnImpl(process.execPath, [script, spec.bin, ...spec.args], {
    detached: true,
    stdio: "ignore",
  } satisfies SpawnOptions);
  child.unref?.();
  const stopped = await runCommand(spawnImpl, spec.bin, [...spec.args, "stop"]);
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
