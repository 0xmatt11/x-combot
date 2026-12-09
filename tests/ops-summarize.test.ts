import { afterEach, describe, expect, it } from "vitest";
import { createChatHistory } from "../src/bot/chat-history.js";
import { capTranscript, catchupWindow } from "../src/ops/summarize.js";
import { Store } from "../src/store.js";

describe("catch-up window", () => {
  const now = 1_000_000_000;

  it("starts after the caller's previous message", () => {
    const window = catchupWindow({ previousOwnAt: now - 5_000, nowMs: now, defaultHours: 12 });
    expect(window.sinceMs).toBe(now - 5_000);
    expect(window.label).toContain("last spoke");
  });

  it("uses the last N hours when the caller has no earlier message", () => {
    const window = catchupWindow({ nowMs: now, defaultHours: 12 });
    expect(window.sinceMs).toBe(now - 12 * 3_600_000);
  });

  it("lets an explicit hour count override the previous message", () => {
    const window = catchupWindow({
      previousOwnAt: now - 5_000,
      nowMs: now,
      defaultHours: 12,
      explicitHours: 2,
    });
    expect(window.sinceMs).toBe(now - 2 * 3_600_000);
  });

  it("keeps the newest lines inside the char cap", () => {
    const lines = ["one", "two", "three-is-longer", "four"];
    const capped = capTranscript(lines, 12, 10);
    expect(capped.truncated).toBe(true);
    expect(capped.text.endsWith("four")).toBe(true);
    expect(capped.text.length).toBeLessThanOrEqual(12);
  });
});

describe("catch-up history window", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  it("keeps the newest messages when the window is longer than the cap", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const history = createChatHistory(store.db);
    const start = Date.parse("2026-12-09T12:00:00.000Z");
    for (let i = 0; i < 100; i += 1) {
      history.observe({
        id: `m${i}`,
        eventType: "MessageCreate",
        conversationId: "g1",
        senderId: "user-a",
        sender: { id: "user-a", username: "alice" },
        participantIds: [],
        participants: [],
        mentions: [],
        text: `line ${i}`,
        createdAt: new Date(start + i * 1000).toISOString(),
      });
    }
    const rows = history.messagesSince("g1", start, 40);
    expect(rows).toHaveLength(40);
    expect(rows[0]?.text).toBe("line 60");
    expect(rows.at(-1)?.text).toBe("line 99");
  });
});
