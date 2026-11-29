import { cipherReplayKey } from "./normalize.js";

/**
 * A ciphertext whose signature already failed for this sender's current keys.
 * The next sighting skips refresh and decrypt until that fingerprint changes.
 * The raw envelope (sender, sequence id) stays with the caller.
 */
export interface NegativeDecrypt {
  senderId: string;
  fingerprint: string;
  error: string;
}

export function negativeDecryptKeys(input: {
  encoded: string;
  sequenceId?: string;
  eventId?: string;
}): string[] {
  const keys: string[] = [];
  const hash = cipherReplayKey(input.encoded);
  if (hash) keys.push(hash);
  const sequence = input.sequenceId?.trim();
  if (sequence) keys.push(`seq:${sequence}`);
  const eventId = input.eventId?.trim();
  if (eventId && /^\d+$/.test(eventId) && eventId !== sequence) keys.push(`seq:${eventId}`);
  return keys;
}

/**
 * In-memory record of verification failures. A hit requires the same sender
 * and the same signing-key fingerprint. A fingerprint mismatch drops the row.
 */
export class DecryptNegativeCache {
  private readonly byKey = new Map<string, NegativeDecrypt>();

  lookup(keys: readonly string[], senderId: string, fingerprint: string): NegativeDecrypt | undefined {
    for (const key of keys) {
      const hit = this.byKey.get(key);
      if (!hit) continue;
      if (hit.senderId !== senderId || hit.fingerprint !== fingerprint) {
        this.byKey.delete(key);
        continue;
      }
      return hit;
    }
    return undefined;
  }

  remember(keys: readonly string[], record: NegativeDecrypt): void {
    for (const key of keys) this.byKey.set(key, record);
  }

  dropSender(senderId: string): void {
    for (const [key, record] of this.byKey) {
      if (record.senderId === senderId) this.byKey.delete(key);
    }
  }
}
