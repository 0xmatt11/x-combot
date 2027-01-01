import { describe, expect, it } from "vitest";
import type { DmEvent } from "../src/types.js";
import type { DiscordBridgeLink } from "../src/discord-bridge/config.js";
import {
  sentXKeysFromResult,
  shouldRelayDiscordToX,
  shouldRelayXToDiscord,
  xEventKeys,
  type LoopPreventionState,
} from "../src/discord-bridge/loop.js";

const link: DiscordBridgeLink = {
  xConversationId: "g2029561975647150382",
  discordChannelId: ["10000", "00000", "00001"].join(""),
  direction: "Bidirectional",
};

function xEvent(overrides: Partial<DmEvent> = {}): DmEvent {
  return {
    id: "evt-1",
    eventType: "MessageCreate",
    conversationId: link.xConversationId,
    senderId: "42",
    participantIds: [],
    participants: [],
    mentions: [],
    text: "hello",
    createdAt: "2027-01-01T12:00:10.000Z",
    ...overrides,
  };
}

function state(overrides: Partial<LoopPreventionState> = {}): LoopPreventionState {
  return {
    startedAtMs: Date.parse("2027-01-01T12:00:00.000Z"),
    botUserId: "bot",
    discordBotUserId: "discord-bot",
    ignoreBots: true,
    relayOwnXPosts: false,
    sentXKeys: new Set(),
    forwardedXKeys: new Set(),
    forwardedDiscordIds: new Set(),
    ...overrides,
  };
}

describe("discord bridge loop prevention", () => {
  it("relays a new X message and skips history from before startup", () => {
    expect(shouldRelayXToDiscord(xEvent(), link, state())).toBe(true);
    expect(
      shouldRelayXToDiscord(xEvent({ createdAt: "2027-01-01T11:00:00.000Z" }), link, state()),
    ).toBe(false);
  });

  it("skips x-combot's own non-bridge posts unless RelayOwnXPosts is on", () => {
    const own = xEvent({ senderId: "bot", text: "!help" });
    expect(shouldRelayXToDiscord(own, link, state())).toBe(false);
    expect(shouldRelayXToDiscord(own, link, state({ relayOwnXPosts: true }))).toBe(true);
  });

  it("skips X events the bridge itself sent, including alias and sequence keys", () => {
    const sent = sentXKeysFromResult(link.xConversationId, {
      dmEventId: "client-uuid",
      sequenceId: "99",
    });
    const echoed = xEvent({
      id: "server-id",
      senderId: "bot",
      sequenceId: "99",
      aliasIds: ["client-uuid"],
    });
    expect(xEventKeys(echoed).some((key) => sent.includes(key))).toBe(true);
    expect(
      shouldRelayXToDiscord(echoed, link, state({ sentXKeys: new Set(sent), relayOwnXPosts: true })),
    ).toBe(false);
  });

  it("does not relay the same X event twice", () => {
    const event = xEvent();
    expect(
      shouldRelayXToDiscord(event, link, state({ forwardedXKeys: new Set(xEventKeys(event)) })),
    ).toBe(false);
  });

  it("honors Direction", () => {
    expect(shouldRelayXToDiscord(xEvent(), { ...link, direction: "ToX" }, state())).toBe(false);
    expect(
      shouldRelayDiscordToX(
        {
          id: "m1",
          channelId: link.discordChannelId,
          authorId: "user",
          authorBot: false,
          createdAtMs: Date.parse("2027-01-01T12:00:10.000Z"),
          content: "hi",
          hasAttachments: false,
        },
        { ...link, direction: "ToDiscord" },
        state(),
      ),
    ).toBe(false);
  });

  it("ignores the Discord bot, its webhooks, and other bots by default", () => {
    const base = {
      id: "m1",
      channelId: link.discordChannelId,
      createdAtMs: Date.parse("2027-01-01T12:00:10.000Z"),
      content: "hi",
      hasAttachments: false,
    };
    expect(
      shouldRelayDiscordToX({ ...base, authorId: "discord-bot", authorBot: true }, link, state()),
    ).toBe(false);
    expect(
      shouldRelayDiscordToX(
        { ...base, authorId: "hook", authorBot: true, webhookId: "wh" },
        link,
        state(),
      ),
    ).toBe(false);
    expect(
      shouldRelayDiscordToX({ ...base, authorId: "other-bot", authorBot: true }, link, state()),
    ).toBe(false);
    expect(
      shouldRelayDiscordToX(
        { ...base, authorId: "other-bot", authorBot: true },
        link,
        state({ ignoreBots: false }),
      ),
    ).toBe(true);
  });
});
