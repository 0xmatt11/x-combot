const DISCORD_MARKDOWN = /([\\*_~`|>\[\]()])/g;
const DISCORD_MESSAGE_LIMIT = 2000;
const X_MESSAGE_CHUNK = 3500;

/** Discord posts from the bridge parse no mentions. */
export const DISCORD_ALLOWED_MENTIONS = { parse: [] as const };

/** Escape Discord markdown so X text is shown literally. */
export function escapeDiscordMarkdown(text: string): string {
  return text.replace(DISCORD_MARKDOWN, "\\$1");
}

/**
 * Neutralize Discord pings. Combined with allowedMentions: { parse: [] },
 * this keeps @everyone / @here / role / user tokens from notifying anyone.
 */
export function neutralizeDiscordMentions(text: string): string {
  return text
    .replace(/@(everyone|here)/gi, "@\u200b$1")
    .replace(/<@!?(\d+)>/g, "<@\u200b$1>")
    .replace(/<@&(\d+)>/g, "<@&\u200b$1>")
    .replace(/<#(\d+)>/g, "<#\u200b$1>");
}

export function sanitizeDiscordOutbound(text: string): string {
  return neutralizeDiscordMentions(escapeDiscordMarkdown(text));
}

export function xHandleLabel(handle: string | undefined): string {
  const trimmed = (handle ?? "").trim().replace(/^@+/, "");
  if (!trimmed || trimmed === "someone") return "someone";
  return `@${trimmed}`;
}

/** X → Discord line. Handle and body are escaped; the bold markers are ours. */
export function formatXToDiscord(handle: string | undefined, text: string | undefined): string {
  const label = sanitizeDiscordOutbound(xHandleLabel(handle));
  const body = sanitizeDiscordOutbound((text ?? "").trim());
  if (!body) return `**${label} (X):**`;
  return `**${label} (X):** ${body}`;
}

export function formatXToDiscordWebhookBody(text: string | undefined): string {
  return sanitizeDiscordOutbound((text ?? "").trim());
}

export function webhookUsername(handle: string | undefined): string {
  const label = xHandleLabel(handle).replace(/^@/, "");
  const name = `${label} (X)`.slice(0, 80);
  return name.length >= 2 ? name : "X Chat";
}

export function tooBigMarker(filename: string | undefined, bytes: number, limit: number): string {
  const name = filename?.trim() || "attachment";
  return `[attachment too large for Discord: ${name} (${bytes} bytes, limit ${limit})]`;
}

export function missingMediaMarker(kind: string | undefined): string {
  const label = kind?.trim() || "attachment";
  return `[${label} could not be forwarded]`;
}

/** Discord → X line. */
export function formatDiscordToX(displayName: string | undefined, text: string | undefined): string {
  const name = (displayName ?? "").trim() || "someone";
  const body = (text ?? "").trim();
  if (!body) return `[Discord] ${name}:`;
  return `[Discord] ${name}: ${body}`;
}

export function splitDiscordMessages(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  return splitChunks(text, limit);
}

/** Files-only posts still need one Discord send even when the text is empty. */
export function discordOutboundChunks(text: string, hasFiles: boolean, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const chunks = splitDiscordMessages(text, limit);
  if (chunks.length === 0 && hasFiles) return [""];
  return chunks;
}

export function splitXMessages(text: string, limit = X_MESSAGE_CHUNK): string[] {
  return splitChunks(text, limit);
}

function splitChunks(text: string, limit: number): string[] {
  const trimmed = text.trimEnd();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];
  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit / 2)) cut = rest.lastIndexOf(" ", limit);
    if (cut < Math.floor(limit / 2)) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function discordDisplayName(input: {
  nick?: string | null;
  globalName?: string | null;
  username?: string | null;
}): string {
  const nick = input.nick?.trim();
  if (nick) return nick;
  const globalName = input.globalName?.trim();
  if (globalName) return globalName;
  const username = input.username?.trim();
  if (username) return username;
  return "someone";
}
