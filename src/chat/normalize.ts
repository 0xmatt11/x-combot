import { createHash } from "node:crypto";
import { chatLinkSignals } from "../bot/linkroast.js";
import { chatMediaKindFromName } from "./media-backup.js";
import type { ChatMediaKind, ChatMediaRef, DmEvent, Mention, ReplyTarget } from "../types.js";
import type { DecryptedEvent } from "./cipher.js";
import type { RawChatEvent } from "./http.js";

/**
 * Stable id for one ciphertext. Activity delivery ids and the Chat events-list
 * id are different strings for the same blob; the blob is not.
 */
export function cipherReplayKey(encoded: string | undefined): string | undefined {
  if (!encoded) return undefined;
  return `cipher:${createHash("sha256").update(encoded).digest("hex")}`;
}

const MENTION_RE = /@([A-Za-z0-9_]{1,15})/g;

/**
 * Map one raw Chat event plus its decrypted payload into the DM event shape
 * the moderation engine already understands. Key changes, reaction
 * removals, and typing indicators are not commands and return undefined.
 * Edits and deletes are returned so local history can keep the new text
 * and a delete stamp. Reaction adds become `ReactionAdd` so passive XP
 * can see them. Text messages keep a reply preview when chat-xdk decrypted one.
 */
export function chatEventToDm(
  conversationId: string,
  raw: RawChatEvent,
  decrypted: DecryptedEvent | undefined,
): DmEvent | undefined {
  if (!decrypted?.type) return undefined;
  const id = raw.id || nonempty(decrypted.id) || nonempty(decrypted.sequenceId);
  if (!id) return undefined;
  const createdAt =
    raw.created_at ??
    (typeof decrypted.createdAtMsec === "number"
      ? new Date(decrypted.createdAtMsec).toISOString()
      : undefined);
  // The events-list envelope sequence is the id delete-for-all accepts.
  // When that field is absent, a numeric event id is the same snowflake.
  // The decrypted payload sequence can be a different string for the same message.
  const envelopeSequenceId = nonempty(raw.sequence_id);
  const idSnowflake = raw.id && /^\d+$/.test(raw.id) ? raw.id : undefined;
  const sequenceId = envelopeSequenceId ?? idSnowflake ?? nonempty(decrypted.sequenceId);
  const listedSequence = envelopeSequenceId ?? idSnowflake;
  const rawFields = listedSequence ? { rawSequenceId: listedSequence } : {};
  const senderId = raw.sender_id || nonempty(decrypted.senderId);

  const aliases = replayAliases(raw, decrypted, id, nonempty(decrypted.sequenceId), sequenceId);

  if (decrypted.type === "message") {
    const reaction = readReaction(decrypted);
    if (reaction) {
      if (reaction.removed) return undefined;
      return {
        id,
        eventType: "ReactionAdd",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: [],
        participants: [],
        text: reaction.emoji,
        mentions: [],
        sequenceId,
        ...rawFields,
        reactionTargetSequenceId: reaction.targetId,
        ...aliases,
      };
    }
    const edit = readHistoryEdit(decrypted);
    if (edit) {
      return {
        id,
        eventType: "MessageEdit",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: [],
        participants: [],
        text: edit.text,
        mentions: mentionsIn(edit.text),
        sequenceId,
        ...rawFields,
        ...(edit.targetSequenceId ? { targetSequenceId: edit.targetSequenceId } : {}),
        ...(edit.targetEventId ? { targetEventId: edit.targetEventId } : {}),
        ...aliases,
      };
    }
    const deleted = readHistoryDelete(decrypted);
    if (deleted) {
      return {
        id,
        eventType: "MessageDelete",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: [],
        participants: [],
        mentions: [],
        sequenceId,
        ...rawFields,
        ...(deleted.targetSequenceId ? { targetSequenceId: deleted.targetSequenceId } : {}),
        ...(deleted.targetEventId ? { targetEventId: deleted.targetEventId } : {}),
        ...(deleted.targetSequenceIds.length > 0 ? { targetSequenceIds: deleted.targetSequenceIds } : {}),
        ...(deleted.targetEventIds.length > 0 ? { targetEventIds: deleted.targetEventIds } : {}),
        ...aliases,
      };
    }
    const kind = canonicalToken(messageKind(decrypted));
    const text = typeof decrypted.content?.text === "string" ? decrypted.content.text : undefined;
    const linkSignals = chatLinkSignals(decrypted);
    const collected = collectInboundMedia(decrypted);
    const mediaFiles = stampEncodedEvent(collected.files, raw.encoded_event);
    const media = mediaMarkerFrom(collected.kinds);
    // Media is usually contentType "text" plus an attachment. Some payloads
    // use "media" / "unknown". A photo with no caption is still a message.
    const textLike = !kind || kind === "text" || kind === "unknown" || kind === "media" || kind === "attachment";
    if (!textLike && !media) return undefined;
    if (text === undefined && !linkSignals && !media) return undefined;
    const body = text ?? "";
    const replyToSenderId = trustedReplySenderId(decrypted);
    const replyTo = readReply(decrypted);
    return {
      id,
      eventType: "MessageCreate",
      conversationId: raw.conversation_id || conversationId,
      createdAt,
      senderId,
      participantIds: [],
      participants: [],
      text: body,
      mentions: mentionsIn(body),
      sequenceId,
      ...rawFields,
      ...(media ? { media } : {}),
      ...(mediaFiles.length > 0 ? { mediaFiles } : {}),
      ...(linkSignals ? { linkSignals } : {}),
      ...(raw.encoded_event ? { encodedEvent: raw.encoded_event } : {}),
      ...(replyToSenderId ? { replyToSenderId } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...aliases,
    };
  }

  if (decrypted.type === "groupChange") {
    const changeType = canonicalChangeType(readChangeType(decrypted));
    const memberIds = readMemberIds(decrypted);
    if (changeType === "membersadded" || changeType === "created") {
      return {
        id,
        eventType: "ParticipantsJoin",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: memberIds,
        participants: memberIds.map((userId) => ({ id: userId })),
        mentions: [],
        sequenceId,
        ...rawFields,
        membershipKind: changeType === "created" ? "join" : "add",
        ...aliases,
      };
    }
    // chat-xdk GroupChange `membersRemoved` (Thrift GroupMemberRemoveChange).
    // Voluntary leave and an admin remove/kick share this one variant.
    // 0.5 nests `change.change_type` / `change.member_ids`. 0.8.1 uses
    // `change.changeType` / `change.memberIds`. Both are read.
    if (changeType === "membersremoved") {
      return {
        id,
        eventType: "ParticipantsLeave",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: memberIds,
        participants: memberIds.map((userId) => ({ id: userId })),
        mentions: [],
        sequenceId,
        ...rawFields,
        membershipKind: "leave",
        ...aliases,
      };
    }
  }

  const topKind = canonicalToken(decrypted.type);
  if (topKind === "messageedit" || topKind === "edit") {
    const edit = readHistoryEdit(decrypted);
    if (edit) {
      return {
        id,
        eventType: "MessageEdit",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: [],
        participants: [],
        text: edit.text,
        mentions: mentionsIn(edit.text),
        sequenceId,
        ...rawFields,
        ...(edit.targetSequenceId ? { targetSequenceId: edit.targetSequenceId } : {}),
        ...(edit.targetEventId ? { targetEventId: edit.targetEventId } : {}),
        ...aliases,
      };
    }
  }
  if (topKind === "messagedelete" || topKind === "messagedeleted" || topKind === "delete") {
    const topDelete = readHistoryDelete(decrypted);
    if (topDelete) {
      return {
        id,
        eventType: "MessageDelete",
        conversationId: raw.conversation_id || conversationId,
        createdAt,
        senderId,
        participantIds: [],
        participants: [],
        mentions: [],
        sequenceId,
        ...rawFields,
        ...(topDelete.targetSequenceId ? { targetSequenceId: topDelete.targetSequenceId } : {}),
        ...(topDelete.targetEventId ? { targetEventId: topDelete.targetEventId } : {}),
        ...(topDelete.targetSequenceIds.length > 0
          ? { targetSequenceIds: topDelete.targetSequenceIds }
          : {}),
        ...(topDelete.targetEventIds.length > 0 ? { targetEventIds: topDelete.targetEventIds } : {}),
        ...aliases,
      };
    }
  }

  return undefined;
}

/**
 * Sender of the message this Chat event replies to.
 *
 * chat-xdk 0.8.1 puts the claim on `content.replyingToPreview.senderId`.
 * 0.5.0 used `replying_to_preview`. That claim is usable only when
 * `replyPreviewValidation` is `"valid"` — the SDK checked it against the
 * embedded signed original. `"invalid"` and a missing verdict are untrusted:
 * a forged preview must not choose who gets warned or kicked.
 *
 * Numeric sender ids are ignored. Snowflake user ids are not safe JavaScript
 * numbers, so only the string form is accepted.
 */
export function trustedReplySenderId(event: DecryptedEvent): string | undefined {
  const validation = readString(event, "replyPreviewValidation", "reply_preview_validation");
  if (validation?.toLowerCase() !== "valid") return undefined;
  const content = event.content;
  if (!content) return undefined;
  const preview = readRecord(content, "replyingToPreview", "replying_to_preview");
  if (!preview) return undefined;
  return readString(preview, "senderId", "sender_id");
}

function readReaction(
  event: DecryptedEvent,
): { removed: boolean; targetId?: string; emoji?: string } | undefined {
  const content = event.content;
  if (!content) return undefined;
  const kind = `${content.contentType ?? content.content_type ?? ""}`;
  if (kind !== "reaction" && kind !== "reactionRemoved" && kind !== "reaction_removed") {
    return undefined;
  }
  const targetId = readString(
    content,
    "targetMessageSequenceId",
    "target_message_sequence_id",
    "targetMessageId",
    "target_message_id",
  );
  const emoji = typeof content.emoji === "string" ? content.emoji : undefined;
  return { removed: kind !== "reaction", targetId, emoji };
}

/**
 * Reply target for `+` / `-`. The sender string is trusted only when
 * `verified` is true (same rule as `trustedReplySenderId`). Sequence and
 * message ids are kept either way so a message this process already saw
 * can still be resolved.
 */
function readReply(event: DecryptedEvent): ReplyTarget | undefined {
  const content = event.content;
  if (!content) return undefined;
  const preview = readRecord(content, "replyingToPreview", "replying_to_preview");
  if (!preview) return undefined;
  const senderId = readString(preview, "senderId", "sender_id");
  const sequenceId = readString(
    preview,
    "replyingToMessageSequenceId",
    "replying_to_message_sequence_id",
    "sequenceId",
    "sequence_id",
  );
  const eventId = readString(
    preview,
    "replyingToMessageId",
    "replying_to_message_id",
    "messageId",
    "message_id",
  );
  if (!senderId && !sequenceId && !eventId) return undefined;
  const validation = readString(event, "replyPreviewValidation", "reply_preview_validation");
  return {
    senderId,
    sequenceId,
    eventId,
    verified: validation?.toLowerCase() === "valid",
  };
}

function readString(value: object, ...keys: string[]): string | undefined {
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const field = record[key];
    if (typeof field !== "string") continue;
    const trimmed = field.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function readRecord(value: object, ...keys: string[]): object | undefined {
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const field = record[key];
    if (field && typeof field === "object") return field;
  }
  return undefined;
}

function messageKind(event: DecryptedEvent): string {
  const content = event.content;
  if (!content) return "";
  return `${content.contentType ?? content.content_type ?? ""}`;
}

/**
 * `membersRemoved` and `members_removed` are the same change. Admin add/remove
 * stays a different token so it is not announced as a leave.
 */
function canonicalChangeType(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase().replace(/_/g, "");
  return normalized || undefined;
}

function changeRecords(event: DecryptedEvent): object[] {
  const records: object[] = [event];
  const nested = readRecord(event, "change", "groupChange", "group_change");
  if (nested && nested !== event) records.push(nested);
  return records;
}

function readChangeType(event: DecryptedEvent): string | undefined {
  for (const record of changeRecords(event)) {
    const value = readString(record, "changeType", "change_type");
    if (value) return value;
  }
  return undefined;
}

function readMemberIds(event: DecryptedEvent): string[] {
  for (const record of changeRecords(event)) {
    const ids = readIdList(record, "memberIds", "member_ids");
    if (ids.length > 0) return ids;
  }
  return [];
}

function readIdList(value: object, ...keys: string[]): string[] {
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const field = record[key];
    if (!Array.isArray(field)) continue;
    const ids = field.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (ids.length > 0) return ids;
  }
  return [];
}

function mentionsIn(text: string): Mention[] {
  const mentions: Mention[] = [];
  for (const match of text.matchAll(MENTION_RE)) {
    const username = match[1];
    if (!username) continue;
    mentions.push({ username });
  }
  return mentions;
}

function replayAliases(
  raw: RawChatEvent,
  decrypted: DecryptedEvent,
  id: string,
  payloadSequenceId?: string,
  deleteSequenceId?: string,
): { aliasIds: string[] } | undefined {
  const aliasIds: string[] = [];
  const decryptedId = nonempty(decrypted.id);
  if (decryptedId && decryptedId !== id) aliasIds.push(decryptedId);
  // Delete uses the envelope sequence. Edits and remote deletes can still name
  // the decrypted sequence, so that id stays an alias when the two differ.
  // When there is no envelope id, the decrypted sequence is already `sequenceId`.
  const envelopeSequenceId = nonempty(raw.sequence_id) ?? nonempty(deleteSequenceId);
  const payloadSequence = nonempty(payloadSequenceId);
  if (
    envelopeSequenceId &&
    payloadSequence &&
    payloadSequence !== envelopeSequenceId &&
    payloadSequence !== id &&
    !aliasIds.includes(payloadSequence)
  ) {
    aliasIds.push(payloadSequence);
  }
  const cipher = cipherReplayKey(raw.encoded_event);
  if (cipher) aliasIds.push(cipher);
  if (aliasIds.length === 0) return undefined;
  return { aliasIds };
}

function nonempty(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return value;
}

function canonicalToken(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/_/g, "");
}

const EDIT_KINDS = new Set(["messageedit", "edit", "editedmessage"]);
const DELETE_KINDS = new Set(["messagedelete", "messagedeleted", "delete", "deletedmessage"]);

/**
 * chat-xdk 0.8.1 keeps an edit inside the decrypted message as `contentType`
 * `edit` (`updatedText` plus `targetMessageSequenceId`). Older builds use
 * `message_edit` / `messageEdit` and `updated_text`.
 */
function readHistoryEdit(
  event: DecryptedEvent,
): { text: string; targetSequenceId?: string; targetEventId?: string } | undefined {
  const content = event.content;
  const kind = canonicalToken(messageKind(event));
  const top = canonicalToken(event.type);
  if (!EDIT_KINDS.has(kind) && !EDIT_KINDS.has(top)) return undefined;
  const sources = [content, event].filter((value): value is object => Boolean(value));
  let text: string | undefined;
  for (const source of sources) {
    text =
      readString(source, "updatedText", "updated_text", "text", "messageText", "message_text") ??
      text;
  }
  if (text === undefined) return undefined;
  const targetSequenceId = firstString(sources, [
    "messageSequenceId",
    "message_sequence_id",
    "targetSequenceId",
    "target_sequence_id",
    "targetMessageSequenceId",
  ]);
  const targetEventId = firstString(sources, [
    "targetMessageId",
    "target_message_id",
    "targetEventId",
    "messageId",
    "message_id",
  ]);
  return { text, targetSequenceId, targetEventId };
}

/**
 * A user or moderator delete is `MessageEventDetail.messageDeleteEvent`, a
 * sibling of the encrypted create, not a content variant. chat-xdk 0.8.1
 * surfaces that as `type: "messageDeleted"` with `sequenceIds`. Older builds
 * use `messageDelete`. The target ids live on the payload; the event's own
 * sequence id is not the target.
 */
function readHistoryDelete(event: DecryptedEvent):
  | {
      targetSequenceId?: string;
      targetEventId?: string;
      targetSequenceIds: string[];
      targetEventIds: string[];
    }
  | undefined {
  const content = event.content;
  const kind = canonicalToken(messageKind(event));
  const top = canonicalToken(event.type);
  if (!DELETE_KINDS.has(kind) && !DELETE_KINDS.has(top)) return undefined;
  const sources = [content, event].filter((value): value is object => Boolean(value));
  const targetSequenceIds = firstIdList(sources, [
    "sequenceIds",
    "sequence_ids",
    "messageSequenceIds",
    "message_sequence_ids",
    "deletedSequenceIds",
    "deleted_sequence_ids",
  ]);
  const targetEventIds = firstIdList(sources, [
    "messageIds",
    "message_ids",
    "eventIds",
    "event_ids",
    "deletedMessageIds",
    "deleted_message_ids",
  ]);
  const targetSequenceId = firstString(sources, [
    "messageSequenceId",
    "message_sequence_id",
    "targetSequenceId",
    "target_sequence_id",
  ]);
  const targetEventId = firstString(sources, [
    "targetMessageId",
    "target_message_id",
    "messageId",
    "message_id",
  ]);
  if (targetSequenceId && !targetSequenceIds.includes(targetSequenceId)) {
    targetSequenceIds.unshift(targetSequenceId);
  }
  if (targetEventId && !targetEventIds.includes(targetEventId)) targetEventIds.unshift(targetEventId);
  if (targetSequenceIds.length === 0 && targetEventIds.length === 0) return undefined;
  return { targetSequenceId, targetEventId, targetSequenceIds, targetEventIds };
}

function firstString(sources: object[], keys: string[]): string | undefined {
  for (const source of sources) {
    const value = readString(source, ...keys);
    if (value) return value;
  }
  return undefined;
}

function firstIdList(sources: object[], keys: string[]): string[] {
  for (const source of sources) {
    const ids = readIdList(source, ...keys);
    if (ids.length > 0) return ids;
  }
  return [];
}

/** One kind stays that kind. A mix is the short marker `media`. */
function mediaMarkerFrom(kinds: Iterable<ChatMediaKind>): string | undefined {
  const found = new Set(kinds);
  if (found.size === 0) return undefined;
  if (found.size === 1) return [...found][0];
  return "media";
}

/**
 * Inline media on a decrypted message.
 * The marker includes attachments that have no download hash, such as a
 * legacy media URL. Only attachments with a hash are returned for backup.
 * The same hash on both the event and `content` is one file.
 */
export function readInboundMedia(event: DecryptedEvent): ChatMediaRef[] {
  return collectInboundMedia(event).files;
}

function stampEncodedEvent(files: ChatMediaRef[], encodedEvent: string | undefined): ChatMediaRef[] {
  const encoded = encodedEvent?.trim();
  if (!encoded || files.length === 0) return files;
  return files.map((file) => ({ ...file, encodedEvent: encoded }));
}

function collectInboundMedia(event: DecryptedEvent): { kinds: ChatMediaKind[]; files: ChatMediaRef[] } {
  const found: Array<Omit<ChatMediaRef, "index" | "keyVersion">> = [];
  const kinds = new Set<ChatMediaKind>();
  const seen = new Set<string>();
  const take = (value: unknown, depth: number): void => {
    if (depth > 4 || value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) take(item, depth + 1);
      return;
    }
    if (typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const parsed = describeAttachment(record);
    if (parsed) {
      kinds.add(parsed.kind);
      if (parsed.mediaHashKey && !seen.has(parsed.mediaHashKey)) {
        seen.add(parsed.mediaHashKey);
        found.push({
          kind: parsed.kind,
          mediaHashKey: parsed.mediaHashKey,
          ...(parsed.filename ? { filename: parsed.filename } : {}),
          ...(parsed.filesizeBytes !== undefined ? { filesizeBytes: parsed.filesizeBytes } : {}),
        });
      }
    }
    for (const key of ["media", "attachment", "attachments"]) {
      if (key in record) take(record[key], depth + 1);
    }
  };
  take(event.attachments, 0);
  take(event.content?.attachments, 0);
  const hashes = event.mediaHashes ?? event.media_hashes;
  if (Array.isArray(hashes)) {
    for (const item of hashes) {
      if (!item || typeof item !== "object") continue;
      const hash = readString(item, "mediaHashKey", "media_hash_key");
      if (!hash || seen.has(hash)) continue;
      seen.add(hash);
      const filename = readString(item, "filename", "file_name");
      const kind = chatMediaKindFromName(filename) ?? "image";
      kinds.add(kind);
      found.push({
        mediaHashKey: hash,
        kind,
        ...(filename ? { filename } : {}),
      });
    }
  }
  const keyVersion = readString(
    event,
    "conversationKeyVersion",
    "conversation_key_version",
    "keyVersion",
    "key_version",
  );
  return {
    kinds: [...kinds],
    files: found.map((file, offset) => ({
      ...file,
      index: offset + 1,
      ...(keyVersion ? { keyVersion } : {}),
    })),
  };
}

function describeAttachment(record: Record<string, unknown>): {
  kind: ChatMediaKind;
  mediaHashKey?: string;
  filename?: string;
  filesizeBytes?: number;
} | undefined {
  const kind = attachmentMediaKind(record);
  if (!kind) return undefined;
  const mediaHashKey = readString(record, "mediaHashKey", "media_hash_key");
  const filename = readString(record, "filename", "file_name");
  const filesizeBytes = readByteSize(record);
  return {
    kind,
    ...(mediaHashKey ? { mediaHashKey } : {}),
    ...(filename ? { filename } : {}),
    ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
  };
}

/** `media_type` omitted on an inline attachment is a photo unless the filename says otherwise. SVG is stored as an image. */
function attachmentMediaKind(record: Record<string, unknown>): ChatMediaKind | undefined {
  const kind = canonicalToken(readString(record, "attachmentType", "attachment_type"));
  if (kind === "url" || kind === "post" || kind === "unifiedcard" || kind === "money" || kind === "jetfuel") {
    return undefined;
  }
  const filename = readString(record, "filename", "file_name");
  const fromName = chatMediaKindFromName(filename);
  const mediaType = record.mediaType ?? record.media_type ?? record.type;
  const named = canonicalToken(typeof mediaType === "string" ? mediaType : undefined);
  const numeric =
    typeof mediaType === "number"
      ? mediaType
      : typeof mediaType === "string" && /^\d+$/.test(mediaType.trim())
        ? Number(mediaType)
        : Number.NaN;
  if (named === "gif" || named === "gifv" || named === "animatedgif" || numeric === 2) return "gif";
  if (
    named === "video" ||
    named === "mp4" ||
    named === "webm" ||
    named === "mov" ||
    numeric === 3
  ) {
    return "video";
  }
  if (named === "audio" || named === "voice" || named === "voicenote" || numeric === 4) return "audio";
  if (named === "file" || named === "document" || numeric === 5) return "file";
  if (named === "svg" || named === "image" || named === "photo" || numeric === 1 || numeric === 6) {
    return "image";
  }
  const hasMedia =
    kind === "media" ||
    typeof record.mediaHashKey === "string" ||
    typeof record.media_hash_key === "string";
  if (hasMedia) return fromName ?? "image";
  return undefined;
}

function readByteSize(record: Record<string, unknown>): number | undefined {
  for (const key of ["filesizeBytes", "filesize_bytes", "file_size"]) {
    const value = record[key];
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < 0) continue;
    return Math.floor(parsed);
  }
  return undefined;
}
