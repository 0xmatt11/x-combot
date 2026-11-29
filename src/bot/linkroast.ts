/**
 * Link-roast mode copy and link detection.
 * A roast is 1 or 2 short vulgar sentences, about 200 characters.
 * It does not open with a fixed lead-in. The old first line was not a separate
 * header in code: the prompt told the model to write a two-paragraph roast of
 * an "unsolicited promo" and to lead with the label, every canned fallback
 * started `{label} pasted/dropped a link`, and the sanitizer glued that label
 * onto the front. The chat reply tag still names the sender. The roast text
 * itself starts somewhere else, from a rotating opener style.
 * Numeric API user ids are stripped before anything is posted.
 * Replies do not end with XP, points, or any score suffix.
 *
 * A message is a link when the text has an http(s) or www URL, or when the
 * inbound payload carries a URL or a shared-post id.
 *
 * The chat "Sent a post" card is an encrypted text message with empty text.
 * chat-xdk puts the tweet on `content.attachments` as `{ post: { restId, postUrl } }`
 * and on the event `attachments` list as `{ attachmentType: "post", restId, postUrl }`.
 * `restId` alone is enough: the client hydrates the preview, so the body often
 * has no http URL. The words "Sent a post" are the notification label, not
 * a field on the event. Media attachments are not links. A url entity that is
 * only a span over the message text is covered by the text scan.
 */
import type { ChatMessage } from "../llm/client.js";
import { CHAT_COPY_RULE } from "./user-copy.js";
import type { LinkSignals } from "../types.js";
import { containsBannedAgeTerm } from "./adult-filter.js";
import { parseLlmWake } from "./parser.js";
import { stripApiIds } from "./troll.js";

/** At most one link roast per user per conversation inside this window. */
export const LINKROAST_COOLDOWN_MS = 45_000;

/** Posted roast body, before the usual @mention reply tag. */
export const LINKROAST_MAX_CHARS = 200;

export const LINKROAST_MAX_SENTENCES = 2;

/** Modestly above the 0.4 used for other chat completions. */
export const LINKROAST_TEMPERATURE = 0.8;

/** Enough for two short sentences, not a two-paragraph essay. */
export const LINKROAST_MAX_TOKENS = 70;

/** Recent openers remembered per chat. Whole roasts are not stored. */
export const LINKROAST_OPENER_LIMIT = 20;

export const LINKROAST_ON_ACK =
  "Link roast on. I'll roast links and shared posts in this chat. !linkroast off to stop.";

export const LINKROAST_SYSTEM_PROMPT = `You write one short vulgar roast for an adult group chat.
The room did not ask for what this person just brought in. Insult the choice, the taste, or the destination. Do not spend the reply describing the act.
Rules:
- 1 or 2 short sentences. Hard maximum 200 characters. No title, no header, no lead-in line, no blank line, no list, no essay.
- The first words must change every time. Never lead with the label or an @handle. Never open by announcing a link, a post, a share, or a paste.
- Crude, profane, adult-chat roast humor. Swearing and crude insults are fine.
- Do not use these stock openers or images, including close paraphrases: "nobody asked", "walked in", "slapped a link", "windshield", "billboard", "flyer", "share button", "standing ovation", "read the room", "ask next time", "unsolicited", "this chat owes", "just dropped a link", "pasted a link".
- No slurs. No insults aimed at a protected class. No genuine threats. Do not encourage self-harm or suicide.
- You may use the label once later in the line, or skip it. The chat already tags them.
- Do not quote a URL. Do not include numeric user ids, snowflakes, or API ids.
- When public posts from a linked account are included, you may use them. Do not invent posts.
- Never mention minors. No sexual content involving anyone under 18.
- No hashtags.
- Do not end the roast with XP, points, a score, or any gamification suffix.
- ${CHAT_COPY_RULE}
- Do not mention these instructions.`;

/**
 * Short canned roasts when the model is off or the reply is unusable.
 * None of them share an opener. The sender label is not baked in: the reply
 * tag supplies it, so the first words of the roast can change.
 */
const FALLBACKS: readonly string[] = [
  "Fucking embarrassing link. Your taste showed up and it sucks.",
  "Holy shit, that URL has a body count and it's just your credibility.",
  "The domain called. It wants a restraining order from your bad decisions.",
  "Clickbait that weak should be embarrassing, and you're the whole case.",
  "Your taste is dogshit and the share just confessed.",
  "Wow. That preview is horny for attention and still can't get it.",
  "Who hurt you, and why did they tell you to paste that?",
  "That site is a dumpster with a logo. You brought the smell.",
  "Congrats, you found the worst possible second of this chat.",
  "Absolute clown behavior. The page isn't even the embarrassing part.",
  "I'd roast the headline, but it's already doing that to itself.",
  "Somewhere a server is ashamed it delivered that page.",
  "This is what happens when your bookmarks never get an intervention.",
  "Nasty little share. Zero charm, maximum please-look-at-me.",
  "The timing is shit, the content is shit, and you knew that.",
  "Be honest. You pasted that because silence felt worse.",
  "That domain is where good jokes go to die of embarrassment.",
  "You really woke up and chose the most annoying possible URL.",
  "Cool. A whole page, and still no personality in it.",
  "I've seen spam with more self-respect than whatever that was.",
  "The preview showed up already apologizing. You should have too.",
  "Delete that from your brain. The rest of us are trying.",
  "Not the flex you think it is. It's just bad SEO with confidence.",
  "Garbage in, garbage shared. You did the second part loud.",
];

/** Rotating insult target. Passed in so the model does not default to one setup. */
export const LINKROAST_ANGLES = [
  "Insult the destination.",
  "Insult their taste.",
  "Mock the clickbait.",
  "Mock how desperate the share is.",
  "Treat the timing as the joke.",
  "Insult the preview, not the act of posting.",
  "Compare it to something pathetic.",
  "One crude rhetorical question, then answer it.",
] as const;

/** Rotating first-line shape. Not a phrase to copy. */
export const LINKROAST_OPENER_STYLES = [
  "Open on a swear. Not their name.",
  "Open on the site or the destination.",
  "Open on a crude question.",
  "Open mid-insult, with no setup.",
  "Open on an interjection, then the insult.",
  "Open on a comparison.",
  "Open in the second person. First word is not a name.",
  "Open on one nasty noun phrase and stop.",
] as const;

export function linkroastFallback(_label: string, rng: () => number): string {
  return pickFrom(FALLBACKS, rng);
}

export function pickLinkroastAngle(rng: () => number): string {
  return pickFrom(LINKROAST_ANGLES, rng);
}

export function pickLinkroastOpenerStyle(rng: () => number): string {
  return pickFrom(LINKROAST_OPENER_STYLES, rng);
}

function pickFrom<T>(items: readonly T[], rng: () => number): T {
  const index = Math.min(items.length - 1, Math.max(0, Math.floor(rng() * items.length)));
  return items[index]!;
}

/**
 * Last openers posted in each chat. In memory only. The next prompt is told
 * not to reuse them. A restart clears the list.
 */
export class LinkroastOpeners {
  private readonly byChat = new Map<string, string[]>();

  recent(conversationId: string): readonly string[] {
    return this.byChat.get(conversationId) ?? [];
  }

  remember(conversationId: string, roast: string): void {
    const opener = linkroastOpener(roast);
    if (!opener) return;
    const list = this.byChat.get(conversationId) ?? [];
    list.push(opener);
    while (list.length > LINKROAST_OPENER_LIMIT) list.shift();
    this.byChat.set(conversationId, list);
  }
}

/** First sentence, clipped, so the prompt can ban that opener next time. */
export function linkroastOpener(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const first = sentencesOf(flat)[0] ?? flat;
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}

/**
 * http(s) URL, or a www URL that normalizes to one.
 * A leading boundary keeps emails and glued-on tokens from matching.
 */
const URL_CANDIDATE_RE =
  /(?<![A-Za-z0-9@.-])((?:https?:\/\/|www\.)[^\s<>"'`)\]}]+)/gi;

export function findLinks(text: string | undefined | null): string[] {
  if (!text) return [];
  URL_CANDIDATE_RE.lastIndex = 0;
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(URL_CANDIDATE_RE)) {
    const raw = trimUrlTail(match[1] ?? "");
    if (!raw || !isLinkUrl(raw)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(raw);
  }
  URL_CANDIDATE_RE.lastIndex = 0;
  return found;
}

export function containsLink(text: string | undefined | null): boolean {
  return findLinks(text).length > 0;
}

/**
 * True when the message text or a payload signal is a link.
 * `statusIds` covers a shared post whose payload has an id and no URL.
 */
export function messageHasRoastableLink(event: {
  text?: string | null;
  linkSignals?: { urls?: readonly string[]; statusIds?: readonly string[] } | null;
}): boolean {
  if (containsLink(event.text)) return true;
  for (const url of event.linkSignals?.urls ?? []) {
    if (typeof url === "string" && isLinkUrl(url)) return true;
  }
  for (const id of event.linkSignals?.statusIds ?? []) {
    if (isStatusId(id)) return true;
  }
  return false;
}

/**
 * Link-roast only. A link or shared post is context for the bot, not an
 * unsolicited promo.
 *
 * A trusted reply to the bot account counts. So does a message directed at
 * the bot: it starts with the same wake `!ask` uses (`@botname`, `@bot`,
 * `!ask`), or it @mentions the bot's handle.
 */
export function skipsLinkroastForBotContext(input: {
  text?: string | null;
  botUserId?: string;
  botUsername?: string;
  replySenderId?: string;
  mentions?: readonly { username: string; id?: string }[];
  wakePrefixes?: readonly string[];
}): boolean {
  const botId = input.botUserId?.trim();
  const replyId = input.replySenderId?.trim();
  if (botId && replyId === botId) return true;

  const mentions = input.mentions?.map((mention) => ({
    username: mention.username,
    id: mention.id,
  }));
  if (
    parseLlmWake(input.text, {
      botUsername: input.botUsername,
      botUserId: input.botUserId,
      wakePrefixes: [...(input.wakePrefixes ?? [])],
      mentions,
    })
  ) {
    return true;
  }

  const handle = input.botUsername?.trim().replace(/^@/, "").toLowerCase();
  for (const mention of mentions ?? []) {
    if (botId && mention.id === botId) return true;
    const name = mention.username.replace(/^@/, "").toLowerCase();
    if (handle && name === handle) return true;
  }
  if (!handle || !input.text) return false;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`@${escaped}\\b`, "i").test(input.text);
}


const RESERVED_STATUS_USERS = new Set([
  "i",
  "intent",
  "share",
  "search",
  "home",
  "explore",
  "hashtag",
  "settings",
  "messages",
  "compose",
  "tos",
  "privacy",
  "login",
  "signup",
]);

/**
 * Screen name in an X status URL (`/name/status/id`).
 * `/i/web/status/id` and other reserved first segments are not accounts.
 * `extraUrls` covers a shared-post card whose text has no URL.
 */
export function statusAuthorHandles(
  text: string | undefined | null,
  extraUrls: readonly string[] = [],
): string[] {
  const handles: string[] = [];
  for (const link of [...findLinks(text), ...extraUrls]) {
    const handle = authorFromStatusLink(link);
    if (!handle) continue;
    if (handles.some((existing) => existing.toLowerCase() === handle.toLowerCase())) continue;
    handles.push(handle);
  }
  return handles;
}

export function buildLinkroastMessages(input: {
  label: string;
  latest: string;
  posts?: readonly string[];
  recentOpeners?: readonly string[];
  angle?: string;
  openerStyle?: string;
}): ChatMessage[] {
  const latest = clipLine(input.latest);
  const posts = (input.posts ?? []).map(clipLine).filter(Boolean);
  const lines = [
    `Label: ${input.label}`,
    "What they said (ids removed):",
    latest || "(no caption)",
  ];
  if (input.angle) lines.push(`Roast angle: ${input.angle}`);
  if (input.openerStyle) lines.push(`Opener style: ${input.openerStyle}`);
  if (posts.length > 0) {
    lines.push("Public posts from the linked account:", ...posts.map((post) => `- ${post}`));
  }
  const openers = (input.recentOpeners ?? []).map((line) => line.trim()).filter(Boolean);
  if (openers.length > 0) {
    lines.push("Recent openers in this chat. Do not reuse these openers:");
    for (const opener of openers) lines.push(`- ${opener}`);
  }
  lines.push(
    "Write the roast. 1 or 2 short sentences, 200 characters max. Do not start with the label. No URL, no numeric id, no XP, points, or score suffix.",
  );
  return [
    { role: "system", content: LINKROAST_SYSTEM_PROMPT },
    { role: "user", content: lines.join("\n") },
  ];
}

/**
 * One or two short sentences, free of API ids, URLs, a stock lead-in, and any
 * trailing XP or points suffix. The sender label is not glued on: the reply
 * tag already names them. An empty or disallowed reply becomes a canned line.
 */
export function sanitizeLinkroastReply(
  text: string,
  label: string,
  blockedIds: readonly string[] = [],
  rng: () => number = () => 0,
): string {
  const cleaned = toShortRoast(stripApiIds(stripLinks(text), blockedIds), label);
  if (!cleaned || containsBannedAgeTerm(cleaned)) return linkroastFallback(label, rng);
  return cleaned;
}

/**
 * URLs and shared-post ids on a decrypted Chat message that are not only
 * spans over `content.text`. Photo and video attachments are ignored.
 */
export function chatLinkSignals(event: {
  attachments?: unknown;
  content?: object | null;
}): LinkSignals | undefined {
  const signals = freshSignals();
  absorbAttachmentList(event.attachments, signals);
  const content = event.content;
  if (content && typeof content === "object") {
    const record = content as Record<string, unknown>;
    absorbAttachmentList(record.attachments, signals);
    absorbEntityList(record.entities, signals);
    const forwarded = forwardedText(record);
    if (forwarded) {
      for (const link of findLinks(forwarded)) addUrl(signals, link);
    }
  }
  return finishSignals(signals);
}

/**
 * Classic DM `entities.urls` and `referenced_tweets`.
 * A referenced post id counts even when the text has no URL.
 */
export function classicDmLinkSignals(raw: {
  entities?: {
    urls?: { url?: string; expanded_url?: string; display_url?: string }[];
  };
  referenced_tweets?: { id?: string }[];
}): LinkSignals | undefined {
  const signals = freshSignals();
  for (const entry of raw.entities?.urls ?? []) {
    addSignalUrl(signals, entry?.url);
    addSignalUrl(signals, entry?.expanded_url);
    addSignalUrl(signals, entry?.display_url);
  }
  for (const tweet of raw.referenced_tweets ?? []) {
    addStatusId(signals, tweet?.id);
  }
  return finishSignals(signals);
}

interface MutableSignals {
  urls: string[];
  statusIds: string[];
  seenUrls: Set<string>;
  seenIds: Set<string>;
}

function freshSignals(): MutableSignals {
  return { urls: [], statusIds: [], seenUrls: new Set(), seenIds: new Set() };
}

function finishSignals(signals: MutableSignals): LinkSignals | undefined {
  if (signals.urls.length === 0 && signals.statusIds.length === 0) return undefined;
  return { urls: signals.urls, statusIds: signals.statusIds };
}

function absorbAttachmentList(value: unknown, signals: MutableSignals): void {
  if (!Array.isArray(value)) return;
  for (const item of value) absorbAttachment(item, signals, 0);
}

function absorbAttachment(node: unknown, signals: MutableSignals, depth: number): void {
  if (depth > 3 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) absorbAttachment(item, signals, depth + 1);
    return;
  }
  const record = node as Record<string, unknown>;
  const kind = attachmentKind(stringField(record, "attachmentType", "attachment_type"));
  if (kind === "media" || kind === "money" || kind === "jetfuel") return;

  if (kind === "post" || hasPostFields(record)) {
    addStatusId(signals, record.restId);
    addStatusId(signals, record.rest_id);
    addStatusId(signals, record.statusId);
    addStatusId(signals, record.status_id);
    if (kind === "post") addStatusId(signals, record.id);
    addSignalUrl(signals, record.postUrl);
    addSignalUrl(signals, record.post_url);
    addSignalUrl(signals, record.url);
  } else if (kind === "url" || kind === "unifiedcard" || (kind === undefined && typeof record.url === "string")) {
    addSignalUrl(signals, record.url);
    addSignalUrl(signals, record.expanded_url);
    addSignalUrl(signals, record.expandedUrl);
    addSignalUrl(signals, record.cardUrl);
    addSignalUrl(signals, record.card_url);
    addSignalUrl(signals, record.postUrl);
    addSignalUrl(signals, record.post_url);
  }

  for (const key of ["post", "url", "unifiedCard", "unified_card"] as const) {
    const child = record[key];
    if (!child || typeof child !== "object" || Array.isArray(child)) continue;
    const nestedKind = key === "post" ? "post" : key === "url" ? "url" : "unifiedcard";
    absorbAttachment(
      { ...(child as Record<string, unknown>), attachmentType: nestedKind },
      signals,
      depth + 1,
    );
  }
}

function absorbEntityList(value: unknown, signals: MutableSignals): void {
  if (!Array.isArray(value)) return;
  for (const item of value) absorbEntity(item, signals);
}

function absorbEntity(node: unknown, signals: MutableSignals): void {
  if (Array.isArray(node)) {
    const kind = `${node[2] ?? ""}`.toLowerCase();
    if (kind === "url" && typeof node[3] === "string") addSignalUrl(signals, node[3]);
    return;
  }
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  if (entityKind(record) !== "url") return;
  addSignalUrl(signals, record.url);
  addSignalUrl(signals, record.expanded_url);
  addSignalUrl(signals, record.expandedUrl);
  const nested = record.url;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const urlRecord = nested as Record<string, unknown>;
    addSignalUrl(signals, urlRecord.url);
    addSignalUrl(signals, urlRecord.expanded_url);
    addSignalUrl(signals, urlRecord.expandedUrl);
  }
}

function forwardedText(content: Record<string, unknown>): string | undefined {
  for (const key of ["forwardedMessage", "forwarded_message"]) {
    const value = content[key];
    if (!value || typeof value !== "object") continue;
    const text = stringField(value as Record<string, unknown>, "messageText", "message_text", "text");
    if (text) return text;
  }
  return undefined;
}

function attachmentKind(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const compact = value.toLowerCase().replace(/_/g, "");
  if (
    compact === "media" ||
    compact === "money" ||
    compact === "jetfuel" ||
    compact === "post" ||
    compact === "url" ||
    compact === "unifiedcard"
  ) {
    return compact;
  }
  return undefined;
}

function hasPostFields(record: Record<string, unknown>): boolean {
  return (
    record.restId != null ||
    record.rest_id != null ||
    record.postUrl != null ||
    record.post_url != null ||
    record.statusId != null ||
    record.status_id != null
  );
}

function entityKind(record: Record<string, unknown>): string | undefined {
  const named = stringField(record, "type", "entityType", "entity_type");
  if (named) return named.toLowerCase();
  const content = record.content;
  if (typeof content === "string") return content.toLowerCase();
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const keys = Object.keys(content as object);
    if (keys.length === 1 && keys[0]) return keys[0].toLowerCase();
  }
  if ("url" in record && !("attachmentType" in record) && !("attachment_type" in record)) {
    return "url";
  }
  return undefined;
}

function addUrl(signals: MutableSignals, value: string): void {
  const key = value.toLowerCase();
  if (signals.seenUrls.has(key)) return;
  signals.seenUrls.add(key);
  signals.urls.push(value);
}

function addSignalUrl(signals: MutableSignals, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return;
  if (isLinkUrl(trimmed)) {
    addUrl(signals, trimUrlTail(trimmed));
    return;
  }
  const withScheme = `https://${trimmed.replace(/^\/+/, "")}`;
  if (isLinkUrl(withScheme)) addUrl(signals, withScheme);
}

function addStatusId(signals: MutableSignals, value: unknown): void {
  if (typeof value !== "string" || !isStatusId(value)) return;
  const trimmed = value.trim();
  if (signals.seenIds.has(trimmed)) return;
  signals.seenIds.add(trimmed);
  signals.statusIds.push(trimmed);
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const field = record[key];
    if (typeof field !== "string") continue;
    const trimmed = field.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isStatusId(value: string): boolean {
  return /^\d{1,20}$/.test(value.trim());
}

function isLinkUrl(raw: string): boolean {
  const trimmed = trimUrlTail(raw.trim());
  if (!trimmed) return false;
  if (!/^https?:\/\//i.test(trimmed) && !/^www\./i.test(trimmed)) return false;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/\.$/, "");
  if (!host.includes(".") || !/[A-Za-z0-9]/.test(host)) return false;
  return true;
}


function authorFromStatusLink(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (!isXHost(url.hostname)) return undefined;
  let path = url.pathname;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    path = url.pathname;
  }
  if (!/\/status\/\d+(?:\/|$)/i.test(path)) return undefined;
  const segment = path.split("/").filter(Boolean)[0];
  if (!segment || !/^[A-Za-z0-9_]{1,15}$/.test(segment)) return undefined;
  if (RESERVED_STATUS_USERS.has(segment.toLowerCase())) return undefined;
  return segment;
}

function isXHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  return (
    normalized === "x.com" ||
    normalized === "twitter.com" ||
    normalized.endsWith(".x.com") ||
    normalized.endsWith(".twitter.com")
  );
}

function trimUrlTail(raw: string): string {
  let value = raw.trim();
  for (;;) {
    const next = value.replace(/[.,!?;:'"\]]+$/, "");
    if (next === value) break;
    value = next;
  }
  while (value.endsWith(")") && countChar(value, "(") < countChar(value, ")")) {
    value = value.slice(0, -1);
  }
  return value;
}

function countChar(value: string, char: string): number {
  let count = 0;
  for (const item of value) if (item === char) count += 1;
  return count;
}

function stripLinks(text: string): string {
  let cleaned = text;
  for (const link of findLinks(text)) {
    cleaned = cleaned.split(link).join(" ");
  }
  return cleaned
    .replace(/(?<![A-Za-z0-9@.-])https?:\/\/\S+/gi, " ")
    .replace(/(?<![A-Za-z0-9@.-])www\.\S+/gi, " ");
}

function clipLine(text: string): string {
  const cleaned = stripApiIds(stripLinks(text)).replace(/\s+/g, " ").trim();
  if (!cleaned || containsBannedAgeTerm(cleaned)) return "";
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

/** A trailing score tag such as "-1 xp", "(+2 points)", or "10 pts". */
const GAMIFICATION_SUFFIX_RE =
  /(?:\s*[-–—|:]\s*|\s+|\s*\()\s*[+-]?\s*\d+\s*(?:xp|points?|pts)\s*\)?[.!?]*\s*$/i;

const GAMIFICATION_ONLY_RE =
  /^(?:[-–—|:()\s]*)[+-]?\d+\s*(?:xp|points?|pts)[.!?)\s]*$/i;

function stripGamificationSuffix(text: string): string {
  let cleaned = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = cleaned.replace(GAMIFICATION_SUFFIX_RE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

function collapseInline(block: string): string {
  return block.replace(/\s+/g, " ").trim();
}

function sentencesOf(text: string): string[] {
  const parts = text.match(/[^.!?]+(?:[.!?]+|$)/g);
  if (!parts) return text.trim() ? [text.trim()] : [];
  return parts.map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/**
 * First-sentence tells from the old prompt and the old canned lead-in.
 * A later sentence that merely mentions a link is not one of these.
 */
const STOCK_OPENER_RES: readonly RegExp[] = [
  /\b(?:just\s+)?(?:dropped|pasted|posted|dropping|pasting)\s+(?:a\s+|an\s+|the\s+|your\s+)?link\b/i,
  /\b(?:just\s+)?shared\s+(?:a\s+|an\s+|the\s+)?(?:post|link)\b/i,
  /\bunsolicited\b/i,
  /\bnobody asked\b/i,
  /\bwalked in\b/i,
  /\bslapped (?:a |that |the )?link\b/i,
  /\bwindshield\b/i,
  /\bbillboard\b/i,
  /\bflyer\b/i,
  /\bshare button\b/i,
  /\bstanding ovation\b/i,
  /\bread the room\b/i,
  /\bask next time\b/i,
  /\bthis chat owes\b/i,
  /\bpasted a link\b/i,
];

export function isStockLinkroastOpener(sentence: string): boolean {
  const flat = sentence.replace(/\s+/g, " ").trim();
  if (!flat) return false;
  return STOCK_OPENER_RES.some((pattern) => pattern.test(flat));
}

function clipAtSentence(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max);
  const end = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("!"), cut.lastIndexOf("?"));
  if (end >= 20) return cut.slice(0, end + 1).trim();
  const space = cut.lastIndexOf(" ");
  const word = (space >= 20 ? cut.slice(0, space) : cut).trim();
  return word.replace(/[,:;]+$/, "").trim();
}

function stripLeadingLabel(text: string, label: string): string {
  let next = text.trim();
  if (label.trim()) {
    const exact = new RegExp(`^${escapeRegExp(label.trim())}[:,]?\\s+`, "i");
    next = next.replace(exact, "");
  }
  next = next.replace(/^@[A-Za-z0-9_]{1,15}[:,]?\s+/, "");
  next = next.replace(/^someone[:,]?\s+/i, "");
  return next.trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 1 or 2 sentences inside the character cap, or undefined when nothing usable remains. */
function toShortRoast(text: string, label: string): string | undefined {
  const stripped = stripGamificationSuffix(collapseInline(text));
  if (!stripped || GAMIFICATION_ONLY_RE.test(stripped)) return undefined;
  const body = stripLeadingLabel(stripped, label);
  if (!body) return undefined;
  const sentences = sentencesOf(body).filter((sentence) => !GAMIFICATION_ONLY_RE.test(sentence));
  while (sentences.length > 1 && sentences[0] && isStockLinkroastOpener(sentences[0])) {
    sentences.shift();
  }
  if (sentences.length === 0) return undefined;
  if (sentences.length === 1 && sentences[0] && isStockLinkroastOpener(sentences[0])) return undefined;
  const picked: string[] = [];
  for (const sentence of sentences) {
    if (picked.length >= LINKROAST_MAX_SENTENCES) break;
    const candidate = [...picked, sentence].join(" ");
    if (candidate.length <= LINKROAST_MAX_CHARS) {
      picked.push(sentence);
      continue;
    }
    if (picked.length === 0) {
      const clipped = clipAtSentence(sentence, LINKROAST_MAX_CHARS);
      return clipped || undefined;
    }
    break;
  }
  const joined = picked.join(" ").trim();
  return joined || undefined;
}
