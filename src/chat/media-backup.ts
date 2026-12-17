import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChatHistory } from "../bot/chat-history.js";
import { log } from "../log.js";
import type { ChatMediaKind, ChatMediaRef } from "../types.js";

/** How many non-rate-limit failures one attachment gets before this process stops. */
export const CHAT_MEDIA_BACKUP_ATTEMPTS = 5;

/** First retry wait. Later waits double, up to one minute. */
export const CHAT_MEDIA_BACKUP_BASE_DELAY_MS = 1_000;

/**
 * Plaintext the bot already holds, from a send it just made.
 * Saving these skips a download of the bot's own attachment.
 */
export interface LocalChatMediaFile {
  bytes: Uint8Array;
  kind: ChatMediaKind;
  filename?: string;
  mediaHashKey?: string;
}

export interface LocalChatMedia {
  conversationId: string;
  messageId: string;
  createdAt?: string;
  files: LocalChatMediaFile[];
}

export interface ChatMediaNote {
  conversationId: string;
  messageId: string;
  createdAt?: string;
  files: ChatMediaRef[];
}

export interface ChatMediaBackupOptions {
  /** Directory that contains `<conversation>/<YYYY-MM-DD>/`. */
  rootDir: string;
  /** Default on. `false` makes every call a no-op. */
  enabled?: boolean;
  /**
   * Largest plaintext file to keep, in bytes. Unset means no cap.
   * A larger attachment is skipped and not retried.
   */
  maxBytes?: number;
  /** Paths in SQLite are relative to this directory when the file lives under it. */
  cwd?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  download?: (
    conversationId: string,
    mediaHashKey: string,
    maxBytes: number | undefined,
  ) => Promise<Uint8Array>;
  decrypt?: (
    conversationId: string,
    keyVersion: string | undefined,
    ciphertext: Uint8Array,
    context?: { encodedEvent?: string; mediaHashKey?: string },
  ) => Uint8Array;
  /** False while the conversation key for this attachment is not unwrapped yet. */
  hasKey?: (conversationId: string, keyVersion: string | undefined) => boolean;
  /**
   * Milliseconds the caller wants new X reads to wait, usually the public_keys
   * 429/402 backoff. Media downloads wait this out and do not add their own request.
   */
  rateLimitHoldMs?: () => number;
}

/** Thrown when decrypt cannot run because the conversation key is not loaded. */
export class ChatMediaKeyMissingError extends Error {
  readonly code = "media-key-missing";

  constructor() {
    super("Chat media key is not loaded.");
    this.name = "ChatMediaKeyMissingError";
  }
}

type GiveUp = "permanent" | "key";

interface DownloadJob {
  kind: "download";
  key: string;
  conversationId: string;
  messageId: string;
  createdAt?: string;
  file: ChatMediaRef;
  attempts: number;
  notBefore: number;
}

interface LocalJob {
  kind: "local";
  key: string;
  conversationId: string;
  messageId: string;
  createdAt?: string;
  index: number;
  file: LocalChatMediaFile;
  attempts: number;
  notBefore: number;
}

type MediaJob = DownloadJob | LocalJob;

/**
 * Downloads, decrypts, and stores Chat attachments off the message path.
 * One job runs at a time. A 429/402 pauses the queue. Failures are warnings.
 */
export interface ChatMediaBackup {
  readonly enabled: boolean;
  attach(history: ChatHistory): void;
  note(input: ChatMediaNote): void;
  saveLocal(media: LocalChatMedia): void;
  /** Resolves when the queue is empty. Tests use this. */
  drain(): Promise<void>;
  /**
   * Milliseconds until a 429/402 pause ends. `0` when downloads are not paused.
   * The events catch-up waits this out and does not start another page.
   */
  rateLimitRemainingMs(): number;
}

export function defaultChatMediaRoot(databasePath: string): string {
  return path.join(path.dirname(databasePath), "chat-media");
}

/** Ciphertext is plaintext plus a secretstream header and a tag per chunk. */
export function ciphertextCeiling(maxPlaintext: number): number {
  return maxPlaintext + Math.ceil(maxPlaintext / 32) + 4096;
}

const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v", "mkv"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "aac", "wav", "ogg", "opus", "flac"]);
const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif", "avif", "svg"]);
const FILE_EXTENSIONS = new Set(["bin", "pdf", "zip", "txt", "json"]);

/** Kind from a filename when the Chat media type is missing. */
export function chatMediaKindFromName(filename: string | undefined): ChatMediaKind | undefined {
  const match = filename?.match(/\.([A-Za-z0-9]{1,8})$/);
  const ext = match?.[1]?.toLowerCase();
  if (!ext) return undefined;
  if (ext === "gif" || ext === "gifv") return "gif";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (FILE_EXTENSIONS.has(ext)) return "file";
  return undefined;
}

/**
 * chat-xdk MediaType: 1 image, 2 gif, 3 video, 4 audio, 5 file, 6 svg.
 * SVG is stored as an image. An omitted type uses the filename, then image.
 */
export function chatMediaKindFromType(mediaType: number | undefined, filename?: string): ChatMediaKind {
  if (mediaType === 2) return "gif";
  if (mediaType === 3) return "video";
  if (mediaType === 4) return "audio";
  if (mediaType === 5) return "file";
  if (mediaType === 1 || mediaType === 6) return "image";
  return chatMediaKindFromName(filename) ?? "image";
}

/** SHA-256 of the plaintext bytes written to disk. */
export function chatMediaContentSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function mediaExtension(kind: ChatMediaKind, filename?: string): string {
  const match = filename?.match(/\.([A-Za-z0-9]{1,8})$/);
  const fromName = match?.[1]?.toLowerCase();
  if (fromName) return fromName;
  if (kind === "gif") return "gif";
  if (kind === "video") return "mp4";
  if (kind === "audio") return "mp3";
  if (kind === "file") return "bin";
  return "jpg";
}

export function chatMediaAbsolutePath(
  rootDir: string,
  input: { conversationId: string; messageId: string; index: number; day: string; ext: string },
): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(input.day) ? input.day : "unknown-date";
  return path.join(
    rootDir,
    safeSegment(input.conversationId),
    day,
    `${safeSegment(input.messageId)}-${input.index}.${safeExt(input.ext)}`,
  );
}

/** Remove a file recorded for a pruned history row. Ignores anything outside `chat-media`. */
export function unlinkStoredChatMedia(stored: string): void {
  const trimmed = stored.trim();
  if (!trimmed) return;
  const resolved = path.resolve(trimmed);
  if (!isChatMediaPath(resolved)) return;
  try {
    fs.unlinkSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    log.warn("Could not remove a pruned chat media file");
  }
}

export function createChatMediaBackup(options: ChatMediaBackupOptions): ChatMediaBackup {
  const enabled = options.enabled !== false;
  const rootDir = options.rootDir;
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : undefined;

  let history: ChatHistory | undefined;
  const queue: MediaJob[] = [];
  const queued = new Set<string>();
  const gaveUp = new Map<string, GiveUp>();
  let pumping = false;
  let pausedUntil = 0;
  let pauseLoggedUntil = 0;
  const idleWaiters: Array<() => void> = [];

  function jobKey(conversationId: string, messageId: string, index: number): string {
    return `${conversationId}\0${messageId}\0${index}`;
  }

  function messageIdFor(conversationId: string, messageId: string): string {
    const canonical = history?.canonicalMessageId(conversationId, [messageId]);
    return canonical || messageId;
  }

  function recorded(conversationId: string, messageId: string, index: number): boolean {
    return history?.mediaRecorded(conversationId, messageId, index) === true;
  }

  function finish(job: MediaJob): void {
    queued.delete(job.key);
  }

  function giveUp(job: MediaJob, error: unknown, reason: GiveUp, skipped = false, persist = false): void {
    const index = job.kind === "download" ? job.file.index : job.index;
    gaveUp.set(job.key, reason);
    finish(job);
    if (persist && job.kind === "download") {
      if (isTooLarge(error)) history?.markMediaSkipped(job.conversationId, job.messageId, index);
      else history?.markMediaFailed(job.conversationId, job.messageId, index);
    }
    const detail = shortError(error);
    log.warn(
      skipped
        ? `Chat media backup skipped conversation=${job.conversationId} message=${job.messageId} index=${index} (${detail})`
        : `Chat media backup failed conversation=${job.conversationId} message=${job.messageId} index=${index} (${detail})`,
    );
  }

  function requeue(job: MediaJob, delayMs: number): void {
    job.notBefore = now() + delayMs;
    queue.push(job);
  }

  function retryDownload(job: DownloadJob, error: unknown): void {
    const limited = rateLimitWait(error);
    if (limited !== undefined) {
      const wait = Math.max(1_000, limited);
      if (now() >= pauseLoggedUntil) {
        log.warn(`Chat media backup paused for ${wait}ms after a rate limit`);
        pauseLoggedUntil = now() + wait;
      }
      pausedUntil = Math.max(pausedUntil, now() + wait);
      requeue(job, wait);
      return;
    }
    if (isTooLarge(error)) {
      giveUp(job, error, "permanent", true, true);
      return;
    }
    if (isPermanentStatus(error)) {
      giveUp(job, error, "permanent", false, true);
      return;
    }
    job.attempts += 1;
    if (job.attempts >= CHAT_MEDIA_BACKUP_ATTEMPTS) {
      giveUp(job, error, error instanceof ChatMediaKeyMissingError ? "key" : "permanent");
      return;
    }
    const delay = Math.min(60_000, CHAT_MEDIA_BACKUP_BASE_DELAY_MS * 2 ** (job.attempts - 1));
    requeue(job, delay);
  }

  function keyReady(conversationId: string, keyVersion: string | undefined): boolean {
    if (!options.hasKey) return true;
    return options.hasKey(conversationId, keyVersion);
  }

  function enqueue(job: MediaJob, index: number): void {
    const resolved = messageIdFor(job.conversationId, job.messageId);
    const key = jobKey(job.conversationId, resolved, index);
    const version = job.kind === "download" ? job.file.keyVersion : undefined;
    if (gaveUp.get(key) === "permanent") return;
    if (gaveUp.get(key) === "key" && !keyReady(job.conversationId, version)) return;
    if (gaveUp.get(key) === "key") gaveUp.delete(key);
    if (queued.has(key)) return;
    if (recorded(job.conversationId, resolved, index) || recorded(job.conversationId, job.messageId, index)) return;
    job.key = key;
    queued.add(key);
    queue.push(job);
  }

  async function runLocal(job: LocalJob): Promise<void> {
    const messageId = messageIdFor(job.conversationId, job.messageId);
    if (recorded(job.conversationId, messageId, job.index) || recorded(job.conversationId, job.messageId, job.index)) {
      finish(job);
      return;
    }
    if (job.file.bytes.byteLength === 0) {
      giveUp(job, new Error("empty media"), "permanent", true);
      return;
    }
    if (maxBytes !== undefined && job.file.bytes.byteLength > maxBytes) {
      giveUp(
        job,
        new Error(`${job.file.bytes.byteLength} bytes exceeds the media backup cap of ${maxBytes}`),
        "permanent",
        true,
      );
      return;
    }
    const written = writeMediaFile({
      rootDir,
      cwd,
      conversationId: job.conversationId,
      messageId,
      index: job.index,
      createdAt: job.createdAt,
      kind: job.file.kind,
      filename: job.file.filename,
      bytes: job.file.bytes,
      now,
    });
    history?.rememberMedia({
      conversationId: job.conversationId,
      messageId,
      ordinal: job.index,
      mediaHashKey: job.file.mediaHashKey,
      kind: job.file.kind,
      path: written.storedPath,
      bytes: job.file.bytes.byteLength,
      contentSha256: written.contentSha256,
    });
    finish(job);
  }

  async function runDownload(job: DownloadJob): Promise<void> {
    const messageId = messageIdFor(job.conversationId, job.messageId);
    const index = job.file.index;
    if (recorded(job.conversationId, messageId, index) || recorded(job.conversationId, job.messageId, index)) {
      finish(job);
      return;
    }
    if (maxBytes !== undefined && job.file.filesizeBytes !== undefined && job.file.filesizeBytes > ciphertextCeiling(maxBytes)) {
      giveUp(
        job,
        new Error(`${job.file.filesizeBytes} bytes exceeds the media backup cap of ${maxBytes}`),
        "permanent",
        true,
        true,
      );
      return;
    }
    const day = utcDay(millisOf(job.createdAt) ?? now());
    const ext = mediaExtension(job.file.kind, job.file.filename);
    const absolute = chatMediaAbsolutePath(rootDir, {
      conversationId: job.conversationId,
      messageId,
      index,
      day,
      ext,
    });
    if (fileReady(absolute)) {
      const onDisk = fs.readFileSync(absolute);
      history?.rememberMedia({
        conversationId: job.conversationId,
        messageId,
        ordinal: index,
        mediaHashKey: job.file.mediaHashKey,
        kind: job.file.kind,
        path: storedMediaPath(absolute, cwd),
        bytes: onDisk.byteLength,
        contentSha256: chatMediaContentSha256(onDisk),
      });
      finish(job);
      return;
    }
    if (!keyReady(job.conversationId, job.file.keyVersion)) {
      throw new ChatMediaKeyMissingError();
    }
    if (!options.download || !options.decrypt) {
      throw new Error("Chat media download is not configured.");
    }
    const ceiling = maxBytes !== undefined ? ciphertextCeiling(maxBytes) : undefined;
    let ciphertext: Uint8Array;
    try {
      ciphertext = await options.download(job.conversationId, job.file.mediaHashKey, ceiling);
    } catch (error) {
      retryDownload(job, error);
      return;
    }
    if (recorded(job.conversationId, messageId, index) || recorded(job.conversationId, job.messageId, index)) {
      finish(job);
      return;
    }
    if (ceiling !== undefined && ciphertext.byteLength > ceiling) {
      giveUp(
        job,
        new Error(`${ciphertext.byteLength} bytes exceeds the media backup cap of ${maxBytes}`),
        "permanent",
        true,
        true,
      );
      return;
    }
    let plaintext: Uint8Array;
    try {
      plaintext = options.decrypt(job.conversationId, job.file.keyVersion, ciphertext, {
        encodedEvent: job.file.encodedEvent,
        mediaHashKey: job.file.mediaHashKey,
      });
    } catch (error) {
      retryDownload(job, error);
      return;
    }
    if (plaintext.byteLength === 0) {
      giveUp(job, new Error("decrypted media was empty"), "permanent", false, true);
      return;
    }
    if (maxBytes !== undefined && plaintext.byteLength > maxBytes) {
      giveUp(
        job,
        new Error(`${plaintext.byteLength} bytes exceeds the media backup cap of ${maxBytes}`),
        "permanent",
        true,
        true,
      );
      return;
    }
    const written = writeMediaFile({
      rootDir,
      cwd,
      conversationId: job.conversationId,
      messageId,
      index,
      createdAt: job.createdAt,
      kind: job.file.kind,
      filename: job.file.filename,
      bytes: plaintext,
      now,
    });
    history?.rememberMedia({
      conversationId: job.conversationId,
      messageId,
      ordinal: index,
      mediaHashKey: job.file.mediaHashKey,
      kind: job.file.kind,
      contentSha256: written.contentSha256,
      path: written.storedPath,
      bytes: plaintext.byteLength,
    });
    finish(job);
  }

  async function run(job: MediaJob): Promise<void> {
    try {
      if (job.kind === "local") await runLocal(job);
      else await runDownload(job);
    } catch (error) {
      if (job.kind === "download") retryDownload(job, error);
      else giveUp(job, error, "permanent");
    }
  }

  async function pump(): Promise<void> {
    while (queue.length > 0) {
      const hold = Math.max(0, options.rateLimitHoldMs?.() ?? 0);
      const current = now();
      if (hold > 0) pausedUntil = Math.max(pausedUntil, current + hold);
      const paused = pausedUntil > current;
      const readyLocal = queue.findIndex((job) => job.kind === "local" && job.notBefore <= current);
      const ready = readyLocal >= 0 ? readyLocal : paused ? -1 : queue.findIndex((job) => job.notBefore <= current);
      if (ready < 0) {
        let soonest = Number.POSITIVE_INFINITY;
        for (const waiting of queue) {
          if (waiting.notBefore > current) soonest = Math.min(soonest, waiting.notBefore);
        }
        if (pausedUntil > current) soonest = Math.min(soonest, pausedUntil);
        const wait = Number.isFinite(soonest) ? Math.min(soonest - current, 60_000) : 1_000;
        await sleep(Math.max(1, wait));
        continue;
      }
      const [job] = queue.splice(ready, 1);
      if (!job) continue;
      await run(job);
    }
  }

  function flushIdle(): void {
    const waiters = idleWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  function kick(): void {
    if (pumping) return;
    if (queue.length === 0) {
      flushIdle();
      return;
    }
    pumping = true;
    void pump()
      .catch((error) => {
        log.warn(`Chat media backup stopped (${shortError(error)})`);
      })
      .finally(() => {
        pumping = false;
        kick();
      });
  }

  return {
    enabled,
    attach(next) {
      history = next;
      if (!enabled) return;
      try {
        for (const row of next.listPendingMedia()) {
          const kind = pendingKind(row.kind);
          enqueue(
            {
              kind: "download",
              key: "",
              conversationId: row.conversationId,
              messageId: row.messageId,
              ...(row.messageTs ? { createdAt: row.messageTs } : {}),
              file: {
                index: row.ordinal,
                mediaHashKey: row.mediaHashKey,
                kind,
                ...(row.filename ? { filename: row.filename } : {}),
                ...(row.keyVersion ? { keyVersion: row.keyVersion } : {}),
                ...(row.encodedEvent ? { encodedEvent: row.encodedEvent } : {}),
                ...(row.declaredBytes !== undefined ? { filesizeBytes: row.declaredBytes } : {}),
              },
              attempts: 0,
              notBefore: 0,
            },
            row.ordinal,
          );
        }
        kick();
      } catch (error) {
        log.warn(`Chat media backup could not resume pending downloads (${shortError(error)})`);
      }
    },
    note(input) {
      if (!enabled) return;
      try {
        const conversationId = input.conversationId.trim();
        const messageId = input.messageId.trim();
        if (!conversationId || !messageId) return;
        const resolvedId = messageIdFor(conversationId, messageId);
        if (input.files.some((file) => file.mediaHashKey.trim() && file.index >= 1)) {
          history?.clearPlaceholderMedia(conversationId, resolvedId);
          if (resolvedId !== messageId) history?.clearPlaceholderMedia(conversationId, messageId);
        }
        for (const file of input.files) {
          if (!file.mediaHashKey.trim() || file.index < 1) continue;
          const resolved = messageIdFor(conversationId, messageId);
          const state =
            history?.mediaStatus(conversationId, resolved, file.index) ??
            history?.mediaStatus(conversationId, messageId, file.index) ??
            "none";
          if (state === "saved" || state === "failed" || state === "skipped") continue;
          const tooBig =
            maxBytes !== undefined &&
            file.filesizeBytes !== undefined &&
            file.filesizeBytes > ciphertextCeiling(maxBytes);
          history?.rememberPendingMedia({
            conversationId,
            messageId: resolved,
            ordinal: file.index,
            mediaHashKey: file.mediaHashKey,
            kind: file.kind,
            filename: file.filename,
            keyVersion: file.keyVersion,
            encodedEvent: file.encodedEvent,
            declaredBytes: file.filesizeBytes,
            messageTs: input.createdAt,
          });
          if (tooBig) {
            history?.markMediaSkipped(conversationId, resolved, file.index);
            log.warn(
              `Chat media backup skipped conversation=${conversationId} message=${resolved} index=${file.index} (${file.filesizeBytes} bytes exceeds the media backup cap of ${maxBytes})`,
            );
            continue;
          }
          enqueue(
            {
              kind: "download",
              key: "",
              conversationId,
              messageId: resolved,
              createdAt: input.createdAt,
              file,
              attempts: 0,
              notBefore: 0,
            },
            file.index,
          );
        }
        kick();
      } catch (error) {
        log.warn(`Chat media backup could not queue a message (${shortError(error)})`);
      }
    },
    saveLocal(media) {
      if (!enabled) return;
      try {
        const conversationId = media.conversationId.trim();
        const messageId = media.messageId.trim();
        if (!conversationId || !messageId) return;
        media.files.forEach((file, offset) => {
          const index = offset + 1;
          enqueue(
            {
              kind: "local",
              key: "",
              conversationId,
              messageId,
              createdAt: media.createdAt,
              index,
              file,
              attempts: 0,
              notBefore: 0,
            },
            index,
          );
        });
        kick();
      } catch (error) {
        log.warn(`Chat media backup could not store an outbound file (${shortError(error)})`);
      }
    },
    drain() {
      if (!pumping && queue.length === 0) return Promise.resolve();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        kick();
      });
    },
    rateLimitRemainingMs() {
      const hold = Math.max(0, options.rateLimitHoldMs?.() ?? 0);
      return Math.max(0, pausedUntil - now(), hold);
    },
  };
}

function writeMediaFile(input: {
  rootDir: string;
  cwd: string;
  conversationId: string;
  messageId: string;
  index: number;
  createdAt?: string;
  kind: ChatMediaKind;
  filename?: string;
  bytes: Uint8Array;
  now: () => number;
}): { absolute: string; storedPath: string; contentSha256: string } {
  const absolute = chatMediaAbsolutePath(input.rootDir, {
    conversationId: input.conversationId,
    messageId: input.messageId,
    index: input.index,
    day: utcDay(millisOf(input.createdAt) ?? input.now()),
    ext: mediaExtension(input.kind, input.filename),
  });
  if (!fileReady(absolute)) writePrivateFile(input.rootDir, absolute, input.bytes);
  const bytes = fileReady(absolute) ? fs.readFileSync(absolute) : input.bytes;
  return {
    absolute,
    storedPath: storedMediaPath(absolute, input.cwd),
    contentSha256: chatMediaContentSha256(bytes),
  };
}

function writePrivateFile(rootDir: string, absolute: string, bytes: Uint8Array): void {
  const directory = path.dirname(absolute);
  fs.mkdirSync(directory, { recursive: true });
  chmodPrivate(rootDir);
  chmodPrivate(directory);
  chmodPrivate(path.dirname(directory));
  const tmp = `${absolute}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, absolute);
    chmodPrivate(absolute);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The temp file is already gone.
    }
    throw error;
  }
}

function chmodPrivate(file: string): void {
  try {
    const stat = fs.statSync(file);
    fs.chmodSync(file, stat.isDirectory() ? 0o700 : 0o600);
  } catch {
    // A filesystem that rejects chmod still keeps the bytes.
  }
}

function fileReady(absolute: string): boolean {
  try {
    return fs.statSync(absolute).size > 0;
  } catch {
    return false;
  }
}

function storedMediaPath(absolute: string, cwd: string): string {
  const relative = path.relative(cwd, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return absolute;
  return relative.split(path.sep).join("/");
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function millisOf(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned.slice(0, 120);
}

function safeExt(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return cleaned.slice(0, 8) || "bin";
}

function isChatMediaPath(resolved: string): boolean {
  return resolved.split(path.sep).includes("chat-media");
}

function rateLimitWait(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const status = (error as { status?: unknown }).status;
  if (status !== 429 && status !== 402) return undefined;
  const retry = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) return retry;
  return 15_000;
}

function isPermanentStatus(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 400 || status === 403 || status === 404 || status === 410 || status === 413;
}

function isTooLarge(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ((error as { status?: unknown }).status === 413) return true;
  const message = error instanceof Error ? error.message : "";
  return /exceeds the media backup cap/i.test(message);
}

function pendingKind(value: string): ChatMediaKind {
  if (value === "gif" || value === "video" || value === "audio" || value === "file" || value === "image") {
    return value;
  }
  return "image";
}

function shortError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/https?:\/\/\S+/gi, "[url]").replace(/\s+/g, " ").trim().slice(0, 180);
}
