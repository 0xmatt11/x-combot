import { log } from "./log.js";

/** Supervisor restarts on these. Exit 75 stays reserved for an expired X login. */
export const UNHANDLED_REJECTION_EXIT_CODE = 90;
export const UNCAUGHT_EXCEPTION_EXIT_CODE = 91;

let installed = false;
let shuttingDown = false;

export function markProcessShuttingDown(): void {
  shuttingDown = true;
}

export function isProcessShuttingDown(): boolean {
  return shuttingDown;
}

export function fatalProcessExitCode(kind: "unhandledRejection" | "uncaughtException"): number {
  return kind === "unhandledRejection" ? UNHANDLED_REJECTION_EXIT_CODE : UNCAUGHT_EXCEPTION_EXIT_CODE;
}

/**
 * Log a process-level failure and exit with a distinct code.
 * A shutdown already in progress keeps its own exit path.
 */
export function handleFatalProcessError(
  kind: "unhandledRejection" | "uncaughtException",
  error: unknown,
  deps: {
    shuttingDown: boolean;
    exit: (code: number) => void;
    logError?: (message: string, extra?: unknown) => void;
  },
): void {
  const detail = error instanceof Error ? error.message : String(error);
  const logError = deps.logError ?? ((message: string, extra?: unknown) => log.error(message, extra));
  logError(`${kind}: ${detail}`, error);
  if (deps.shuttingDown) return;
  deps.exit(fatalProcessExitCode(kind));
}

/** Installed once, before the bot accepts work. */
export function installProcessGuards(): void {
  if (installed) return;
  installed = true;
  process.on("unhandledRejection", (reason) => {
    handleFatalProcessError("unhandledRejection", reason, {
      shuttingDown: isProcessShuttingDown(),
      exit: (code) => process.exit(code),
    });
  });
  process.on("uncaughtException", (error) => {
    handleFatalProcessError("uncaughtException", error, {
      shuttingDown: isProcessShuttingDown(),
      exit: (code) => process.exit(code),
    });
  });
}
