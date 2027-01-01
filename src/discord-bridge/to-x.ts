import { log } from "../log.js";
import type { OutboundAudio, OutboundImage, OutboundVideo, SendMessageResult } from "../types.js";
import type { XClient } from "../x/client.js";
import { formatDiscordToX, splitXMessages } from "./format.js";
import { classifyDiscordAttachment } from "./media.js";
import {
  discordAuthorNames,
  evaluateDiscordRelaySend,
  type DiscordRelayModeration,
} from "./moderation.js";

export interface DiscordRelayAttachment {
  url: string;
  name: string | null;
  contentType: string | null;
  size: number;
}

export interface DiscordRelayPayload {
  id: string;
  conversationId: string;
  displayName: string;
  username?: string;
  nick?: string | null;
  globalName?: string | null;
  content: string;
  attachments: readonly DiscordRelayAttachment[];
}

export interface DiscordRelayProgress {
  texts: number;
  files: number;
}

export interface DiscordRelaySendDeps {
  x: Pick<XClient, "sendMessage" | "sendImage" | "sendVideo" | "sendAudio">;
  moderation: DiscordRelayModeration;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  rememberSent?: (conversationId: string, result: SendMessageResult) => void;
}

/**
 * Copy one Discord message into the linked X chat, applying that chat's
 * filter, flood, and mute rules before each send. Dropped content is not
 * replaced with a bot warning.
 */
export async function relayDiscordPayloadToX(
  payload: DiscordRelayPayload,
  deps: DiscordRelaySendDeps,
  progress: DiscordRelayProgress = { texts: 0, files: 0 },
): Promise<DiscordRelayProgress> {
  const nowMs = deps.nowMs ?? Date.now();
  const authorNames = discordAuthorNames({
    displayName: payload.displayName,
    username: payload.username,
    nick: payload.nick,
    globalName: payload.globalName,
  });
  const formatted = formatDiscordToX(payload.displayName, payload.content);
  const chunks = splitXMessages(formatted);
  const attachmentTexts = payload.attachments.flatMap((attachment) => {
    const kind = classifyDiscordAttachment(attachment);
    return [attachment.name ?? undefined, formatDiscordToX(payload.displayName, attachment.name ?? kind)];
  });

  const messageGate = evaluateDiscordRelaySend({
    conversationId: payload.conversationId,
    texts: [payload.content, formatted, ...attachmentTexts],
    authorNames,
    floodEventId: `discord:${payload.id}:gate`,
    nowMs,
    moderation: deps.moderation,
    countFlood: false,
  });
  if (messageGate.drop) {
    log.info(
      `Discord bridge dropped a relay to ${payload.conversationId} (${messageGate.reason ?? "blocked"}).`,
    );
    return { texts: chunks.length, files: payload.attachments.length };
  }

  for (const [index, chunk] of chunks.entries()) {
    if (index < progress.texts) continue;
    const decision = evaluateDiscordRelaySend({
      conversationId: payload.conversationId,
      texts: [payload.content, chunk],
      authorNames,
      floodEventId: `discord:${payload.id}:text:${index}`,
      nowMs,
      moderation: deps.moderation,
      countFlood: true,
    });
    if (decision.drop) {
      log.info(
        `Discord bridge dropped a relay to ${payload.conversationId} (${decision.reason ?? "blocked"}).`,
      );
      progress.texts = chunks.length;
      progress.files = payload.attachments.length;
      return progress;
    }
    const sent = await deps.x.sendMessage(payload.conversationId, chunk);
    deps.rememberSent?.(payload.conversationId, sent);
    progress.texts += 1;
  }

  for (const [index, attachment] of payload.attachments.entries()) {
    if (index < progress.files) continue;
    await relayDiscordAttachment(payload, attachment, index, authorNames, deps, nowMs);
    progress.files += 1;
  }
  return progress;
}

async function relayDiscordAttachment(
  payload: DiscordRelayPayload,
  attachment: DiscordRelayAttachment,
  index: number,
  authorNames: readonly string[],
  deps: DiscordRelaySendDeps,
  nowMs: number,
): Promise<void> {
  const kind = classifyDiscordAttachment(attachment);
  const captionText = formatDiscordToX(payload.displayName, attachment.name ?? kind);
  const caption = { text: captionText };
  const decision = evaluateDiscordRelaySend({
    conversationId: payload.conversationId,
    texts: [attachment.name ?? undefined, captionText, payload.content],
    authorNames,
    floodEventId: `discord:${payload.id}:file:${index}`,
    nowMs,
    moderation: deps.moderation,
    countFlood: true,
  });
  if (decision.drop) {
    log.info(
      `Discord bridge dropped a ${kind} relay to ${payload.conversationId} (${decision.reason ?? "blocked"}).`,
    );
    return;
  }

  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const response = await fetchImpl(attachment.url);
    if (!response.ok) throw new Error(`Discord attachment HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (kind === "image") {
      const image: OutboundImage = {
        url: attachment.url,
        bytes,
        mimeType: attachment.contentType ?? undefined,
        caption,
      };
      deps.rememberSent?.(payload.conversationId, await deps.x.sendImage(payload.conversationId, image));
      return;
    }
    if (kind === "video") {
      const video: OutboundVideo = {
        url: attachment.url,
        bytes,
        mimeType: attachment.contentType ?? undefined,
        caption,
      };
      deps.rememberSent?.(payload.conversationId, await deps.x.sendVideo(payload.conversationId, video));
      return;
    }
    if (kind === "audio") {
      const audio: OutboundAudio = { bytes, mimeType: attachment.contentType ?? undefined, caption };
      deps.rememberSent?.(payload.conversationId, await deps.x.sendAudio(payload.conversationId, audio));
      return;
    }
    const sent = await deps.x.sendMessage(
      payload.conversationId,
      `${formatDiscordToX(payload.displayName, "")} [file: ${attachment.name ?? "attachment"}]`,
    );
    deps.rememberSent?.(payload.conversationId, sent);
  } catch (error) {
    log.warn(`Discord bridge could not upload a ${kind} attachment to X`, error);
    const fallback = `${formatDiscordToX(payload.displayName, "")} [${kind} could not be forwarded]`;
    const fallbackDecision = evaluateDiscordRelaySend({
      conversationId: payload.conversationId,
      texts: [fallback],
      authorNames,
      floodEventId: `discord:${payload.id}:file:${index}:fallback`,
      nowMs,
      moderation: deps.moderation,
      countFlood: true,
    });
    if (fallbackDecision.drop) return;
    const sent = await deps.x.sendMessage(payload.conversationId, fallback);
    deps.rememberSent?.(payload.conversationId, sent);
  }
}
