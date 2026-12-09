import { log } from "../log.js";

/** Same ciphertext failing every poll should not print a warning each interval. */
export const DECRYPT_WARN_INTERVAL_MS = 60_000;
/**
 * A sender with no signing key (often a read receipt) fails on every poll.
 * One line per sender, then a long quiet period with a suppressed count.
 */
export const DECRYPT_SIGNING_KEY_WARN_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function isMissingSigningKeyError(message: string): boolean {
  return /no matching signing key|no signing key/i.test(message);
}

interface WarnWindow {
  at: number;
  suppressed: number;
}

const windows = new Map<string, WarnWindow>();

export function logCollapsedWarning(
  key: string,
  message: string,
  intervalMs: number,
  now = Date.now(),
): void {
  const state = windows.get(key);
  if (state && now - state.at < intervalMs) {
    state.suppressed += 1;
    return;
  }
  const suppressed = state?.suppressed ?? 0;
  windows.set(key, { at: now, suppressed: 0 });
  const extra = suppressed > 0 ? ` (${suppressed} similar warning(s) suppressed)` : "";
  log.warn(`${message}${extra}`);
}

export function logDecryptErrors(
  conversationId: string,
  errors: Record<string, string>,
  now = Date.now(),
  options?: { firstSight?: boolean },
): void {
  const entries = Object.entries(errors).filter(([, message]) => !isMissingSigningKeyError(message));
  if (entries.length === 0) return;
  const state = windows.get(conversationId);
  if (state && now - state.at < DECRYPT_WARN_INTERVAL_MS) {
    state.suppressed += entries.length;
    return;
  }
  const suppressed = state?.suppressed ?? 0;
  windows.set(conversationId, { at: now, suppressed: 0 });
  const sample = entries
    .slice(0, 2)
    .map(([, message]) => message)
    .join(" | ");
  const extra = suppressed > 0 ? ` (${suppressed} similar error(s) suppressed)` : "";
  const rotate = options?.firstSight
    ? ` If this account joined ${conversationId} before its public key was registered, decrypt will keep failing until \`npm run chat:rotate -- ${conversationId} --confirm\` wraps the conversation key to this process.`
    : "";
  log.warn(
    `Chat decrypt reported ${entries.length} error(s) in ${conversationId}${extra}: ${sample}.${rotate}`,
  );
}

export function resetDecryptWarningWindow(): void {
  windows.clear();
}
