import fs from "node:fs";
import { writePrivateJson, readJsonFile } from "./snapshot.js";

export const SELF_HEAL_EXIT_CODE = 76;

export type HealAction = "ok" | "reconnect" | "exit";

export interface HealDecision {
  action: HealAction;
  reason: string;
}

/**
 * Quiet chat is normal. A restart happens only when the quiet window has passed
 * AND the canary failed, and only after one in-process reconnect.
 * The action is never "spawn": the process exits and the supervisor starts the next one.
 */
export function decideSelfHeal(input: {
  enabled: boolean;
  now: number;
  lastEventAt: number;
  quietMs: number;
  canaryOk: boolean;
  reconnectAttemptAt?: number;
  graceMs: number;
}): HealDecision {
  if (!input.enabled) return { action: "ok", reason: "disabled" };
  if (input.now - input.lastEventAt < input.quietMs) {
    return { action: "ok", reason: "events-fresh" };
  }
  if (input.canaryOk) return { action: "ok", reason: "canary-ok" };
  if (input.reconnectAttemptAt === undefined) {
    return { action: "reconnect", reason: "canary-failed" };
  }
  if (input.now - input.reconnectAttemptAt < input.graceMs) {
    return { action: "ok", reason: "reconnect-grace" };
  }
  return { action: "exit", reason: "canary-still-failing" };
}

export interface HealState {
  reconnectAttemptAt?: number;
}

export async function selfHealTick(
  state: HealState,
  deps: {
    enabled: boolean;
    now: () => number;
    lastEventAt: () => number;
    quietMs: number;
    graceMs: number;
    exitCode: number;
    canary: () => Promise<boolean>;
    /** Close and reopen the stream in this process. Must not start a second process. */
    reconnect: () => void;
    writeRecovery: () => void;
    exit: (code: number) => void;
    /** Sent before the process exits. Optional so older callers stay valid. */
    onSelfHeal?: () => Promise<void>;
  },
): Promise<HealAction> {
  const now = deps.now();
  const lastEventAt = deps.lastEventAt();
  const quiet = deps.enabled && now - lastEventAt >= deps.quietMs;
  const canaryOk = quiet ? await deps.canary() : true;
  const decision = decideSelfHeal({
    enabled: deps.enabled,
    now,
    lastEventAt,
    quietMs: deps.quietMs,
    canaryOk,
    reconnectAttemptAt: state.reconnectAttemptAt,
    graceMs: deps.graceMs,
  });
  if (decision.action === "reconnect") {
    state.reconnectAttemptAt = now;
    deps.reconnect();
    return "reconnect";
  }
  if (decision.action === "exit") {
    if (deps.onSelfHeal) {
      try {
        await deps.onSelfHeal();
      } catch {
        // Still exit. The supervisor starts the next process.
      }
    }
    deps.writeRecovery();
    deps.exit(deps.exitCode);
    return "exit";
  }
  if (decision.reason === "events-fresh" || decision.reason === "canary-ok" || decision.reason === "disabled") {
    state.reconnectAttemptAt = undefined;
  }
  return "ok";
}

export function writeRecoveryMarker(filePath: string, nowMs: number): void {
  writePrivateJson(filePath, { reason: "self-heal", at: new Date(nowMs).toISOString() });
}

/** Read and remove the marker. A bad file is removed and treated as absent. */
export function takeRecoveryMarker(filePath: string): boolean {
  const parsed = readJsonFile(filePath);
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Already gone.
  }
  if (!parsed || typeof parsed !== "object") return false;
  return (parsed as { reason?: unknown }).reason === "self-heal";
}
