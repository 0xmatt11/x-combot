import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  defaultDiscordBridgeConfigPath,
  loadDiscordBridgeConfig,
  parseBridgeDirection,
  parseDiscordBridgeConfig,
  resolveDiscordBridgeConfigPath,
} from "../src/discord-bridge/config.js";
import { discordBridgeWouldStart } from "../src/discord-bridge/start.js";

/** Built at runtime so the source does not contain a Discord snowflake literal. */
const discordChannelId = ["10000", "00000", "00001"].join("");

describe("discord bridge config", () => {
  it("defaults Direction to Bidirectional and accepts Telecord-style keys", () => {
    const parsed = parseDiscordBridgeConfig({
      Links: [
        {
          XConversationId: "g2029561975647150382",
          DiscordChannelId: discordChannelId,
        },
      ],
    });
    expect(parsed.links).toEqual([
      {
        xConversationId: "g2029561975647150382",
        discordChannelId,
        direction: "Bidirectional",
      },
    ]);
    expect(parsed.ignoreBots).toBe(true);
    expect(parsed.relayOwnXPosts).toBe(false);
    expect(parsed.useWebhooks).toBe(true);
    expect(parsed.moderateDiscordRelays).toBe(false);
    expect(parsed.relayDeletedXMessages).toBe(true);
  });

  it("parses the moderation flip flags", () => {
    const parsed = parseDiscordBridgeConfig({
      Links: [
        {
          XConversationId: "g2029561975647150382",
          DiscordChannelId: discordChannelId,
        },
      ],
      ModerateDiscordRelays: true,
      RelayDeletedXMessages: false,
    });
    expect(parsed.moderateDiscordRelays).toBe(true);
    expect(parsed.relayDeletedXMessages).toBe(false);
  });

  it("reads nested Bridge.Links and string Discord ids", () => {
    const parsed = parseDiscordBridgeConfig({
      Bridge: {
        Links: [
          {
            Direction: "ToDiscord",
            DiscordChannelID: discordChannelId,
            XConversationId: "g2029561975647150382",
          },
        ],
      },
    });
    expect(parsed.links[0]?.direction).toBe("ToDiscord");
    expect(parsed.links[0]?.discordChannelId).toBe(discordChannelId);
  });

  it("rejects a Discord channel id written as a JSON number", () => {
    expect(() =>
      parseDiscordBridgeConfig({
        Links: [
          {
            XConversationId: "g2029561975647150382",
            DiscordChannelId: Number.MAX_SAFE_INTEGER + 2,
          },
        ],
      }),
    ).toThrow(/DiscordChannelId/);
  });

  it("parses Direction case-insensitively and rejects unknown values", () => {
    expect(parseBridgeDirection("tox")).toBe("ToX");
    expect(parseBridgeDirection("ToDiscord")).toBe("ToDiscord");
    expect(parseBridgeDirection(undefined)).toBe("Bidirectional");
    expect(parseBridgeDirection("sideways")).toBeUndefined();
    expect(() =>
      parseDiscordBridgeConfig({
        Links: [
          {
            XConversationId: "g2029561975647150382",
            DiscordChannelId: discordChannelId,
            Direction: "sideways",
          },
        ],
      }),
    ).toThrow(/Direction/);
  });

  it("rejects a placeholder Discord channel and a classic DM id", () => {
    expect(() =>
      parseDiscordBridgeConfig({
        Links: [
          {
            XConversationId: "g2029561975647150382",
            DiscordChannelId: "REPLACE_WITH_DISCORD_CHANNEL_ID",
          },
        ],
      }),
    ).toThrow(/DiscordChannelId/);
    expect(() =>
      parseDiscordBridgeConfig({
        Links: [{ XConversationId: "12345", DiscordChannelId: discordChannelId }],
      }),
    ).toThrow(/XConversationId/);
  });

  it("loads a file and stays off when the token or config is missing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "discord-bridge-"));
    const databasePath = path.join(dir, "bot.sqlite");
    const configPath = defaultDiscordBridgeConfigPath(databasePath);
    expect(resolveDiscordBridgeConfigPath(databasePath, {})).toBe(configPath);
    expect(discordBridgeWouldStart(databasePath, {}).reason).toBe("DISCORD_BOT_TOKEN unset");

    writeFileSync(
      configPath,
      JSON.stringify({
        Links: [
          {
            XConversationId: "g2029561975647150382",
            DiscordChannelId: discordChannelId,
            Direction: "Bidirectional",
          },
        ],
      }),
    );
    expect(discordBridgeWouldStart(databasePath, {}).reason).toBe("DISCORD_BOT_TOKEN unset");
    const ready = discordBridgeWouldStart(databasePath, { DISCORD_BOT_TOKEN: "token" });
    expect(ready.reason).toBeUndefined();
    expect(ready.config?.links).toHaveLength(1);
    expect(loadDiscordBridgeConfig(configPath).links[0]?.xConversationId).toBe("g2029561975647150382");
  });
});
