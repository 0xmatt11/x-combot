/**
 * Automatic reply when a group message contains "momo" as its own word.
 *
 * The match is a case-insensitive word boundary (`Momo`, `MOMO`, `@momo`,
 * `momo!`). `momoney` does not match. It does not call a model. An explicit
 * command (`!` or `/` at the start) stays on the command path. The bot's own
 * messages never match.
 *
 * The picture comes from a local folder. The default is the bundled
 * `assets/momo` directory. `MOMO_IMAGES_DIR` overrides it. The folder is
 * listed again each time a picture is chosen, so a new file is used without
 * a restart. A missing or empty folder posts the text only.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../log.js";
import type { MediaCaption } from "../types.js";
import { isCommandMessage } from "./parser.js";

/** Exact sentence posted with the picture, or alone when no picture is available. */
export const MOMO_REPLY_TEXT = "Did somebody mention momo?";

/** Default wait before the same chat can auto-reply again. `0` disables it. */
export const DEFAULT_MOMO_AUTO_COOLDOWN_SEC = 60;

const MOMO_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

/**
 * No `g` flag: `RegExp.test` would otherwise advance `lastIndex` and skip
 * every other message.
 */
const MOMO_MENTION_RE = /\bmomo\b/i;

export type MomoAutoSkipReason = "self" | "command" | "disabled" | "no-match" | "cooldown";

export interface MomoAutoDecision {
  trigger: boolean;
  reason?: MomoAutoSkipReason;
}

export interface MomoAutoInput {
  text: string | undefined | null;
  senderId?: string | null;
  botUserId?: string | null;
  /** `false` skips the automatic reply. */
  enabled: boolean;
  /**
   * Seconds since this chat's last automatic reply. `0` or less waits nothing.
   */
  cooldownSec: number;
  /** Epoch ms of the last automatic reply in this chat. Absent means there was none. */
  lastTriggerMs?: number;
  nowMs: number;
}

export interface MomoImageFile {
  path: string;
  filename: string;
  bytes: Uint8Array;
  mimeType: string;
  /**
   * Placeholder passed to the same upload path as `!milady`.
   * Not a public image host. Do not post it as a link.
   */
  url: string;
}

export interface MomoImageListing {
  files: string[];
  /** The directory could not be read, including when it does not exist. */
  missing: boolean;
  error?: string;
}

/** True when the text contains `momo` as its own word, in any case. */
export function messageMentionsMomo(text: string | undefined | null): boolean {
  return typeof text === "string" && MOMO_MENTION_RE.test(text);
}

/**
 * Whether this inbound message should post the momo reply.
 * Pure: no clock, disk, or model. The engine supplies the last reply time.
 * An explicit command is skipped even when the arguments contain `momo`.
 */
export function decideMomoAuto(input: MomoAutoInput): MomoAutoDecision {
  if (isBotSelf(input.senderId, input.botUserId)) return { trigger: false, reason: "self" };
  if (isCommandMessage(input.text)) return { trigger: false, reason: "command" };
  if (!input.enabled) return { trigger: false, reason: "disabled" };
  if (!messageMentionsMomo(input.text)) return { trigger: false, reason: "no-match" };
  if (momoAutoCoolingDown(input)) return { trigger: false, reason: "cooldown" };
  return { trigger: true };
}

/** Bundled stills, next to this package's `assets/momo` directory. */
export function defaultMomoImagesDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../assets/momo");
}

/**
 * Image files in `dir`, sorted by name. Does not throw.
 * Called at send time so a file dropped in the folder is picked up.
 */
export function listMomoImageFiles(dir: string): MomoImageListing {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const detail = error instanceof Error ? error.message : String(error);
    if (code === "ENOENT") return { files: [], missing: true };
    return { files: [], missing: true, error: detail };
  }
  const files: string[] = [];
  for (const name of names) {
    if (!MOMO_IMAGE_EXTENSIONS.has(extname(name).toLowerCase())) continue;
    const path = join(dir, name);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    files.push(path);
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, missing: false };
}

/**
 * One path from `files`. When more than one file is available, `previous`
 * is left out so the same chat does not get that file twice in a row.
 */
export function pickMomoFile(
  files: readonly string[],
  previous: string | undefined,
  random: () => number,
): string | undefined {
  if (files.length === 0) return undefined;
  const pool =
    files.length > 1 && previous !== undefined && files.includes(previous)
      ? files.filter((file) => file !== previous)
      : files;
  const choices = pool.length > 0 ? pool : files;
  return choices[pickIndex(choices.length, random)];
}

/** Read one still. Undefined when the file is missing, empty, or unreadable. Does not throw. */
export function readMomoImage(file: string): MomoImageFile | undefined {
  const filename = basename(file);
  try {
    const bytes = new Uint8Array(readFileSync(file));
    if (bytes.byteLength === 0) {
      log.warn(`momo image is empty file=${filename}`);
      return undefined;
    }
    return {
      path: file,
      filename,
      bytes,
      mimeType: mimeForMomoImage(file),
      url: momoImageAttachmentUrl(filename),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log.warn(`momo image read failed file=${filename} (${detail})`);
    return undefined;
  }
}

/**
 * Local folder of momo stills. Remembers the last file sent in each chat
 * so the next choice can skip it. The directory is listed on every choice.
 */
export class MomoImageLibrary {
  private readonly lastSent = new Map<string, string>();

  constructor(
    readonly directory: string,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * One file to send, or undefined when the folder is missing, empty, or
   * has no readable image. Logs a warning in that case. Does not throw.
   */
  choose(conversationId: string): string | undefined {
    const listed = listMomoImageFiles(this.directory);
    if (listed.missing || listed.files.length === 0) {
      const why = listed.missing ? "missing" : "empty";
      const extra = listed.error ? ` (${listed.error})` : "";
      log.warn(`momo image folder is ${why} (${this.directory})${extra}; posting text only`);
      return undefined;
    }
    const file = pickMomoFile(listed.files, this.lastSent.get(conversationId), this.random);
    if (!file) {
      log.warn(`momo image folder is empty (${this.directory}); posting text only`);
      return undefined;
    }
    return file;
  }

  noteSent(conversationId: string, file: string): void {
    this.lastSent.set(conversationId, file);
  }
}

export interface MomoReplyAddress {
  /** `@handle` or display name. Same label other replies use. */
  label?: string;
  /** Set when `label` is exactly `@username`. */
  username?: string;
  /** Set for encrypted Chat, which can thread under the triggering message. */
  replyTo?: MediaCaption["replyTo"];
}

/**
 * Caption for the momo reply.
 * Encrypted Chat keeps the sentence exact and threads under the triggering message.
 * Classic group DMs have no reply field, so the text tags `@handle` and then the sentence.
 */
export function momoReplyCaption(address?: MomoReplyAddress): MediaCaption {
  const replyTo = address?.replyTo;
  const threaded = Boolean(replyTo && (replyTo.sequenceId || replyTo.rawEvent));
  if (threaded && replyTo) {
    return { text: MOMO_REPLY_TEXT, replyTo };
  }
  const label = address?.label?.trim();
  if (!label) return { text: MOMO_REPLY_TEXT };
  const text = `${label} ${MOMO_REPLY_TEXT}`;
  const username = address?.username;
  if (!username) return { text };
  const handle = `@${username}`;
  if (!text.startsWith(`${handle} `)) return { text };
  return {
    text,
    mention: {
      username,
      start: 0,
      end: new TextEncoder().encode(handle).byteLength,
    },
  };
}

/** Placeholder URL for the native upload path. Not fetched and not posted as a link. */
export function momoImageAttachmentUrl(filename: string): string {
  return `https://local.invalid/momo/${encodeURIComponent(filename)}`;
}

function isBotSelf(senderId: string | undefined | null, botUserId: string | undefined | null): boolean {
  return Boolean(senderId && botUserId && senderId === botUserId);
}

function momoAutoCoolingDown(input: MomoAutoInput): boolean {
  if (!Number.isFinite(input.cooldownSec) || input.cooldownSec <= 0) return false;
  if (input.lastTriggerMs === undefined) return false;
  return input.nowMs - input.lastTriggerMs < input.cooldownSec * 1000;
}

function pickIndex(length: number, random: () => number): number {
  const raw = random();
  const value = Number.isFinite(raw) ? raw : 0;
  return Math.min(length - 1, Math.max(0, Math.floor(value * length)));
}

function mimeForMomoImage(file: string): string {
  switch (extname(file).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/jpeg";
  }
}
