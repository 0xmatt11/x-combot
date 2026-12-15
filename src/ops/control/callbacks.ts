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

/**
 * Menu buttons encode their action. The id is not stored, so a restart or a
 * full callback table does not kill a menu. Confirm buttons stay random and
 * single-use because they must not be replayable.
 */
const OP_CODE: Record<string, string> = { nav: "n", do: "d", wait: "w", prompt: "p" };
const KEY_CODE: Record<string, string> = {
  screen: "s",
  id: "i",
  mode: "m",
  name: "a",
  back: "b",
  kind: "k",
  group: "g",
  user: "r",
  target: "t",
  which: "h",
  start: "x",
  end: "y",
  ref: "f",
  value: "v",
};
const CODE_OP = Object.fromEntries(Object.entries(OP_CODE).map(([key, code]) => [code, key]));
const CODE_KEY = Object.fromEntries(Object.entries(KEY_CODE).map(([key, code]) => [code, key]));
const SAFE_VALUE = /^[A-Za-z0-9_.-]+$/;
const DISPLAY_KEYS = new Set(["label", "targetLabel", "text"]);
const ENCODED = /^[ndwp](?:~[a-z]\.[A-Za-z0-9_.-]+)+$/;

export function encodeButton(op: string, args: Record<string, string>, userId: string): string | undefined {
  const direct = packButton(op, args, userId);
  if (direct) return direct;
  const reduced: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!DISPLAY_KEYS.has(key)) reduced[key] = value;
  }
  if (Object.keys(reduced).length === Object.keys(args).length) return undefined;
  return packButton(op, reduced, userId);
}

export function decodeButton(data: string): { op: string; args: Record<string, string>; userId: string } | undefined {
  if (data.length > 64 || !ENCODED.test(data)) return undefined;
  const pieces = data.split("~");
  const op = CODE_OP[pieces[0] ?? ""];
  if (!op) return undefined;
  const args: Record<string, string> = {};
  let userId = "";
  const seen = new Set<string>();
  for (const piece of pieces.slice(1)) {
    const dot = piece.indexOf(".");
    if (dot <= 0) return undefined;
    const code = piece.slice(0, dot);
    const value = piece.slice(dot + 1);
    if (seen.has(code) || !SAFE_VALUE.test(value)) return undefined;
    seen.add(code);
    if (code === "u") {
      userId = value;
      continue;
    }
    const key = CODE_KEY[code];
    if (!key) return undefined;
    args[key] = value;
  }
  if (!userId) return undefined;
  return { op, args, userId };
}

export function isCallbackData(data: string): boolean {
  return /^[a-f0-9]{16}$/.test(data) || decodeButton(data) !== undefined;
}

function packButton(op: string, args: Record<string, string>, userId: string): string | undefined {
  const opCode = OP_CODE[op];
  if (!opCode || !SAFE_VALUE.test(userId)) return undefined;
  const parts = [opCode];
  const keys = Object.keys(args)
    .filter((key) => args[key] !== "")
    .sort();
  for (const key of keys) {
    const code = KEY_CODE[key];
    const value = args[key] ?? "";
    if (!code || !SAFE_VALUE.test(value)) return undefined;
    parts.push(`${code}.${value}`);
  }
  parts.push(`u.${userId}`);
  const data = parts.join("~");
  if (data.length > 64 || !ENCODED.test(data)) return undefined;
  return data;
}

export function callbackAnswer(reason: "unknown" | "user" | "expired" | "expired-confirm"): string {
  if (reason === "expired-confirm") return "That confirmation expired.";
  if (reason === "expired") return "That button expired.";
  return "That button is not valid.";
}

export function staleMenuBanner(reason: "unknown" | "user" | "expired" | "expired-confirm"): string {
  if (reason === "expired-confirm") return "That confirmation expired. Here is a fresh menu.";
  if (reason === "expired") return "That button expired. Here is a fresh menu.";
  if (reason === "user") return "That button is not valid. Here is a fresh menu.";
  return "That menu is no longer active. Here is a fresh menu.";
}
