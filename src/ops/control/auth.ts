/**
 * Only private chats from the numeric allowlist are operated.
 * Anyone else in a private chat gets one refusal. Groups are ignored, so the panel is never posted there.
 */

export const REFUSAL_TEXT = "This bot is private. If you reached it by mistake, you can ignore this message.";

export type GateDecision = "allow" | "refuse" | "ignore" | "slow";

export function gateIncoming(input: {
  userId: string;
  chatId: string;
  chatType: string;
  allowed: ReadonlySet<string>;
  refused: boolean;
  rateOk: boolean;
}): GateDecision {
  const privateChat = input.chatType === "private" && input.chatId === input.userId;
  if (!input.allowed.has(input.userId)) {
    if (!privateChat) return "ignore";
    if (input.refused) return "ignore";
    return "refuse";
  }
  if (!privateChat) return "ignore";
  if (!input.rateOk) return "slow";
  return "allow";
}

/** One sliding window. The panel tells the owner to slow down once per window. */
export class RateWindow {
  private readonly hits = new Map<string, number[]>();
  private readonly told = new Map<string, number>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  ok(id: string, now: number): boolean {
    const recent = (this.hits.get(id) ?? []).filter((stamp) => now - stamp < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(id, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(id, recent);
    return true;
  }

  /** True the first time this window should produce a slow-down reply. */
  noteSlow(id: string, now: number): boolean {
    const last = this.told.get(id);
    if (last !== undefined && now - last < this.windowMs) return false;
    this.told.set(id, now);
    return true;
  }
}
