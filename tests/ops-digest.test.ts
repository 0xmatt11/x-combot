import { afterEach, describe, expect, it } from "vitest";
import {
  buildDigest,
  composeGroupDigest,
  digestDue,
  parseDigestArgs,
  runDigestSweep,
} from "../src/ops/digest.js";
import { Store } from "../src/store.js";

const stores: Store[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

describe("group digests", () => {
  it("parses the admin switch and stays off until asked", () => {
    expect(parseDigestArgs("")).toEqual({ action: "status" });
    expect(parseDigestArgs("on")).toEqual({ action: "set", daily: true });
    expect(parseDigestArgs("weekly off")).toEqual({ action: "set", weekly: false });
    expect(parseDigestArgs("nope").action).toBe("usage");
  });

  it("is due after the local hour and only once per period", () => {
    const morning = Date.parse("2026-12-09T13:30:00.000Z");
    expect(
      digestDue({
        kind: "daily",
        nowMs: morning,
        timeZone: "America/New_York",
        hour: 8,
        weekday: 1,
      }),
    ).toBe(true);
    expect(
      digestDue({
        kind: "daily",
        nowMs: Date.parse("2026-12-09T12:30:00.000Z"),
        timeZone: "America/New_York",
        hour: 8,
        weekday: 1,
      }),
    ).toBe(false);
    const wednesday = morning;
    expect(
      digestDue({
        kind: "weekly",
        nowMs: wednesday,
        timeZone: "America/New_York",
        hour: 9,
        weekday: 1,
      }),
    ).toBe(false);
  });

  it("builds a recap from stored messages and XP, and does not send when the switch is off", async () => {
    const text = buildDigest({
      period: "daily",
      sinceLabel: "last day",
      speakers: [{ label: "@alice", count: 4 }],
      lines: ["@alice: hello there"],
      xp: [{ label: "@alice", delta: 10 }],
      grows: [],
    });
    expect(text).toContain("Daily recap");
    expect(text).toContain("@alice 4");
    expect(text).toContain("+10");

    const store = new Store(":memory:");
    stores.push(store);
    store.patchSettings("1001", { digest_daily: true });
    store.db
      .prepare(
        `INSERT INTO chat_history_messages (
           conversation_id, message_id, sender_id, sender_label, ts_ms, text
         ) VALUES ('1001', 'm1', 'user-a', 'alice', ?, 'hello there')`,
      )
      .run(Date.parse("2026-12-09T14:00:00.000Z"));
    store.setUserXp("1001", "user-a", 30, "alice");
    const body = composeGroupDigest(store.db, {
      conversationId: "1001",
      kind: "daily",
      sinceMs: Date.parse("2026-12-09T13:00:00.000Z"),
      sinceLabel: "last day",
      commitMarks: false,
    });
    expect(body).toContain("hello there");
    expect(body).toContain("+30");

    const sent: string[] = [];
    const none = await runDigestSweep({
      db: store.db,
      nowMs: Date.parse("2026-12-09T14:00:00.000Z"),
      timeZone: "America/New_York",
      enabled: false,
      dailyHour: 8,
      weeklyWeekday: 1,
      weeklyHour: 9,
      authorized: () => true,
      send: async (_id, text) => {
        sent.push(text);
      },
    });
    expect(none).toBe(0);
    expect(sent).toHaveLength(0);

    const count = await runDigestSweep({
      db: store.db,
      nowMs: Date.parse("2026-12-09T14:00:00.000Z"),
      timeZone: "America/New_York",
      enabled: true,
      dailyHour: 8,
      weeklyWeekday: 1,
      weeklyHour: 9,
      authorized: () => true,
      send: async (_id, text) => {
        sent.push(text);
      },
    });
    expect(count).toBe(1);
    const again = await runDigestSweep({
      db: store.db,
      nowMs: Date.parse("2026-12-09T15:00:00.000Z"),
      timeZone: "America/New_York",
      enabled: true,
      dailyHour: 8,
      weeklyWeekday: 1,
      weeklyHour: 9,
      authorized: () => true,
      send: async () => {
        throw new Error("second send");
      },
    });
    expect(again).toBe(0);
  });
});
