import { afterEach, describe, expect, it, vi } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { ChatPoller } from "../src/chat/poller.js";
import { newerOnNewestPage, nextWatermarkId } from "../src/chat/raw.js";
import type { ChatService } from "../src/chat/service.js";
import { watermarkKey } from "../src/chat/ids.js";
import { Store } from "../src/store.js";
import type { DmEvent } from "../src/types.js";

const GROUP = "g2029561975647150382";

function event(id: string): DmEvent {
  return {
    id,
    eventType: "MessageCreate",
    conversationId: GROUP,
    participantIds: [],
    participants: [],
    mentions: [],
    text: id,
  };
}

describe("live tip watermark", () => {
  it("holds on the newest page when an older ciphertext there did not decrypt", () => {
    const page = {
      data: [
        { id: "new", encoded_event: "cipher-new" },
        { id: "gap", encoded_event: "cipher-gap" },
        { id: "held", encoded_event: "cipher-held" },
      ],
    };
    const decrypted = new Set(["new"]);
    expect(nextWatermarkId(newerOnNewestPage(page, "held"), decrypted, "held")).toBeUndefined();
    expect(nextWatermarkId(newerOnNewestPage(page, "new"), decrypted, "new")).toBeUndefined();
  });

  it("does not let an older page's failure pin the newest page", () => {
    const newest = {
      data: [
        { id: "newest", encoded_event: "a" },
        { id: "also-new", encoded_event: "b" },
      ],
    };
    const newer = newerOnNewestPage(newest, "left-the-page");
    expect(newer.map((raw) => raw.id)).toEqual(["newest", "also-new"]);
    expect(nextWatermarkId(newer, new Set(["newest", "also-new"]), "left-the-page")).toBe("newest");
    const olderPageFailure = [...newer, { id: "stuck", encoded_event: "old-cipher" }];
    expect(nextWatermarkId(olderPageFailure, new Set(["newest", "also-new"]), "left-the-page")).toBeUndefined();
  });
});

describe("live poll before history backfill", () => {
  const stores: Store[] = [];
  const pollers: ChatPoller[] = [];

  afterEach(() => {
    for (const poller of pollers) poller.stop();
    pollers.length = 0;
    for (const store of stores) store.close();
    stores.length = 0;
  });

  it("stores later events when an older one throws, then backs off before backfill", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    store.setWatermark(watermarkKey(GROUP), "old");
    const applied: string[] = [];
    let backfill = 0;
    const engine = {
      async processEvent(event: DmEvent) {
        if (event.id === "bad") throw new Error("boom");
        applied.push(event.id);
        return { replies: [], deletes: [], notifies: [], muted: false, warned: false, llm: false };
      },
      async backfillChatHistory() {
        backfill += 1;
        return false;
      },
      noteChatForHistory() {},
    } as unknown as ModerationEngine;
    const pullNew = vi.fn().mockResolvedValue({
      events: [event("bad"), event("new")],
      newestId: "new",
      watermarkId: "new",
    });
    const poller = new ChatPoller(
      { pullNew } as unknown as ChatService,
      store,
      engine,
      12_000,
      [GROUP],
      50,
      12_000,
      { historyBackfill: true },
    );
    pollers.push(poller);
    await poller.tick();
    expect(pullNew).toHaveBeenCalledWith(GROUP, "old", 50);
    expect(applied).toEqual(["new"]);
    expect(store.getWatermark(watermarkKey(GROUP))).toBe("new");
    expect(backfill).toBe(1);
  });
});
