/**
 * Hide tokens and long numeric ids before a line is shown on the console,
 * written into the status file, or sent to an alerts channel.
 * Message search in a group does not use this: those lines are already in that chat.
 */

const LONG_DIGITS = /\b\d{6,}\b/g;
const BEARER = /Bearer\s+\S+/gi;
const BOT_TOKEN = /\bbot\d+:[A-Za-z0-9_-]+\b/gi;
const ASSIGNED =
  /\b(token|secret|password|api_key|authorization)\s*[:=]\s*\S+/gi;
const LONG_TOKEN = /\b[A-Za-z0-9+/_=-]{32,}\b/g;

export function redactLine(line: string): string {
  return line
    .replace(BEARER, "Bearer [redacted]")
    .replace(BOT_TOKEN, "[redacted]")
    .replace(ASSIGNED, "$1=[redacted]")
    .replace(LONG_TOKEN, "[redacted]")
    .replace(LONG_DIGITS, "…");
}

/** Last 4 characters only, so a console photo is not a full id list. */
export function maskGroup(id: string): string {
  const tail = id.trim().slice(-4);
  return tail ? `group ${tail}` : "group";
}

export function displayHandle(username: string | undefined): string {
  const name = username?.replace(/^@/, "").trim();
  if (name && /^[A-Za-z0-9_]{1,15}$/.test(name) && !/^\d+$/.test(name)) return `@${name}`;
  return "member";
}
