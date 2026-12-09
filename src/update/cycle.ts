import { judgeHealth } from "./health.js";
import type { AlertEvent, OpsNotifier } from "./notify.js";
import { formatReleaseLabel, shortSha } from "./semver.js";
import { markBad, pushHistory, rememberBuild, type UpdateState } from "./state.js";
import {
  decide,
  type UpdateObservation,
  type UpdatePlan,
  type UpdateTrigger,
} from "./decide.js";

export interface UpdateHost {
  fetch(): Promise<UpdateObservation>;
  build(input: { sha: string; npmCi: boolean }): Promise<{ ok: boolean; detail: string }>;
  stopService(): Promise<void>;
  instancesRunning(): Promise<number>;
  switchTo(sha: string, input: { npmCi: boolean; restoreModules: boolean }): Promise<void>;
  startService(): Promise<void>;
  readHealth(sinceMs: number): Promise<{
    serviceActive: boolean;
    logExcerpt: string;
    heartbeatMs?: number;
  }>;
  discardModuleBackup(): Promise<void>;
  prune(shas: string[]): Promise<void>;
  commitSubjects(fromSha: string | undefined, toSha: string): Promise<string[]>;
}

export interface CycleResult {
  ok: boolean;
  dryRun: boolean;
  plan: UpdatePlan;
  message: string;
  notify: boolean;
}

export async function runCycle(input: {
  trigger: UpdateTrigger;
  state: UpdateState;
  host: UpdateHost;
  nowMs: number;
  keepBuilds: number;
  minFreeBuild: number;
  minFreeReuse: number;
  allowNonFastForward: boolean;
  healthTimeoutMs: number;
  healthPollMs: number;
  requireStream: "auto" | "on" | "off";
  dryRun?: boolean;
  /** Clock for the health window. Defaults to the time the replacement process is started. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  notify?: OpsNotifier;
  log?: (line: string) => void;
}): Promise<{ state: UpdateState; result: CycleResult }> {
  const original = structuredClone(input.state);
  const state = structuredClone(input.state);
  const notify = input.notify ?? { async notify() {} };
  const log = input.log ?? (() => {});
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  try {
    if (input.trigger.kind === "pin" || input.trigger.kind === "unpin") {
      const plan = decide({
        trigger: input.trigger,
        state,
        observed: dummyObservation(state),
        minFreeBuild: input.minFreeBuild,
        minFreeReuse: input.minFreeReuse,
        allowNonFastForward: input.allowNonFastForward,
      });
      if (input.dryRun) {
        return { state: original, result: { ok: true, dryRun: true, plan, message: plan.reason, notify: false } };
      }
      if (plan.action === "pin") {
        state.pin = { at: new Date(input.nowMs).toISOString(), reason: plan.reason };
      } else if (plan.action === "unpin") {
        delete state.pin;
      }
      return { state, result: { ok: true, dryRun: false, plan, message: plan.reason, notify: false } };
    }

    const observed = await input.host.fetch();
    if (!state.currentSha) {
      state.currentSha = observed.currentSha;
      state.currentVersion = observed.currentVersion;
      state.knownGoodSha = observed.currentSha;
      state.knownGoodVersion = observed.currentVersion;
    }
    const plan = decide({
      trigger: input.trigger,
      state,
      observed: { ...observed, currentSha: state.currentSha, currentVersion: state.currentVersion ?? observed.currentVersion },
      minFreeBuild: input.minFreeBuild,
      minFreeReuse: input.minFreeReuse,
      allowNonFastForward: input.allowNonFastForward,
    });
    log(plan.reason);
    if (plan.action === "none") {
      const result = { ok: true, dryRun: Boolean(input.dryRun), plan, message: plan.reason, notify: plan.notify };
      if (!input.dryRun) await maybeNotify(state, result, plan, notify);
      return { state: input.dryRun ? original : state, result };
    }
    if (input.dryRun) {
      return {
        state: original,
        result: { ok: true, dryRun: true, plan, message: `Dry run: ${plan.reason}`, notify: false },
      };
    }
    if (plan.action === "deploy") {
      return finish(state, await deploy(input, state, plan, observed, sleep, log), notify);
    }
    if (plan.action === "rollback") {
      return finish(state, await rollback(input, state, plan, sleep, log), notify);
    }
    return {
      state,
      result: { ok: true, dryRun: false, plan, message: plan.reason, notify: false },
    };
  } catch (error) {
    const message = "The update did not finish. Check the service before trying again.";
    log(error instanceof Error ? error.message : message);
    const plan: UpdatePlan = { action: "none", code: "unverified-tip", reason: message, notify: true };
    const result: CycleResult = { ok: false, dryRun: false, plan, message, notify: true };
    if (!input.dryRun) await maybeNotify(state, result, plan, notify);
    return { state: input.dryRun ? original : state, result };
  }
}

async function finish(
  state: UpdateState,
  result: CycleResult,
  notify: OpsNotifier,
): Promise<{ state: UpdateState; result: CycleResult }> {
  await maybeNotify(state, result, result.plan, notify);
  return { state, result };
}

async function deploy(
  input: Parameters<typeof runCycle>[0],
  state: UpdateState,
  plan: Extract<UpdatePlan, { action: "deploy" }>,
  observed: UpdateObservation,
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<CycleResult> {
  const at = new Date(input.nowMs).toISOString();
  const built = await input.host.build({ sha: plan.sha, npmCi: plan.npmCi });
  if (!built.ok) {
    log(built.detail || "Checks failed.");
    await input.host.prune([plan.sha]);
    markBad(state, plan.sha, at, "checks");
    pushHistory(state, {
      sha: plan.sha,
      version: plan.version,
      at,
      result: "failed",
      action: "deploy",
      note: "Checks failed. The live checkout was not changed.",
    });
    return {
      ok: false,
      dryRun: false,
      plan,
      message: "The new version did not pass checks. The live checkout was not changed.",
      notify: true,
    };
  }
  const previousSha = state.knownGoodSha;
  const previousVersion = state.knownGoodVersion;
  const stopped = await stopOrAbort(input);
  if (!stopped.ok) return { ok: false, dryRun: false, plan, message: stopped.message, notify: true };
  try {
    await input.host.switchTo(plan.sha, { npmCi: plan.npmCi, restoreModules: false });
  } catch (error) {
    log(error instanceof Error ? error.message : "switch failed");
    await input.host.startService().catch(() => undefined);
    markBad(state, plan.sha, at, "switch");
    return {
      ok: false,
      dryRun: false,
      plan,
      message: "The checkout could not be switched. The previous version was started again.",
      notify: true,
    };
  }
  const started = await startOrRestore(input, sleep, log, previousSha, "deploy");
  if (!started.ok) {
    await input.host.prune([plan.sha]);
    markBad(state, plan.sha, at, started.stage);
    pushHistory(state, {
      sha: plan.sha,
      version: plan.version,
      at,
      result: "rolled-back",
      action: "deploy",
      note: started.message,
    });
    state.currentSha = previousSha;
    state.currentVersion = previousVersion;
    delete state.pendingAnnounce;
    return { ok: false, dryRun: false, plan, message: started.message, notify: true };
  }
  await input.host.discardModuleBackup();
  const dropped = rememberBuild(
    state,
    { sha: plan.sha, version: plan.version, builtAt: at, lockHash: observed.remoteLockHash },
    input.keepBuilds,
  );
  await input.host.prune(dropped);
  state.currentSha = plan.sha;
  state.currentVersion = plan.version;
  state.knownGoodSha = plan.sha;
  state.knownGoodVersion = plan.version;
  state.bad = state.bad.filter((row) => row.sha !== plan.sha);
  pushHistory(state, {
    sha: plan.sha,
    version: plan.version,
    at,
    result: "success",
    action: "deploy",
  });
  if (!state.announcedShas.includes(plan.sha)) {
    state.pendingAnnounce = {
      sha: plan.sha,
      version: plan.version,
      previousSha: previousSha,
      at,
      source: input.trigger.kind === "update-now" ? "update-now" : "auto",
    };
  }
  const label = formatReleaseLabel(plan.version) ?? plan.version;
  return {
    ok: true,
    dryRun: false,
    plan,
    message: `${label} (${shortSha(plan.sha)}) is running.`,
    notify: true,
  };
}

async function rollback(
  input: Parameters<typeof runCycle>[0],
  state: UpdateState,
  plan: Extract<UpdatePlan, { action: "rollback" }>,
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<CycleResult> {
  const at = new Date(input.nowMs).toISOString();
  const previousSha = state.currentSha;
  const previousVersion = state.currentVersion;
  const stopped = await stopOrAbort(input);
  if (!stopped.ok) return { ok: false, dryRun: false, plan, message: stopped.message, notify: true };
  try {
    await input.host.switchTo(plan.sha, { npmCi: false, restoreModules: true });
  } catch (error) {
    log(error instanceof Error ? error.message : "rollback switch failed");
    if (previousSha) {
      await input.host.switchTo(previousSha, { npmCi: false, restoreModules: true }).catch(() => undefined);
    }
    await input.host.startService().catch(() => undefined);
    return {
      ok: false,
      dryRun: false,
      plan,
      message: "Rollback did not switch the checkout.",
      notify: true,
    };
  }
  const started = await startOrRestore(input, sleep, log, previousSha, "rollback");
  if (!started.ok) {
    return { ok: false, dryRun: false, plan, message: started.message, notify: true };
  }
  state.currentSha = plan.sha;
  state.currentVersion = plan.version;
  state.knownGoodSha = plan.sha;
  state.knownGoodVersion = plan.version;
  if (plan.manual) {
    state.pin = { at, reason: "Paused after a rollback." };
  }
  delete state.pendingAnnounce;
  pushHistory(state, {
    sha: plan.sha,
    version: plan.version,
    at,
    result: "success",
    action: "rollback",
  });
  const label = formatReleaseLabel(plan.version) ?? plan.version;
  return {
    ok: true,
    dryRun: false,
    plan,
    message: `Rolled back to ${label} (${shortSha(plan.sha)}). Automatic updates are paused.`,
    notify: true,
  };
}

async function stopOrAbort(
  input: Parameters<typeof runCycle>[0],
): Promise<{ ok: true } | { ok: false; message: string }> {
  await input.host.stopService();
  const running = await input.host.instancesRunning();
  if (running > 0) {
    return {
      ok: false,
      message: "The bot was still running, so the files were left alone.",
    };
  }
  return { ok: true };
}

async function startOrRestore(
  input: Parameters<typeof runCycle>[0],
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
  previousSha: string | undefined,
  kind: "deploy" | "rollback",
): Promise<{ ok: true } | { ok: false; stage: "start" | "health"; message: string }> {
  const startedAt = input.clock?.() ?? Date.now();
  const noun = kind === "deploy" ? "The new version" : "The selected version";
  try {
    await input.host.startService();
  } catch (error) {
    log(error instanceof Error ? error.message : "start failed");
    await restorePrevious(input, previousSha);
    return { ok: false, stage: "start", message: `${noun} did not start and the previous checkout was restored.` };
  }
  const health = await waitForHealth(input, sleep, startedAt);
  if (health.status === "ready") return { ok: true };
  await restorePrevious(input, previousSha);
  return {
    ok: false,
    stage: "health",
    message:
      kind === "deploy"
        ? "The new version failed its health check and was rolled back."
        : "The selected version failed its health check. The previous checkout was restored.",
  };
}

async function restorePrevious(
  input: Parameters<typeof runCycle>[0],
  previousSha: string | undefined,
): Promise<void> {
  await input.host.stopService().catch(() => undefined);
  if (!previousSha) return;
  await input.host.switchTo(previousSha, { npmCi: false, restoreModules: true }).catch(() => undefined);
  await input.host.startService().catch(() => undefined);
}

async function waitForHealth(
  input: Parameters<typeof runCycle>[0],
  sleep: (ms: number) => Promise<void>,
  startedAt: number,
): Promise<{ status: "ready" | "pending" | "failed"; reason: string }> {
  let now = startedAt;
  let last: { status: "ready" | "pending" | "failed"; reason: string } = {
    status: "pending",
    reason: "Waiting for the service to start.",
  };
  while (now - startedAt <= input.healthTimeoutMs) {
    const snapshot = await input.host.readHealth(startedAt);
    last = judgeHealth({
      ...snapshot,
      startedAtMs: startedAt,
      nowMs: now,
      timeoutMs: input.healthTimeoutMs,
      requireStream: input.requireStream,
    });
    if (last.status !== "pending") return last;
    await sleep(input.healthPollMs);
    now += input.healthPollMs;
  }
  return last.status === "pending" ? { status: "failed", reason: last.reason } : last;
}

async function maybeNotify(
  state: UpdateState,
  result: CycleResult,
  plan: UpdatePlan,
  notify: OpsNotifier,
): Promise<void> {
  if (!result.notify) return;
  const sha = plan.action === "deploy" || plan.action === "rollback" ? plan.sha : state.currentSha;
  const version = plan.action === "deploy" || plan.action === "rollback" ? plan.version : state.currentVersion;
  const key = `${result.ok ? plan.action : "failure"}:${sha ?? ""}:${result.message}`;
  if (state.lastNoticeKey === key) return;
  const kind: AlertEvent["kind"] =
    plan.action === "rollback" && result.ok
      ? "rollback"
      : plan.action === "deploy" && result.ok
        ? "update"
        : plan.action === "none"
          ? "skip"
          : "failure";
  await notify.notify({ kind, sha, version, summary: result.message });
  state.lastNoticeKey = key;
}

export function baselineIfNeeded(state: UpdateState, observed: UpdateObservation): void {
  if (state.currentSha) return;
  state.currentSha = observed.currentSha;
  state.currentVersion = observed.currentVersion;
  state.knownGoodSha = observed.currentSha;
  state.knownGoodVersion = observed.currentVersion;
}

function dummyObservation(state: UpdateState): UpdateObservation {
  const sha = state.currentSha ?? "0".repeat(40);
  return {
    currentSha: sha,
    currentVersion: state.currentVersion ?? "1.0.0",
    remoteSha: sha,
    remoteVersion: state.currentVersion ?? "1.0.0",
    fastForward: true,
    remoteVerified: true,
    dirtyPaths: [],
    freeBytes: Number.MAX_SAFE_INTEGER,
    currentLockHash: "a",
    remoteLockHash: "a",
    kept: state.builds,
  };
}
