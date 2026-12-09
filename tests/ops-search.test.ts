import { afterEach, describe, expect, it } from "vitest";
import { createChatHistory } from "../src/bot/chat-history.js";
import { searchGroup, whoSaid } from "../src/ops/search.js";
import { listQuotes, saveQuote } from "../src/ops/quotes.js";
import { Store } from "../src/store.js";
import type { DmEvent } from "../src/types.js";

const stores: Store[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "text" | "conversationId">): DmEvent {
  return {
    eventType: "MessageCreate",
    senderId: "user-a",
    sender: { id: "user-a", username: "alice" },
    participantIds: [],
    participants: [],
    mentions: [],
    createdAt: "2026-12-09T15:00:00.000Z",
    ...partial,
  };
}

describe("chat search and quotes", () => {
  it("searches only the current group", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const history = createChatHistory(store.db);
    history.observe(message({ id: "m1", conversationId: "1001", text: "purple hedgehog" }));
    history.observe(
      message({
        id: "m2",
        conversationId: "1002",
        text: "purple hedgehog",
        senderId: "user-b",
        sender: { id: "user-b", username: "bob" },
      }),
    );
    const found = searchGroup(history, "1001", ["purple"], 5, "America/New_York");
    expect(found).toContain("@alice");
    expect(found).not.toContain("@bob");
    const said = whoSaid(history, "1001", "purple hedgehog", 5, "America/New_York");
    expect(said).toContain("@alice");
    expect(whoSaid(history, "1002", "no such phrase", 5, "America/New_York")).toContain("Nobody");
  });

  it("saves a replied-to message and lists it", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const history = createChatHistory(store.db);
    history.observe(
      message({
        id: "m1",
        conversationId: "1001",
        sequenceId: "seq-1",
        text: "remember this line",
      }),
    );
    const saved = saveQuote(store.db, history, {
      conversationId: "1001",
      keys: ["seq-1"],
      savedBy: "user-b",
      nowMs: 1,
      enabled: true,
    });
    expect(saved).toContain("remember this line");
    expect(
      saveQuote(store.db, history, {
        conversationId: "1001",
        keys: ["seq-1"],
        savedBy: "user-b",
        nowMs: 2,
        enabled: true,
      }),
    ).toContain("Already");
    expect(listQuotes(store.db, "1001", 8, true)).toContain("#1");
    expect(saveQuote(store.db, history, {
      conversationId: "1001",
      keys: [],
      savedBy: "user-b",
      nowMs: 3,
      enabled: true,
    })).toContain("Reply to a message");
    expect(listQuotes(store.db, "1001", 8, false)).toContain("off");
  });
});
