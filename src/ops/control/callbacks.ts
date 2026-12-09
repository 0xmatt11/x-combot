import { randomBytes } from "node:crypto";

/**
 * Callback data is a random id. The action lives only in this process.
 * Telegram's 64-byte limit is why the command is not put in the button.
 */

export interface StoredAction {
  op: string;
  args: Record<string, string>;
}

export type CallbackRead =
  | { ok: true; op: string; args: Record<string, string> }
  | { ok: false; reason: "unknown" | "user" | "expired" | "expired-confirm" };

interface Row {
  userId: string;
  op: string;
  args: Record<string, string>;
  expiresAt: number;
  consume: boolean;
}

export class CallbackStore {
  private readonly rows = new Map<string, Row>();

  constructor(
    private readonly now: () => number,
    private readonly menuTtlMs = 30 * 60_000,
    private readonly confirmTtlMs = 60_000,
    private readonly random: () => string = () => randomBytes(8).toString("hex"),
  ) {}

  /** `confirm` buttons expire quickly and can be used once. */
  put(userId: string, action: StoredAction, confirm = false): string {
    this.prune();
    let id = this.random();
    while (this.rows.has(id) || !/^[a-f0-9]{16}$/.test(id)) id = this.random();
    this.rows.set(id, {
      userId,
      op: action.op,
      args: action.args,
      expiresAt: this.now() + (confirm ? this.confirmTtlMs : this.menuTtlMs),
      consume: confirm,
    });
    return id;
  }

  read(id: string, userId: string): CallbackRead {
    if (!/^[a-f0-9]{16}$/.test(id)) return { ok: false, reason: "unknown" };
    const row = this.rows.get(id);
    if (!row) return { ok: false, reason: "unknown" };
    if (row.userId !== userId) return { ok: false, reason: "user" };
    if (this.now() >= row.expiresAt) {
      const confirm = row.consume;
      this.rows.delete(id);
      return { ok: false, reason: confirm ? "expired-confirm" : "expired" };
    }
    if (row.consume) this.rows.delete(id);
    return { ok: true, op: row.op, args: { ...row.args } };
  }

  private prune(): void {
    const now = this.now();
    for (const [id, row] of this.rows) {
      if (row.expiresAt <= now) this.rows.delete(id);
    }
    if (this.rows.size <= 500) return;
    const extra = this.rows.size - 500;
    let dropped = 0;
    for (const id of this.rows.keys()) {
      this.rows.delete(id);
      dropped += 1;
      if (dropped >= extra) break;
    }
  }
}

export function callbackAnswer(reason: "unknown" | "user" | "expired" | "expired-confirm"): string {
  if (reason === "expired-confirm") return "That confirmation expired.";
  if (reason === "expired") return "That button expired. Open the menu again.";
  return "That button is not valid.";
}
