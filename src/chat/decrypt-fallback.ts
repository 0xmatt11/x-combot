import type { DecryptEventsResult, SigningKeyEntry } from "./cipher.js";

/**
 * chat-xdk 0.8.1 still checks every signing key it is given, on every call.
 * A subset that misses the sender fails with one of these. The worker then
 * retries that blob with the full cache. A missing conversation key is not
 * this case: more signing keys will not unwrap it.
 */
export function decryptErrorNeedsFullKeyList(message: string): boolean {
  if (/not in available versions|no conversation key for version/i.test(message)) return false;
  return /no matching|no signing key|signature missing|ecdsa mismatch|signature verification failed/i.test(message);
}

export function blobsNeedingFullKeys(
  encoded: readonly string[],
  errors: Record<string, string>,
): string[] {
  const failed: string[] = [];
  for (const [key, message] of Object.entries(errors)) {
    if (!decryptErrorNeedsFullKeyList(message)) continue;
    const index = Number(key);
    const blob =
      Number.isInteger(index) && encoded[index] !== undefined
        ? encoded[index]
        : encoded.includes(key)
          ? key
          : undefined;
    if (blob && !failed.includes(blob)) failed.push(blob);
  }
  return failed;
}

/**
 * Prefer the second result for blobs it decrypted or still errors on.
 * Blobs the second call did not see keep the first result.
 */
export function mergeDecryptFallback(
  encoded: readonly string[],
  first: DecryptEventsResult,
  second: DecryptEventsResult,
  /**
   * Event list the second call was given, when that is a subset of `encoded`.
   * Error indexes in `second` refer to this list, not to `encoded`.
   */
  secondEvents: readonly string[] = encoded,
): DecryptEventsResult {
  const byBlob = new Map<string, DecryptEventsResult["messages"][number]>();
  for (const message of first.messages) {
    if (message.originalB64) byBlob.set(message.originalB64, message);
  }
  for (const message of second.messages) {
    if (message.originalB64) byBlob.set(message.originalB64, message);
  }
  const firstErrors = errorsByBlob(encoded, first.errors);
  const secondErrors = errorsByBlob(secondEvents, second.errors);
  const errors: Record<string, string> = {};
  encoded.forEach((blob, index) => {
    if (!blob || byBlob.has(blob)) return;
    const message = secondErrors.get(blob) ?? firstErrors.get(blob);
    if (message) errors[String(index)] = message;
  });
  return {
    messages: [...byBlob.values()],
    errors,
    conversationKeys: second.conversationKeys ?? first.conversationKeys,
  };
}

function errorsByBlob(encoded: readonly string[], errors: Record<string, string>): Map<string, string> {
  const byBlob = new Map<string, string>();
  for (const [key, message] of Object.entries(errors)) {
    const index = Number(key);
    if (Number.isInteger(index) && encoded[index]) byBlob.set(encoded[index]!, message);
    else if (encoded.includes(key)) byBlob.set(key, message);
  }
  return byBlob;
}

/** True when a non-empty subset is smaller than the worker's full cache. */
export function subsetCanFallBack(subset: readonly SigningKeyEntry[] | undefined, full: readonly SigningKeyEntry[]): boolean {
  if (!subset || subset.length === 0) return false;
  return subset.length < full.length;
}
