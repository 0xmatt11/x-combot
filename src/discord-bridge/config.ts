import fs from "node:fs";
import path from "node:path";
import { isChatGroupId } from "../chat/ids.js";

export type BridgeDirection = "ToDiscord" | "ToX" | "Bidirectional";

export interface DiscordBridgeLink {
  xConversationId: string;
  discordChannelId: string;
  direction: BridgeDirection;
}

export interface DiscordBridgeConfig {
  links: DiscordBridgeLink[];
  /** Ignore other Discord bots. Default true. The bridge bot and its webhooks are always ignored. */
  ignoreBots: boolean;
  /** Relay x-combot posts that the bridge itself did not send. Default false. */
  relayOwnXPosts: boolean;
  /** Prefer a channel webhook with the X sender's name. Default true. */
  useWebhooks: boolean;
  /**
   * When false (the default), Discord → X is a plain relay and does not run
   * the destination group's filters, flood checks, or mutes.
   * When true, Discord text that matches a group filter is dropped, and
   * Discord relay volume is counted against that group's flood window.
   * X user mutes still do not apply: Discord authors are not X members.
   */
  moderateDiscordRelays: boolean;
  /**
   * When true (the default), X → Discord copies a message even if the bot
   * deleted it for a filter, flood, or mute hit. When false, a successful
   * moderation delete skips the Discord copy.
   */
  relayDeletedXMessages: boolean;
  /** Discord upload cap in bytes. Default 10 MiB. Larger files become a text marker. */
  discordMaxUploadBytes: number;
}

export const DEFAULT_DISCORD_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const DISCORD_SNOWFLAKE = /^\d{5,32}$/;
const PLACEHOLDER_CHANNEL = /replace|placeholder|channel.?id|your_/i;

export function defaultDiscordBridgeConfigPath(databasePath: string): string {
  return path.join(path.dirname(databasePath), "discord-bridge.json");
}

export function resolveDiscordBridgeConfigPath(
  databasePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.DISCORD_BRIDGE_CONFIG?.trim();
  return override ? path.resolve(override) : defaultDiscordBridgeConfigPath(databasePath);
}

export function parseBridgeDirection(value: unknown): BridgeDirection | undefined {
  if (value === undefined || value === null || value === "") return "Bidirectional";
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "todiscord") return "ToDiscord";
  if (normalized === "tox") return "ToX";
  if (normalized === "bidirectional") return "Bidirectional";
  return undefined;
}

export function directionAllowsToDiscord(direction: BridgeDirection): boolean {
  return direction === "ToDiscord" || direction === "Bidirectional";
}

export function directionAllowsToX(direction: BridgeDirection): boolean {
  return direction === "ToX" || direction === "Bidirectional";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  }
  return undefined;
}

function boolField(record: Record<string, unknown>, fallback: boolean, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
      if (normalized === "false" || normalized === "0" || normalized === "no") return false;
    }
  }
  return fallback;
}

function positiveIntField(
  record: Record<string, unknown>,
  fallback: number,
  ...keys: string[]
): number {
  for (const key of keys) {
    const value = record[key];
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return fallback;
}

function linksArray(root: Record<string, unknown>): unknown[] | undefined {
  const direct = root.Links ?? root.links;
  if (Array.isArray(direct)) return direct;
  const bridge = asRecord(root.Bridge) ?? asRecord(root.bridge) ?? asRecord(root.Bridges) ?? asRecord(root.bridges);
  if (!bridge) return undefined;
  const nested = bridge.Links ?? bridge.links;
  return Array.isArray(nested) ? nested : undefined;
}

export function parseDiscordBridgeConfig(raw: unknown): DiscordBridgeConfig {
  const root = asRecord(raw);
  if (!root) throw new Error("Discord bridge config must be a JSON object.");
  const list = linksArray(root);
  if (!list) throw new Error("Discord bridge config needs a Links array.");

  const links: DiscordBridgeLink[] = [];
  const seenX = new Set<string>();
  const seenDiscord = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const record = asRecord(entry);
    if (!record) throw new Error(`Links[${index}] must be an object.`);
    const xConversationId = stringField(
      record,
      "XConversationId",
      "xConversationId",
      "XConversationID",
      "xConversationID",
    );
    const discordChannelId = stringField(
      record,
      "DiscordChannelId",
      "discordChannelId",
      "DiscordChannelID",
      "discordChannelID",
    );
    if (!xConversationId || !isChatGroupId(xConversationId)) {
      throw new Error(
        `Links[${index}].XConversationId must be an encrypted X Chat group id (g plus digits).`,
      );
    }
    if (!discordChannelId || PLACEHOLDER_CHANNEL.test(discordChannelId) || !DISCORD_SNOWFLAKE.test(discordChannelId)) {
      throw new Error(`Links[${index}].DiscordChannelId must be a Discord channel snowflake.`);
    }
    const direction = parseBridgeDirection(record.Direction ?? record.direction);
    if (!direction) {
      throw new Error(`Links[${index}].Direction must be ToDiscord, ToX, or Bidirectional.`);
    }
    if (seenX.has(xConversationId)) {
      throw new Error(`Links[${index}] repeats X conversation ${xConversationId}.`);
    }
    if (seenDiscord.has(discordChannelId)) {
      throw new Error(`Links[${index}] repeats Discord channel ${discordChannelId}.`);
    }
    seenX.add(xConversationId);
    seenDiscord.add(discordChannelId);
    links.push({ xConversationId, discordChannelId, direction });
  }

  return {
    links,
    ignoreBots: boolField(root, true, "IgnoreBots", "ignoreBots"),
    relayOwnXPosts: boolField(root, false, "RelayOwnXPosts", "relayOwnXPosts"),
    useWebhooks: boolField(root, true, "UseWebhooks", "useWebhooks"),
    moderateDiscordRelays: boolField(root, false, "ModerateDiscordRelays", "moderateDiscordRelays"),
    relayDeletedXMessages: boolField(root, true, "RelayDeletedXMessages", "relayDeletedXMessages"),
    discordMaxUploadBytes: positiveIntField(
      root,
      DEFAULT_DISCORD_MAX_UPLOAD_BYTES,
      "DiscordMaxUploadBytes",
      "discordMaxUploadBytes",
    ),
  };
}

export function loadDiscordBridgeConfig(filePath: string): DiscordBridgeConfig {
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`Discord bridge config is not valid JSON: ${filePath}`);
  }
  return parseDiscordBridgeConfig(parsed);
}

export function linkForXConversation(
  config: DiscordBridgeConfig,
  conversationId: string,
): DiscordBridgeLink | undefined {
  return config.links.find((link) => link.xConversationId === conversationId);
}

export function linkForDiscordChannel(
  config: DiscordBridgeConfig,
  channelId: string,
): DiscordBridgeLink | undefined {
  return config.links.find((link) => link.discordChannelId === channelId);
}
