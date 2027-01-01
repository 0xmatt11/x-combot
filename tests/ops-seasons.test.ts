import { afterEach, describe, expect, it } from "vitest";
import { attachSeasons, Seasons } from "../src/ops/seasons.js";
import { Store } from "../src/store.js";

const stores: Store[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

const NOW = Date.parse("2026-12-09T18:00:00.000Z");

describe("seasons", () => {
  it("archives a month and soft-reset keeps lifetime XP", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const november = Date.parse("2026-11-15T17:00:00.000Z");
    const seasons = new Seasons(store.db, { timezone: "America/New_York", reset: "soft" });
    seasons.roll(november);
    seasons.noteXp("1001", "user-a", "alice", 40, november);
    seasons.noteGrow("1001", "user-a", "alice", 12, november);
    expect(seasons.formatLeaders("1001", november, 10)).toContain("@alice");
    expect(seasons.formatLeaders("1001", november, 10)).toContain("40 xp");
    const rolled = seasons.roll(NOW);
    expect(rolled.rolled).toBe(true);
    expect(rolled.archived).toBe(1);
    expect(seasons.formatLeaders("1001", NOW, 10)).toContain("No scores yet");
    expect(seasons.formatHall("1001", 5, false)).toContain("2026-11");
    expect(seasons.formatHall("1001", 5, false)).toContain("@alice");
  });

  it("hard-reset clears lifetime XP and grow length", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const seasons = attachSeasons(store, { timezone: "America/New_York", reset: "hard" });
    store.setUserXp("1001", "user-a", 25, "alice");
    store.saveGrowSize({
      conversationId: "1001",
      userId: "user-a",
      label: "alice",
      length: 9,
      grownAtMs: NOW,
      firstPlayedMs: NOW,
      streak: 0,
      streakMax: 0,
    });
    expect(store.getUserXp("1001", "user-a").xp).toBe(25);
    const started = Date.now();
    seasons.roll(started);
    const nextMonth = started + 40 * 24 * 60 * 60 * 1000;
    seasons.roll(nextMonth);
    expect(store.getUserXp("1001", "user-a").xp).toBe(0);
    expect(store.getGrowSize("1001", "user-a")?.length).toBe(0);
    expect(seasons.formatAll(nextMonth, 10)).toContain("No scores yet");
    expect(seasons.formatHall(undefined, 5, true)).toMatch(/\d{4}-\d{2}/);
  });

  it("rolls December into January of the next year in America/New_York", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const seasons = new Seasons(store.db, { timezone: "America/New_York", reset: "soft" });
    const december = Date.parse("2027-01-01T04:14:00.000Z"); // 11:14 PM ET Dec 31
    const january = Date.parse("2027-01-01T05:58:00.000Z"); // 12:58 AM ET Jan 1
    seasons.roll(december);
    seasons.noteXp("1001", "user-a", "alice", 40, december);
    expect(seasons.currentKey(december)).toBe("2026-12");
    expect(seasons.currentKey(january)).toBe("2027-01");
    const rolled = seasons.roll(january);
    expect(rolled.rolled).toBe(true);
    expect(rolled.archived).toBe(1);
    expect(seasons.formatHall("1001", 5, false)).toContain("2026-12");
    expect(seasons.formatLeaders("1001", january, 10)).toContain("No scores yet");
  });
});
