import type { DecryptedEvent } from "./cipher.js";

/** Polls a transient decrypt failure may hold the live cursor. Then it is final. */
export const DEFAULT_ARCHIVE_DECRYPT_RETRY_POLLS = 8;

/** Minutes a transient decrypt failure may hold the live cursor. Then it is final. */
export const DEFAULT_ARCHIVE_DECRYPT_RETRY_MINUTES = 10;

export const UNDECRYPTABLE_TEXT = "[undecryptable]";

export interface ArchiveHold {
  polls: number;
  sinceMs: number;
}

/**
 * Failures that will not succeed on a later poll.
 * No signing key, a bad signature, a key-rotation group change, and the
 * muted-delete skip used when this archive is not a moderator.
 */
export function isPermanentArchiveDecryptError(message: string | undefined): boolean {
  if (!message) return false;
  if (/no matching signing key|no signing key/i.test(message)) return true;
  if (/ecdsa mismatch|message signature verification failed|signature verification failed/i.test(message)) {
    return true;
  }
  if (/for[_ ]?key[_ ]?rotation/i.test(message)) return true;
  if (/conversation is not authorized/i.test(message)) return true;
  return false;
}

/** A key-rotation group change decrypts, but it is not a message and will not become one. */
export function isKeyRotationGroupChange(event: DecryptedEvent | undefined): boolean {
  if (!event) return false;
  const type = (event.type ?? "").toLowerCase().replace(/_/g, "");
  if (type !== "groupchange") return false;
  const raw =
    event.changeType ??
    event.change_type ??
    event.change?.changeType ??
    event.change?.change_type ??
    event.groupChange?.changeType ??
    event.groupChange?.change_type;
  if (typeof raw !== "string") return false;
  return raw.trim().toLowerCase().replace(/_/g, "") === "forkeyrotation";
}

export function archiveHoldExpired(
  hold: ArchiveHold,
  nowMs: number,
  limits: { polls: number; maxMs: number },
): boolean {
  if (hold.polls >= limits.polls) return true;
  return nowMs - hold.sinceMs >= limits.maxMs;
}

export interface ArchiveCursorHold {
  eventId: string;
  reason: string;
}

/**
 * Event ids the archive cursor may move past.
 * Anything that is not a live transient decrypt error passes: a stored
 * message, a decrypted event this process does not keep (removed reaction,
 * read receipt, typing, other group changes), a permanent failure, and a
 * key-rotation group change. A transient failure passes only after the poll
 * count or the time limit. `hold` is the oldest event that still blocks the
 * cursor, which is the one `nextWatermarkId` stops on.
 */
export function archiveCursorPassIds(input: {
  raws: readonly { id?: string; encoded_event?: string }[];
  decryptedIds: ReadonlySet<string>;
  errorsByEncoded: ReadonlyMap<string, string>;
  keyRotationIds: ReadonlySet<string>;
  holds: Map<string, ArchiveHold>;
  holdKey: (eventId: string) => string;
  nowMs: number;
  limits: { polls: number; maxMs: number };
}): { passIds: Set<string>; finalizedIds: string[]; hold?: ArchiveCursorHold } {
  const passIds = new Set(input.decryptedIds);
  const finalizedIds: string[] = [];
  const holdReasons = new Map<string, string>();
  for (const raw of input.raws) {
    const id = raw.id?.trim();
    if (!id || passIds.has(id)) {
      if (id) input.holds.delete(input.holdKey(id));
      continue;
    }
    if (input.keyRotationIds.has(id)) {
      passIds.add(id);
      finalizedIds.push(id);
      input.holds.delete(input.holdKey(id));
      continue;
    }
    if (!raw.encoded_event) continue;
    const message = input.errorsByEncoded.get(raw.encoded_event);
    if (!message || isPermanentArchiveDecryptError(message)) {
      // No error means the ciphertext decrypted and was ignored, or it was
      // never a failure. Either way a later poll will not turn it into a message.
      passIds.add(id);
      input.holds.delete(input.holdKey(id));
      if (message) finalizedIds.push(id);
      continue;
    }
    const key = input.holdKey(id);
    const existing = input.holds.get(key);
    const hold: ArchiveHold = existing
      ? { polls: existing.polls + 1, sinceMs: existing.sinceMs }
      : { polls: 1, sinceMs: input.nowMs };
    input.holds.set(key, hold);
    if (archiveHoldExpired(hold, input.nowMs, input.limits)) {
      passIds.add(id);
      finalizedIds.push(id);
      input.holds.delete(key);
      continue;
    }
    holdReasons.set(
      id,
      `transient decrypt failure, poll ${hold.polls} of ${input.limits.polls}: ${message}`,
    );
  }
  let blocking: ArchiveCursorHold | undefined;
  for (const raw of [...input.raws].reverse()) {
    const id = raw.id?.trim();
    if (!id || !raw.encoded_event || passIds.has(id)) continue;
    blocking = {
      eventId: id,
      reason: holdReasons.get(id) ?? "transient decrypt failure",
    };
    break;
  }
  return { passIds, finalizedIds, ...(blocking ? { hold: blocking } : {}) };
}
