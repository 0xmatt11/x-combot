import { describe, expect, it } from "vitest";
import {
  DISCORD_ALLOWED_MENTIONS,
  discordDisplayName,
  discordOutboundChunks,
  escapeDiscordMarkdown,
  formatDiscordToX,
  formatXToDiscord,
  formatXToDiscordWebhookBody,
  neutralizeDiscordMentions,
  splitDiscordMessages,
  tooBigMarker,
  webhookUsername,
} from "../src/discord-bridge/format.js";

describe("discord bridge formatting", () => {
  it("formats X messages as handle plus text", () => {
    expect(formatXToDiscord("miladybot669", "hello")).toBe("**@miladybot669 (X):** hello");
    expect(formatXToDiscord("@alice", "")).toBe("**@alice (X):**");
  });

  it("escapes Discord markdown and neutralizes pings", () => {
    expect(escapeDiscordMarkdown("_*bold*_")).toBe("\\_\\*bold\\*\\_");
    expect(neutralizeDiscordMentions("@everyone hi @here <@123> <@&9>")).toBe(
      "@\u200beveryone hi @\u200bhere <@\u200b123> <@&\u200b9>",
    );
    expect(formatXToDiscord("bob_ross", "see *this* @everyone")).toBe(
      "**@bob\\_ross (X):** see \\*this\\* @\u200beveryone",
    );
    expect(escapeDiscordMarkdown("[label](https://example.invalid)")).toBe(
      "\\[label\\]\\(https://example.invalid\\)",
    );
    expect(formatXToDiscord("alice", "[label](https://example.invalid)")).toBe(
      "**@alice (X):** \\[label\\]\\(https://example.invalid\\)",
    );
    expect(formatXToDiscordWebhookBody("[label](https://example.invalid)")).toBe(
      "\\[label\\]\\(https://example.invalid\\)",
    );
    expect(DISCORD_ALLOWED_MENTIONS).toEqual({ parse: [] });
  });

  it("formats Discord messages for X and picks a display name", () => {
    expect(formatDiscordToX("Matt", "hello from discord")).toBe("[Discord] Matt: hello from discord");
    expect(discordDisplayName({ nick: "Nick", globalName: "Global", username: "user" })).toBe("Nick");
    expect(discordDisplayName({ username: "user" })).toBe("user");
    expect(webhookUsername("alice")).toBe("alice (X)");
  });

  it("splits long Discord posts and marks oversized files", () => {
    const chunks = splitDiscordMessages("a".repeat(2001), 2000);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.length).toBe(2000);
    expect(tooBigMarker("clip.mp4", 20_000_000, 10_485_760)).toContain("clip.mp4");
    expect(splitDiscordMessages(" ")).toEqual([]);
    expect(discordOutboundChunks("", true)).toEqual([""]);
  });
});
