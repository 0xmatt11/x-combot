import { describe, expect, it } from "vitest";
import {
  discordTextHitsFilter,
  shouldSkipDeletedXRelay,
} from "../src/discord-bridge/moderation.js";

describe("discord bridge moderation flags", () => {
  it("detects a default filter phrase in Discord text", () => {
    expect(
      discordTextHitsFilter("come get free followers now", [
        { type: "keyword", pattern: "free followers", case_insensitive: true, warn: true },
      ]),
    ).toBe(true);
    expect(
      discordTextHitsFilter("hello", [
        { type: "keyword", pattern: "free followers", case_insensitive: true, warn: true },
      ]),
    ).toBe(false);
  });

  it("relays deleted X messages by default and can skip them when flipped", () => {
    const event = { id: "evt-1", sequenceId: "99", aliasIds: ["alias"] };
    const actions = { deletes: ["evt-1"] };
    expect(shouldSkipDeletedXRelay(event, actions, true)).toBe(false);
    expect(shouldSkipDeletedXRelay(event, actions, false)).toBe(true);
    expect(shouldSkipDeletedXRelay(event, { deletes: [] }, false)).toBe(false);
  });
});
