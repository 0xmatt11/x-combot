/**
 * Yeag mirror. A group message that contains "yeag" as its own word gets
 * the plain text "yeag" back in that chat.
 *
 * The match is a case-insensitive word boundary (`YEAG`, `Yeag`, `yEaG`).
 * `yeager` does not match. It does not call a model. The bot's own messages
 * never match, so the posted "yeag" cannot mirror again.
 */

/** Plain text posted back into the chat. */
export const YEAG_MIRROR_TEXT = "yeag";

/** Default wait before the same chat can mirror again. `0` disables it. */
export const DEFAULT_YEAG_MIRROR_COOLDOWN_SEC = 10;

/**
 * No `g` flag: `RegExp.test` would otherwise advance `lastIndex` and skip
 * every other message.
 */
const YEAG_MIRROR_RE = /\byeag\b/i;

export type YeagMirrorSkipReason = "self" | "disabled" | "no-match" | "cooldown";

export interface YeagMirrorDecision {
  trigger: boolean;
  reason?: YeagMirrorSkipReason;
}

export interface YeagMirrorInput {
  text: string | undefined | null;
  senderId?: string | null;
  botUserId?: string | null;
  /** `false` turns yeag mirror off. */
  enabled: boolean;
  /**
   * Seconds since this chat's last mirror. `0` or less waits nothing.
   */
  cooldownSec: number;
  /** Epoch ms of the last mirror in this chat. Absent means there was none. */
  lastTriggerMs?: number;
  nowMs: number;
}

/** True when the text contains `yeag` as its own word, in any case. */
export function messageMentionsYeag(text: string | undefined | null): boolean {
  return typeof text === "string" && YEAG_MIRROR_RE.test(text);
}

/**
 * Whether this inbound message should post one plain "yeag".
 * Pure: no clock or model. The engine supplies the last mirror time.
 * One message matches at most once; the caller posts once.
 */
export function decideYeagMirror(input: YeagMirrorInput): YeagMirrorDecision {
  if (isBotSelf(input.senderId, input.botUserId)) return { trigger: false, reason: "self" };
  if (!input.enabled) return { trigger: false, reason: "disabled" };
  if (!messageMentionsYeag(input.text)) return { trigger: false, reason: "no-match" };
  if (yeagMirrorCoolingDown(input)) return { trigger: false, reason: "cooldown" };
  return { trigger: true };
}

function isBotSelf(senderId: string | undefined | null, botUserId: string | undefined | null): boolean {
  return Boolean(senderId && botUserId && senderId === botUserId);
}

function yeagMirrorCoolingDown(input: YeagMirrorInput): boolean {
  if (!Number.isFinite(input.cooldownSec) || input.cooldownSec <= 0) return false;
  if (input.lastTriggerMs === undefined) return false;
  return input.nowMs - input.lastTriggerMs < input.cooldownSec * 1000;
}
