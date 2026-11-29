/**
 * Automatic Milady post when a group message contains "milady".
 *
 * The match is a case-insensitive substring (`Milady`, `MILADY`, `miladys`).
 * It does not call a model. An explicit `!milady` / `/milady` (any case,
 * including a count) stays on the command path so the same message is not
 * posted twice. The bot's own messages never match.
 */

import { parseCommand } from "./parser.js";

/** Default wait before the same chat can auto-post again. `0` disables it. */
export const DEFAULT_MILADY_AUTO_COOLDOWN_SEC = 60;

/**
 * No `g` flag: `RegExp.test` would otherwise advance `lastIndex` and skip
 * every other message.
 */
const MILADY_MENTION_RE = /milady/i;

export type MiladyAutoSkipReason = "self" | "command" | "disabled" | "no-match" | "cooldown";

export interface MiladyAutoDecision {
  trigger: boolean;
  reason?: MiladyAutoSkipReason;
}

export interface MiladyAutoInput {
  text: string | undefined | null;
  senderId?: string | null;
  botUserId?: string | null;
  /** `false` keeps `!milady` and skips the automatic post. */
  enabled: boolean;
  /**
   * Seconds since this chat's last automatic post. `0` or less waits nothing.
   * Does not apply to an explicit `!milady`.
   */
  cooldownSec: number;
  /** Epoch ms of the last automatic post in this chat. Absent means there was none. */
  lastTriggerMs?: number;
  nowMs: number;
}

/** True when the text contains `milady` in any case, including inside a longer word. */
export function messageMentionsMilady(text: string | undefined | null): boolean {
  return typeof text === "string" && MILADY_MENTION_RE.test(text);
}

/**
 * True when the message is the `!milady` or `/milady` command in any case.
 * A count or extra words still count. Text that merely mentions the command
 * does not, because the parser only treats a leading bang or slash as a command.
 */
export function isMiladyCommandText(text: string | undefined | null): boolean {
  return parseCommand(text)?.name === "milady";
}

/**
 * Whether this inbound message should post the same still as bare `!milady`.
 * Pure: no clock, store, or model. The engine supplies the last post time.
 */
export function decideMiladyAuto(input: MiladyAutoInput): MiladyAutoDecision {
  if (isBotSelf(input.senderId, input.botUserId)) return { trigger: false, reason: "self" };
  if (isMiladyCommandText(input.text)) return { trigger: false, reason: "command" };
  if (!input.enabled) return { trigger: false, reason: "disabled" };
  if (!messageMentionsMilady(input.text)) return { trigger: false, reason: "no-match" };
  if (miladyAutoCoolingDown(input)) return { trigger: false, reason: "cooldown" };
  return { trigger: true };
}

function isBotSelf(senderId: string | undefined | null, botUserId: string | undefined | null): boolean {
  return Boolean(senderId && botUserId && senderId === botUserId);
}

function miladyAutoCoolingDown(input: MiladyAutoInput): boolean {
  if (!Number.isFinite(input.cooldownSec) || input.cooldownSec <= 0) return false;
  if (input.lastTriggerMs === undefined) return false;
  return input.nowMs - input.lastTriggerMs < input.cooldownSec * 1000;
}
