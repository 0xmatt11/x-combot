import fs from "node:fs";
import { resolveConversationConfig } from "../config.js";
import type { EngineActions, ModerationEngine } from "../bot/engine.js";
import { floodDetectionEnabled } from "../bot/flood.js";
import { defaultChatMediaRoot } from "../chat/media-backup.js";
import type { ChatService } from "../chat/service.js";
import { log } from "../log.js";
import type { DefaultsConfig, DmEvent } from "../types.js";
import type { Store } from "../store.js";
import { discordTextHitsFilter } from "./moderation.js";
import type { LiveXClient } from "../x/live-client.js";
import type { XClient } from "../x/client.js";
import {
  loadDiscordBridgeConfig,
  resolveDiscordBridgeConfigPath,
  type DiscordBridgeConfig,
} from "./config.js";
import type { DiscordBridgeHandle } from "./runtime.js";

export interface StartDiscordBridgeOptions {
  engine: ModerationEngine;
  store: Store;
  defaults: DefaultsConfig;
  x: XClient;
  live: LiveXClient;
  chat: ChatService | undefined;
  botUserId: string;
  databasePath: string;
  env?: NodeJS.ProcessEnv;
}

export interface StartedDiscordBridge {
  stop(): Promise<void>;
}

function tokenFrom(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  return token ? token : undefined;
}

export function discordBridgeWouldStart(
  databasePath: string,
  env: NodeJS.ProcessEnv = process.env,
): { token?: string; configPath: string; config?: DiscordBridgeConfig; reason?: string } {
  const token = tokenFrom(env);
  const configPath = resolveDiscordBridgeConfigPath(databasePath, env);
  if (!token) return { configPath, reason: "DISCORD_BOT_TOKEN unset" };
  if (!fs.existsSync(configPath)) return { token, configPath, reason: `no config at ${configPath}` };
  try {
    const config = loadDiscordBridgeConfig(configPath);
    if (config.links.length === 0) return { token, configPath, config, reason: "Links is empty" };
    return { token, configPath, config };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { token, configPath, reason: detail };
  }
}

function attachChatObserver(
  engine: ModerationEngine,
  onEvent: (event: DmEvent, actions: EngineActions) => void,
): void {
  const original = engine.processEvent.bind(engine);
  engine.processEvent = async (event, nowMs, options) => {
    const actions = await original(event, nowMs, options);
    if (options?.queueRun) return actions;
    try {
      onEvent(event, actions);
    } catch (error) {
      log.warn("Discord bridge observer failed", error);
    }
    return actions;
  };
}

/**
 * Start the Discord bridge inside this process. Missing token or config leaves
 * x-combot unchanged: no Discord connection and no extra X reads.
 */
export async function startDiscordBridge(
  options: StartDiscordBridgeOptions,
): Promise<StartedDiscordBridge | undefined> {
  const env = options.env ?? process.env;
  const decision = discordBridgeWouldStart(options.databasePath, env);
  if (!decision.token || !decision.config) {
    if (decision.reason === "DISCORD_BOT_TOKEN unset" && !fs.existsSync(decision.configPath)) {
      return undefined;
    }
    log.info(`Discord bridge is off (${decision.reason ?? "not configured"}).`);
    return undefined;
  }
  if (!options.chat) {
    log.warn("Discord bridge is off because encrypted X Chat is not active.");
    return undefined;
  }

  let handle: DiscordBridgeHandle;
  try {
    const { startDiscordBridgeRuntime } = await import("./runtime.js");
    handle = await startDiscordBridgeRuntime({
      token: decision.token,
      config: decision.config,
      botUserId: options.botUserId,
      x: options.x,
      isAuthorized: (conversationId) => options.store.isChatAuthorized(conversationId),
      lookupSenderLabel: (userId) => options.engine.lookupSenderLabel(userId),
      discordRelayBlocked: (conversationId, authorId, text, nowMs) => {
        if (!decision.config?.moderateDiscordRelays) return false;
        const settings = resolveConversationConfig(
          options.defaults,
          options.store.getSettings(conversationId),
        );
        if (discordTextHitsFilter(text, settings.filters)) return true;
        if (!floodDetectionEnabled(settings.floodMaxMessages, settings.floodWindowMs)) return false;
        const count = options.store.recordFloodEvent(
          conversationId,
          `discord:${authorId}`,
          `discord:${authorId}:${nowMs}`,
          nowMs,
          settings.floodWindowMs,
        );
        return count > settings.floodMaxMessages;
      },
      media: {
        mediaRoot: defaultChatMediaRoot(options.databasePath),
        maxBytes: decision.config.discordMaxUploadBytes,
        download: (conversationId, mediaHashKey, maxBytes) =>
          options.live.downloadChatMedia(conversationId, mediaHashKey, { maxBytes }),
        decrypt: (conversationId, keyVersion, bytes, context) =>
          options.chat!.decryptChatMedia(conversationId, keyVersion, bytes, context),
      },
    });
  } catch (error) {
    log.error("Discord bridge could not start. x-combot will keep running without it.", error);
    return undefined;
  }

  attachChatObserver(options.engine, (event, actions) => handle.noteXEvent(event, actions));
  log.info(`Discord bridge config ${decision.configPath}`);
  return {
    async stop() {
      await handle.stop();
    },
  };
}
