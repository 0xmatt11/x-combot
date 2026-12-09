import { describe, expect, it } from "vitest";
import { runCycle, type UpdateHost } from "../src/update/cycle.js";
import {
  decide,
  isProtectedRel,
  localEditPaths,
  porcelainEntries,
  porcelainPaths,
  unexpectedDirty,
  type UpdateObservation,
} from "../src/update/decide.js";
import { judgeHealth } from "../src/update/health.js";
import { emptyState, type UpdateState } from "../src/update/state.js";

const OLD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const KEPT = "cccccccccccccccccccccccccccccccccccccccc";

function observation(overrides: Partial<UpdateObservation> = {}): UpdateObservation {
  return {
    currentSha: OLD,
    currentVersion: "1.0.0",
    remoteSha: NEW,
    remoteVersion: "1.1.0",
    fastForward: true,
    remoteVerified: true,
    dirtyPaths: [],
    freeBytes: 5_000_000_000,
    currentLockHash: "lock-a",
    remoteLockHash: "lock-b",
    kept: [
      { sha: OLD, version: "1.0.0", builtAt: "2026-12-01T00:00:00.000Z", lockHash: "lock-a" },
      { sha: KEPT, version: "1.0.1", builtAt: "2026-12-02T00:00:00.000Z", lockHash: "lock-a" },
    ],
    ...overrides,
  };
}

function state(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    ...emptyState(),
    currentSha: OLD,
    currentVersion: "1.0.0",
    knownGoodSha: OLD,
    knownGoodVersion: "1.0.0",
    builds: observation().kept,
    ...overrides,
  };
}

const limits = { minFreeBuild: 1000, minFreeReuse: 100, allowNonFastForward: false };

describe("update decisions", () => {
  it("deploys a new fast-forward commit", () => {
    const plan = decide({ trigger: { kind: "auto" }, state: state(), observed: observation(), ...limits });
    expect(plan).toMatchObject({ action: "deploy", sha: NEW, version: "1.1.0", npmCi: true });
  });

  it("does nothing when the tip is already deployed", () => {
    const plan = decide({
      trigger: { kind: "auto" },
      state: state(),
      observed: observation({ remoteSha: OLD, remoteVersion: "1.0.0", remoteLockHash: "lock-a" }),
      ...limits,
    });
    expect(plan).toMatchObject({ action: "none", code: "up-to-date", notify: false });
  });

  it("skips automatic updates while pinned and still allows an explicit update", () => {
    const pinned = state({ pin: { at: "t", reason: "hold" } });
    expect(decide({ trigger: { kind: "auto" }, state: pinned, observed: observation(), ...limits }).action).toBe("none");
    expect(
      decide({ trigger: { kind: "update-now" }, state: pinned, observed: observation(), ...limits }).action,
    ).toBe("deploy");
  });

  it("skips a commit that already failed until a newer one exists", () => {
    const failed = state({ bad: [{ sha: NEW, at: "t", reason: "health" }] });
    expect(decide({ trigger: { kind: "auto" }, state: failed, observed: observation(), ...limits })).toMatchObject({
      code: "bad-commit",
    });
    expect(decide({ trigger: { kind: "update-now" }, state: failed, observed: observation(), ...limits })).toMatchObject({
      code: "bad-commit",
    });
    const newer = "dddddddddddddddddddddddddddddddddddddddd";
    expect(
      decide({
        trigger: { kind: "auto" },
        state: failed,
        observed: observation({ remoteSha: newer }),
        ...limits,
      }).action,
    ).toBe("deploy");
  });

  it("refuses a dirty tree, a full disk, an unverified tip, and a non-fast-forward", () => {
    expect(
      decide({
        trigger: { kind: "auto" },
        state: state(),
        observed: observation({ dirtyPaths: ["src/local.ts"] }),
        ...limits,
      }),
    ).toMatchObject({ code: "dirty" });
    expect(
      decide({
        trigger: { kind: "auto" },
        state: state(),
        observed: observation({ freeBytes: 10 }),
        ...limits,
      }),
    ).toMatchObject({ code: "disk" });
    expect(
      decide({
        trigger: { kind: "auto" },
        state: state(),
        observed: observation({ remoteVerified: false }),
        ...limits,
      }),
    ).toMatchObject({ code: "unverified-tip" });
    expect(
      decide({
        trigger: { kind: "auto" },
        state: state(),
        observed: observation({ fastForward: false }),
        ...limits,
      }),
    ).toMatchObject({ code: "not-fast-forward" });
    expect(
      decide({
        trigger: { kind: "auto" },
        state: state(),
        observed: observation({ fastForward: false }),
        ...limits,
        allowNonFastForward: true,
      }).action,
    ).toBe("deploy");
  });

  it("rolls back to the previous saved build or a version", () => {
    const previous = decide({
      trigger: { kind: "rollback" },
      state: state({ currentSha: NEW, knownGoodSha: OLD }),
      observed: observation({ currentSha: NEW }),
      ...limits,
    });
    expect(previous).toMatchObject({ action: "rollback", sha: OLD, version: "1.0.0", manual: true });
    const byVersion = decide({
      trigger: { kind: "rollback", ref: "v1.0.1" },
      state: state({ currentSha: NEW, knownGoodSha: NEW }),
      observed: observation({ currentSha: NEW }),
      ...limits,
    });
    expect(byVersion).toMatchObject({ action: "rollback", sha: KEPT, version: "1.0.1" });
    const missing = decide({
      trigger: { kind: "rollback", ref: "9.9.9" },
      state: state(),
      observed: observation(),
      ...limits,
    });
    expect(missing).toMatchObject({ code: "unknown-target" });
  });

  it("ignores overlay paths and refuses protected paths", () => {
    expect(unexpectedDirty(["src/a.ts", "local/settings.json"], ["local/settings.json"])).toEqual(["src/a.ts"]);
    expect(porcelainPaths(" M src/a.ts\n?? local/settings.json\nR  old.ts -> src/b.ts")).toEqual([
      "src/a.ts",
      "local/settings.json",
      "src/b.ts",
    ]);
    const entries = porcelainEntries(" M src/a.ts\n?? .npm/\n?? stray.ts\n");
    expect(localEditPaths(entries, [], [".npm"])).toEqual(["src/a.ts", "stray.ts"]);
    expect(localEditPaths(entries, ["stray.ts"], [".npm/"])).toEqual(["src/a.ts"]);
    expect(
      localEditPaths([{ code: " M", path: ".npm/tracked" }], [], [".npm/", ".npm/tracked"]),
    ).toEqual([".npm/tracked"]);
    expect(isProtectedRel(".env")).toBe(true);
    expect(isProtectedRel("data/bot.sqlite")).toBe(true);
    expect(isProtectedRel("src/ok.ts")).toBe(false);
  });
});

describe("health check", () => {
  const base = { startedAtMs: 0, timeoutMs: 1000, requireStream: "auto" as const };

  it("is ready when the service started and the stream connected", () => {
    expect(
      judgeHealth({
        ...base,
        nowMs: 10,
        serviceActive: true,
        logExcerpt: "Authenticated as @bot\nConnected to GET /2/activity/stream\n",
      }).status,
    ).toBe("ready");
  });

  it("is ready without a stream when the process is not watching one", () => {
    expect(
      judgeHealth({
        ...base,
        nowMs: 10,
        serviceActive: true,
        logExcerpt: "Authenticated as @bot\nHang watchdog: heartbeat every 60000ms.\n",
      }).status,
    ).toBe("ready");
  });

  it("waits, then fails, when the stream does not connect", () => {
    const logExcerpt = "Authenticated as @bot\nHang watchdog: heartbeat every 60000ms, watching the Activity stream.\n";
    expect(
      judgeHealth({ ...base, nowMs: 10, serviceActive: true, logExcerpt }).status,
    ).toBe("pending");
    expect(
      judgeHealth({ ...base, nowMs: 1000, serviceActive: true, logExcerpt }).status,
    ).toBe("failed");
  });
});

describe("update cycle", () => {
  function host(overrides?: {
    buildOk?: boolean;
    failFirstStart?: boolean;
    health?: { serviceActive: boolean; logExcerpt: string; heartbeatMs?: number };
    onHealth?: (sinceMs: number) => void;
  }): UpdateHost & { calls: string[] } {
    const calls: string[] = [];
    let instances = 0;
    const health = overrides?.health ?? {
      serviceActive: true,
      logExcerpt: "Authenticated as @bot\nConnected to GET /2/activity/stream\n",
    };
    return {
      calls,
      async fetch() {
        calls.push("fetch");
        return observation();
      },
      async build() {
        calls.push("build");
        return { ok: overrides?.buildOk !== false, detail: overrides?.buildOk === false ? "nope" : "" };
      },
      async stopService() {
        calls.push("stop");
        instances = 0;
      },
      async instancesRunning() {
        return instances;
      },
      async switchTo(sha: string) {
        calls.push(`switch:${sha.slice(0, 4)}`);
      },
      async startService() {
        if (overrides?.failFirstStart && calls.filter((call) => call === "start").length === 0) {
          calls.push("start");
          throw new Error("start failed");
        }
        if (instances > 0) throw new Error("already running");
        calls.push("start");
        instances = 1;
      },
      async readHealth(sinceMs: number) {
        calls.push("health");
        overrides?.onHealth?.(sinceMs);
        return health;
      },
      async discardModuleBackup() {
        calls.push("discard");
      },
      async prune() {
        calls.push("prune");
      },
      async commitSubjects() {
        return [];
      },
    };
  }

  const cycle = {
    nowMs: 1_000,
    keepBuilds: 5,
    minFreeBuild: 1000,
    minFreeReuse: 100,
    allowNonFastForward: false,
    healthTimeoutMs: 0,
    healthPollMs: 1,
    requireStream: "auto" as const,
    sleep: async () => {},
  };

  it("does not switch or restart when checks fail, and remembers the commit", async () => {
    const fake = host({ buildOk: false });
    const logged: string[] = [];
    const notes: string[] = [];
    const ran = await runCycle({
      trigger: { kind: "auto" },
      state: state(),
      host: fake,
      ...cycle,
      log: (line) => logged.push(line),
      notify: {
        async notify(event) {
          notes.push(event.summary);
        },
      },
    });
    expect(fake.calls).toEqual(["fetch", "build", "prune"]);
    expect(ran.result.ok).toBe(false);
    expect(ran.result.message).toMatch(/did not pass checks/i);
    expect(logged.some((line) => line.includes("nope"))).toBe(true);
    expect(notes).toEqual([ran.result.message]);
    expect(notes.join("\n")).not.toContain("nope");
    expect(ran.state.pendingAnnounce).toBeUndefined();
    expect(ran.state.bad.map((row) => row.sha)).toContain(NEW);
    expect(ran.state.currentSha).toBe(OLD);
  });

  it("rolls back and does not announce when the health check fails", async () => {
    const fake = host({ health: { serviceActive: false, logExcerpt: "" } });
    const ran = await runCycle({ trigger: { kind: "update-now" }, state: state(), host: fake, ...cycle });
    expect(fake.calls).toEqual([
      "fetch",
      "build",
      "stop",
      "switch:bbbb",
      "start",
      "health",
      "stop",
      "switch:aaaa",
      "start",
      "prune",
    ]);
    expect(ran.result.message).toMatch(/rolled back/i);
    expect(ran.state.pendingAnnounce).toBeUndefined();
    expect(ran.state.pin).toBeUndefined();
    expect(ran.state.currentSha).toBe(OLD);
    expect(ran.state.bad.map((row) => row.sha)).toContain(NEW);
    expect(ran.state.history[0]).toMatchObject({ result: "rolled-back", action: "deploy" });
  });

  it("marks a healthy deploy for announcement and restarts once", async () => {
    const fake = host();
    const ran = await runCycle({ trigger: { kind: "auto" }, state: state(), host: fake, ...cycle });
    expect(fake.calls.filter((call) => call === "start")).toEqual(["start"]);
    expect(ran.result.ok).toBe(true);
    expect(ran.state.pendingAnnounce).toMatchObject({ sha: NEW, version: "1.1.0", source: "auto" });
    expect(ran.state.currentVersion).toBe("1.1.0");
    expect(ran.state.knownGoodSha).toBe(NEW);
  });

  it("does not build or switch on a dry run", async () => {
    const fake = host();
    const before = state();
    const ran = await runCycle({ trigger: { kind: "auto" }, state: before, host: fake, ...cycle, dryRun: true });
    expect(fake.calls).toEqual(["fetch"]);
    expect(ran.state).toEqual(before);
    expect(ran.result.dryRun).toBe(true);
  });

  it("rolls back when the new service fails to start", async () => {
    const fake = host({ failFirstStart: true });
    const ran = await runCycle({ trigger: { kind: "auto" }, state: state(), host: fake, ...cycle });
    expect(fake.calls).toEqual(["fetch", "build", "stop", "switch:bbbb", "start", "stop", "switch:aaaa", "start", "prune"]);
    expect(ran.result.ok).toBe(false);
    expect(ran.result.message).toMatch(/previous checkout was restored/i);
    expect(ran.state.pendingAnnounce).toBeUndefined();
    expect(ran.state.currentSha).toBe(OLD);
    expect(ran.state.bad.map((row) => row.sha)).toContain(NEW);
  });

  it("ignores a heartbeat written before the replacement process starts", async () => {
    let since = 0;
    const fake = host({
      health: { serviceActive: true, logExcerpt: "Authenticated as @bot\n", heartbeatMs: 1_000 },
      onHealth: (value) => {
        since = value;
      },
    });
    const ran = await runCycle({
      trigger: { kind: "auto" },
      state: state(),
      host: fake,
      ...cycle,
      clock: () => 50_000,
    });
    expect(since).toBe(50_000);
    expect(ran.result.ok).toBe(false);
    expect(ran.state.currentSha).toBe(OLD);
    expect(ran.state.pendingAnnounce).toBeUndefined();
  });

  it("pauses automatic updates after a manual rollback and does not announce", async () => {
    const fake = host();
    const ran = await runCycle({
      trigger: { kind: "rollback", ref: "1.0.1" },
      state: state({ currentSha: NEW, currentVersion: "1.1.0", knownGoodSha: NEW, knownGoodVersion: "1.1.0" }),
      host: fake,
      ...cycle,
    });
    expect(fake.calls).not.toContain("build");
    expect(ran.result.ok).toBe(true);
    expect(ran.state.pin?.reason).toMatch(/rollback/i);
    expect(ran.state.pendingAnnounce).toBeUndefined();
    expect(ran.state.currentSha).toBe(KEPT);
  });
});
