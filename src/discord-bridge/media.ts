import fs from "node:fs";
import path from "node:path";
import {
  chatMediaAbsolutePath,
  ciphertextCeiling,
  mediaExtension,
} from "../chat/media-backup.js";
import type { ChatMediaRef, DmEvent } from "../types.js";

export interface ResolvedBridgeMedia {
  index: number;
  kind: ChatMediaRef["kind"] | string;
  filename: string;
  bytes?: Uint8Array;
  sizeBytes?: number;
  tooBig?: boolean;
  missing?: boolean;
}

export interface MediaResolveDeps {
  mediaRoot: string;
  maxBytes: number;
  download?: (
    conversationId: string,
    mediaHashKey: string,
    maxBytes: number | undefined,
  ) => Promise<Uint8Array>;
  decrypt?: (
    conversationId: string,
    keyVersion: string | undefined,
    bytes: Uint8Array,
    context?: { encodedEvent?: string; mediaHashKey?: string },
  ) => Uint8Array;
  sleep?: (ms: number) => Promise<void>;
}

function utcDay(iso: string | undefined): string {
  if (!iso) return "unknown-date";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown-date";
  return new Date(ms).toISOString().slice(0, 10);
}

function candidateIds(event: DmEvent): string[] {
  const ids: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !trimmed.startsWith("cipher:") && !ids.includes(trimmed)) ids.push(trimmed);
  };
  push(event.id);
  push(event.sequenceId);
  push(event.rawSequenceId);
  for (const alias of event.aliasIds ?? []) push(alias);
  return ids;
}

function findSavedFile(root: string, event: DmEvent, file: ChatMediaRef): string | undefined {
  const days = [utcDay(event.createdAt), "unknown-date"];
  const ext = mediaExtension(file.kind, file.filename);
  for (const messageId of candidateIds(event)) {
    for (const day of days) {
      const absolute = chatMediaAbsolutePath(root, {
        conversationId: event.conversationId,
        messageId,
        index: file.index,
        day,
        ext,
      });
      if (fs.existsSync(absolute)) return absolute;
    }
    const dir = path.join(root, event.conversationId, utcDay(event.createdAt));
    if (!fs.existsSync(dir)) continue;
    const prefix = `${messageId}-${file.index}.`;
    const match = fs.readdirSync(dir).find((name) => name.startsWith(prefix));
    if (match) return path.join(dir, match);
  }
  return undefined;
}

async function waitForSavedFile(
  root: string,
  event: DmEvent,
  file: ChatMediaRef,
  sleep: (ms: number) => Promise<void>,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const found = findSavedFile(root, event, file);
    if (found) return found;
    await sleep(250);
  }
  return findSavedFile(root, event, file);
}

export async function resolveXMedia(
  event: DmEvent,
  deps: MediaResolveDeps,
): Promise<ResolvedBridgeMedia[]> {
  const files = event.mediaFiles ?? [];
  if (files.length === 0) return [];
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const resolved: ResolvedBridgeMedia[] = [];
  for (const file of files) {
    const filename = file.filename?.trim() || `${file.kind}-${file.index}.${mediaExtension(file.kind, file.filename)}`;
    if (file.filesizeBytes !== undefined && file.filesizeBytes > deps.maxBytes) {
      resolved.push({
        index: file.index,
        kind: file.kind,
        filename,
        tooBig: true,
        sizeBytes: file.filesizeBytes,
      });
      continue;
    }
    let saved = findSavedFile(deps.mediaRoot, event, file);
    if (!saved) saved = await waitForSavedFile(deps.mediaRoot, event, file, sleep);
    if (saved) {
      const bytes = fs.readFileSync(saved);
      if (bytes.byteLength > deps.maxBytes) {
        resolved.push({
          index: file.index,
          kind: file.kind,
          filename,
          tooBig: true,
          sizeBytes: bytes.byteLength,
        });
      } else {
        resolved.push({ index: file.index, kind: file.kind, filename, bytes, sizeBytes: bytes.byteLength });
      }
      continue;
    }
    if (!deps.download || !deps.decrypt || !file.mediaHashKey) {
      resolved.push({ index: file.index, kind: file.kind, filename, missing: true });
      continue;
    }
    try {
      const ciphertext = await deps.download(
        event.conversationId,
        file.mediaHashKey,
        ciphertextCeiling(deps.maxBytes),
      );
      const plaintext = deps.decrypt(event.conversationId, file.keyVersion, ciphertext, {
        encodedEvent: file.encodedEvent ?? event.encodedEvent,
        mediaHashKey: file.mediaHashKey,
      });
      if (plaintext.byteLength > deps.maxBytes) {
        resolved.push({
          index: file.index,
          kind: file.kind,
          filename,
          tooBig: true,
          sizeBytes: plaintext.byteLength,
        });
      } else {
        resolved.push({
          index: file.index,
          kind: file.kind,
          filename,
          bytes: plaintext,
          sizeBytes: plaintext.byteLength,
        });
      }
    } catch {
      resolved.push({ index: file.index, kind: file.kind, filename, missing: true });
    }
  }
  return resolved;
}

export function classifyDiscordAttachment(input: {
  name?: string | null;
  contentType?: string | null;
}): "image" | "video" | "audio" | "file" {
  const mime = input.contentType?.toLowerCase() ?? "";
  const name = input.name?.toLowerCase() ?? "";
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov)$/.test(name)) return "video";
  if (mime.startsWith("audio/") || /\.(mp3|ogg|wav|m4a)$/.test(name)) return "audio";
  return "file";
}
