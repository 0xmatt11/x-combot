import {
  AttachmentBuilder,
  ChannelType,
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  type Message,
  type TextChannel,
  type Webhook,
} from "discord.js";
import { log } from "../log.js";
import type { EngineActions } from "../bot/engine.js";
import type { DmEvent, OutboundAudio, OutboundImage, OutboundVideo, SendMessageResult } from "../types.js";
import { shouldSkipDeletedXRelay, type DiscordRelayModeration } from "./moderation.js";
import { relayDiscordPayloadToX } from "./to-x.js";
import type { XClient } from "../x/client.js";
import {
  directionAllowsToDiscord,
  directionAllowsToX,
  linkForDiscordChannel,
  linkForXConversation,
  type DiscordBridgeConfig,
} from "./config.js";
import {
  discordDisplayName,
  formatDiscordToX,
  formatXToDiscord,
  formatXToDiscordWebhookBody,
  missingMediaMarker,
  discordOutboundChunks,
  splitXMessages,
  tooBigMarker,
  webhookUsername,
  xHandleLabel,
} from "./format.js";
import {
  sentXKeysFromResult,
  shouldRelayDiscordToX,
  shouldRelayXToDiscord,
  xEventKeys,
  type LoopPreventionState,
} from "./loop.js";
import { classifyDiscordAttachment, resolveXMedia, type MediaResolveDeps } from "./media.js";
import { RetryQueue } from "./queue.js";

const NO_MENTIONS = { parse: [] as const };

export interface DiscordBridgeRuntimeOptions {
  token: string;
  config: DiscordBridgeConfig;
  botUserId: string;
  x: Pick<XClient, "sendMessage" | "sendImage" | "sendVideo" | "sendAudio" | "getUserById">;
  lookupSenderLabel?: (userId: string) => string | undefined;
  isAuthorized?: (conversationId: string) => boolean;
  moderation: DiscordRelayModeration;
  media: MediaResolveDeps;
  startedAtMs?: number;
  fetchImpl?: typeof fetch;
}

export interface DiscordBridgeHandle {
  noteXEvent(event: DmEvent, actions?: EngineActions): void;
  stop(): Promise<void>;
}

export async function startDiscordBridgeRuntime(
  options: DiscordBridgeRuntimeOptions,
): Promise<DiscordBridgeHandle> {
  const startedAtMs = options.startedAtMs ?? Date.now();
  const sentXKeys = new Set<string>();
  const forwardedXKeys = new Set<string>();
  const forwardedDiscordIds = new Set<string>();
  const queue = new RetryQueue();
  const sendProgress = new Map<string, { texts: number; files: number }>();
  const webhooks = new Map<string, Webhook | null>();
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: NO_MENTIONS,
  });

  const state = (): LoopPreventionState => ({
    startedAtMs,
    botUserId: options.botUserId,
    discordBotUserId: client.user?.id,
    ignoreBots: options.config.ignoreBots,
    relayOwnXPosts: options.config.relayOwnXPosts,
    sentXKeys,
    forwardedXKeys,
    forwardedDiscordIds,
  });

  client.on("error", (error) => {
    log.warn("Discord bridge client error", error);
  });
  client.on("shardError", (error) => {
    log.warn("Discord bridge gateway error", error);
  });

  client.on("messageCreate", (message) => {
    try {
      void handleDiscordMessage(message);
    } catch (error) {
      log.warn("Discord bridge failed to read a Discord message", error);
    }
  });

  async function handleDiscordMessage(message: Message): Promise<void> {
    const link = linkForDiscordChannel(options.config, message.channelId);
    const inbound = {
      id: message.id,
      channelId: message.channelId,
      authorId: message.author.id,
      authorBot: message.author.bot,
      webhookId: message.webhookId,
      createdAtMs: message.createdTimestamp,
      content: message.content,
      hasAttachments: message.attachments.size > 0,
    };
    if (!shouldRelayDiscordToX(inbound, link, state()) || !link) return;
    if (options.isAuthorized && !options.isAuthorized(link.xConversationId)) return;
    forwardedDiscordIds.add(message.id);
    queue.enqueue(`discord:${message.id}`, async () => {
      await relayDiscordToX(message, link.xConversationId);
    });
  }

  async function relayDiscordToX(message: Message, conversationId: string): Promise<void> {
    const display = discordDisplayName({
      nick: message.member?.nickname,
      globalName: message.author.globalName,
      username: message.author.username,
    });
    const progressKey = `discord:${message.id}`;
    const progress = sendProgress.get(progressKey) ?? { texts: 0, files: 0 };
    if (options.config.moderateDiscordRelays) {
      sendProgress.set(progressKey, progress);
      const next = await relayDiscordPayloadToX(
        {
          id: message.id,
          conversationId,
          displayName: display,
          username: message.author.username,
          nick: message.member?.nickname,
          globalName: message.author.globalName,
          content: message.content,
          attachments: [...message.attachments.values()].map((attachment) => ({
            url: attachment.url,
            name: attachment.name,
            contentType: attachment.contentType,
            size: attachment.size,
          })),
        },
        {
          x: options.x,
          moderation: options.moderation,
          fetchImpl: options.fetchImpl,
          rememberSent,
        },
        progress,
      );
      sendProgress.set(progressKey, next);
      sendProgress.delete(progressKey);
      return;
    }
    const text = formatDiscordToX(display, message.content);
    const chunks = splitXMessages(text);
    for (const chunk of chunks.slice(progress.texts)) {
      const sent = await options.x.sendMessage(conversationId, chunk);
      rememberSent(conversationId, sent);
      progress.texts += 1;
      sendProgress.set(progressKey, progress);
    }
    const attachments = [...message.attachments.values()];
    for (const attachment of attachments.slice(progress.files)) {
      await relayDiscordAttachment(conversationId, display, attachment.url, {
        name: attachment.name,
        contentType: attachment.contentType,
        size: attachment.size,
      });
      progress.files += 1;
      sendProgress.set(progressKey, progress);
    }
    sendProgress.delete(progressKey);
  }

  async function relayDiscordAttachment(
    conversationId: string,
    display: string,
    url: string,
    meta: { name: string | null; contentType: string | null; size: number },
  ): Promise<void> {
    const kind = classifyDiscordAttachment(meta);
    const caption = { text: formatDiscordToX(display, meta.name ?? kind) };
    try {
      const fetchImpl = options.fetchImpl ?? fetch;
      const response = await fetchImpl(url);
      if (!response.ok) throw new Error(`Discord attachment HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (kind === "image") {
        const image: OutboundImage = { url, bytes, mimeType: meta.contentType ?? undefined, caption };
        rememberSent(conversationId, await options.x.sendImage(conversationId, image));
        return;
      }
      if (kind === "video") {
        const video: OutboundVideo = { url, bytes, mimeType: meta.contentType ?? undefined, caption };
        rememberSent(conversationId, await options.x.sendVideo(conversationId, video));
        return;
      }
      if (kind === "audio") {
        const audio: OutboundAudio = { bytes, mimeType: meta.contentType ?? undefined, caption };
        rememberSent(conversationId, await options.x.sendAudio(conversationId, audio));
        return;
      }
      const sent = await options.x.sendMessage(
        conversationId,
        `${formatDiscordToX(display, "")} [file: ${meta.name ?? "attachment"}]`,
      );
      rememberSent(conversationId, sent);
    } catch (error) {
      log.warn(`Discord bridge could not upload a ${kind} attachment to X`, error);
      const sent = await options.x.sendMessage(
        conversationId,
        `${formatDiscordToX(display, "")} [${kind} could not be forwarded]`,
      );
      rememberSent(conversationId, sent);
    }
  }

  function rememberSent(conversationId: string, result: SendMessageResult): void {
    for (const key of sentXKeysFromResult(conversationId, result)) sentXKeys.add(key);
  }

  async function relayXToDiscord(event: DmEvent): Promise<void> {
    const link = linkForXConversation(options.config, event.conversationId);
    if (!link || !directionAllowsToDiscord(link.direction)) return;
    if (options.isAuthorized && !options.isAuthorized(event.conversationId)) return;
    const handle = await resolveHandle(event);
    const media = await resolveXMedia(event, options.media);
    const markers: string[] = [];
    const files: AttachmentBuilder[] = [];
    for (const item of media) {
      if (item.tooBig) {
        markers.push(tooBigMarker(item.filename, item.sizeBytes ?? item.bytes?.byteLength ?? 0, options.media.maxBytes));
        continue;
      }
      if (item.missing || !item.bytes) {
        markers.push(missingMediaMarker(item.kind));
        continue;
      }
      files.push(new AttachmentBuilder(Buffer.from(item.bytes), { name: item.filename }));
    }
    const body = [event.text?.trim() ?? "", ...markers].filter(Boolean).join("\n");
    const channel = await fetchTextChannel(link.discordChannelId);
    if (!channel) {
      throw new Error(`Discord channel ${link.discordChannelId} is not a text channel the bot can see.`);
    }
    const webhook = options.config.useWebhooks ? await webhookFor(channel) : null;
    if (webhook) {
      const content = [formatXToDiscordWebhookBody(body) || undefined, files.length === 0 && !body ? "(attachment)" : undefined]
        .filter(Boolean)
        .join("\n");
      const chunks = discordOutboundChunks(content, files.length > 0);
      const progressKey = `x:${event.id}`;
      const progress = sendProgress.get(progressKey) ?? { texts: 0, files: 0 };
      for (const [index, chunk] of chunks.entries()) {
        if (index < progress.texts) continue;
        await webhook.send({
          ...(chunk ? { content: chunk } : {}),
          username: webhookUsername(handle),
          allowedMentions: NO_MENTIONS,
          ...(index === 0 && files.length > 0 ? { files } : {}),
        });
        progress.texts = index + 1;
        sendProgress.set(progressKey, progress);
      }
      sendProgress.delete(progressKey);
      return;
    }
    const formatted = formatXToDiscord(handle, body);
    const chunks = discordOutboundChunks(formatted, files.length > 0);
    const progressKey = `x:${event.id}`;
    const progress = sendProgress.get(progressKey) ?? { texts: 0, files: 0 };
    for (const [index, chunk] of chunks.entries()) {
      if (index < progress.texts) continue;
      await channel.send({
        ...(chunk ? { content: chunk } : {}),
        allowedMentions: NO_MENTIONS,
        ...(index === 0 && files.length > 0 ? { files } : {}),
      });
      progress.texts = index + 1;
      sendProgress.set(progressKey, progress);
    }
    sendProgress.delete(progressKey);
  }

  async function resolveHandle(event: DmEvent): Promise<string> {
    const direct = event.sender?.username?.trim();
    if (direct && !/^\d+$/.test(direct)) return xHandleLabel(direct);
    if (event.senderId) {
      const stored = options.lookupSenderLabel?.(event.senderId);
      if (stored) return xHandleLabel(stored);
      try {
        const user = await options.x.getUserById(event.senderId);
        if (user?.username) return xHandleLabel(user.username);
      } catch (error) {
        log.warn(`Discord bridge could not look up X user ${event.senderId}`, error);
      }
    }
    return "someone";
  }

  async function fetchTextChannel(
    channelId: string,
  ): Promise<(TextChannel | import("discord.js").NewsChannel) | undefined> {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !channel.isSendable()) return undefined;
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      return undefined;
    }
    return channel;
  }

  async function webhookFor(
    channel: TextChannel | import("discord.js").NewsChannel,
  ): Promise<Webhook | null> {
    const cached = webhooks.get(channel.id);
    if (cached !== undefined) return cached;
    try {
      const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
      const perms = channel.permissionsFor(me);
      if (!perms?.has(PermissionFlagsBits.ManageWebhooks)) {
        webhooks.set(channel.id, null);
        return null;
      }
      const existing = await channel.fetchWebhooks();
      const mine = existing.find((hook) => hook.owner?.id === client.user?.id && hook.token);
      const hook =
        mine ??
        (await channel.createWebhook({
          name: "x-combot",
          reason: "X Chat bridge",
        }));
      webhooks.set(channel.id, hook);
      return hook;
    } catch (error) {
      log.warn(`Discord bridge could not use a webhook in ${channel.id}; posting as the bot.`, error);
      webhooks.set(channel.id, null);
      return null;
    }
  }

  try {
    await client.login(options.token);
    log.info(
      `Discord bridge is on (${options.config.links.length} link${options.config.links.length === 1 ? "" : "s"}). History before startup is not replayed.`,
    );
  } catch (error) {
    queue.stop();
    client.destroy();
    throw error;
  }

  return {
    noteXEvent(event: DmEvent, actions?: EngineActions) {
      try {
        const link = linkForXConversation(options.config, event.conversationId);
        if (!shouldRelayXToDiscord(event, link, state())) return;
        if (options.isAuthorized && !options.isAuthorized(event.conversationId)) return;
        if (shouldSkipDeletedXRelay(event, actions, options.config.relayDeletedXMessages)) return;
        for (const key of xEventKeys(event)) forwardedXKeys.add(key);
        queue.enqueue(`x:${event.id}`, async () => {
          await relayXToDiscord(event);
        });
      } catch (error) {
        log.warn("Discord bridge failed to queue an X message", error);
      }
    },
    async stop() {
      queue.stop();
      client.destroy();
    },
  };
}
