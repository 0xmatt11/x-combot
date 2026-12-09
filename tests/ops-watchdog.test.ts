import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SELF_HEAL_EXIT_CODE,
  decideSelfHeal,
  selfHealTick,
  takeRecoveryMarker,
  writeRecoveryMarker,
  type HealState,
} from "../src/ops/watchdog.js";

describe("self-heal watchdog", () => {
  const quietMs = 60_000;
  const graceMs = 10_000;

  it("does nothing while events are fresh or the canary succeeds", () => {
    expect(
      decideSelfHeal({
        enabled: true,
        now: 100_000,
        lastEventAt: 90_000,
        quietMs,
        canaryOk: false,
        graceMs,
      }).action,
    ).toBe("ok");
    expect(
      decideSelfHeal({
        enabled: true,
        now: 200_000,
        lastEventAt: 0,
        quietMs,
        canaryOk: true,
        graceMs,
      }).reason,
    ).toBe("canary-ok");
    expect(
      decideSelfHeal({
        enabled: false,
        now: 200_000,
        lastEventAt: 0,
        quietMs,
        canaryOk: false,
        graceMs,
      }).action,
    ).toBe("ok");
  });

  it("reconnects in-process once, then exits without starting a second process", async () => {
    const state: HealState = {};
    const calls: string[] = [];
    let now = 200_000;
    const deps = {
      enabled: true,
      now: () => now,
      lastEventAt: () => 0,
      quietMs,
      graceMs,
      exitCode: SELF_HEAL_EXIT_CODE,
      canary: async () => false,
      reconnect: () => calls.push("reconnect"),
      writeRecovery: () => calls.push("marker"),
      exit: (code: number) => calls.push(`exit:${code}`),
    };
    expect(await selfHealTick(state, deps)).toBe("reconnect");
    now += 1_000;
    expect(await selfHealTick(state, deps)).toBe("ok");
    now += graceMs;
    expect(await selfHealTick(state, deps)).toBe("exit");
    expect(calls).toEqual(["reconnect", "marker", `exit:${SELF_HEAL_EXIT_CODE}`]);
    expect(calls.some((call) => call.includes("spawn"))).toBe(false);
  });

  it("writes a marker the next start can see, with no ids", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-heal-")), "marker.json");
    writeRecoveryMarker(file, Date.parse("2026-12-09T18:00:00.000Z"));
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toMatch(/\d{8,}/);
    expect(takeRecoveryMarker(file)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(takeRecoveryMarker(file)).toBe(false);
  });
});
