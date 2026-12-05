import { createHash } from "node:crypto";
import type { SigningKeyEntry } from "./cipher.js";

/**
 * Signing keys for one decrypt call: the conversation's members, then any
 * sender on this page who is not already a member. The full cache is not
 * included. Callers cache the member slice per conversation and only append
 * page senders.
 */
export function selectSigningKeys(
  byUser: ReadonlyMap<string, readonly SigningKeyEntry[]>,
  userIds: readonly string[],
): SigningKeyEntry[] {
  const keys: SigningKeyEntry[] = [];
  const seen = new Set<string>();
  for (const userId of userIds) {
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    const entries = byUser.get(userId);
    if (!entries) continue;
    for (const entry of entries) keys.push(entry);
  }
  return keys;
}

/** Changes when that user's signing material changes. Empty when they have no keys. */
export function signingKeyFingerprint(entries: readonly SigningKeyEntry[] | undefined): string {
  const parts = (entries ?? [])
    .map(
      (entry) =>
        `${entry.publicKeyVersion}\0${entry.publicKey}\0${entry.identityPublicKey}\0${entry.identityPublicKeySignature}`,
    )
    .sort();
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}
