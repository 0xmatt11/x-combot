import type { LinkSignals } from "../types.js";

/** Canonical URL for a shared X post. */
export function archiveStatusUrl(id: string): string {
  return `https://x.com/i/status/${id.trim()}`;
}

const STATUS_URL =
  /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:i\/status\/|[A-Za-z0-9_]{1,15}\/status\/)(\d{1,20})(?:[/?#]|$)/i;

/**
 * URLs to keep for a shared post, link, or card.
 * A post id becomes `https://x.com/i/status/<id>`. Other http(s) links are kept.
 * A status permalink in another shape is not repeated next to the canonical one.
 */
export function archiveAttachmentUrls(signals: LinkSignals | undefined): string[] {
  if (!signals) return [];
  const statusIds: string[] = [];
  const seenIds = new Set<string>();
  const rememberId = (id: string | undefined) => {
    const trimmed = id?.trim();
    if (!trimmed || !/^\d{1,20}$/.test(trimmed) || seenIds.has(trimmed)) return;
    seenIds.add(trimmed);
    statusIds.push(trimmed);
  };
  for (const id of signals.statusIds) rememberId(id);
  const others: string[] = [];
  const seenUrls = new Set<string>();
  for (const raw of signals.urls) {
    const url = raw.trim();
    if (!url) continue;
    const status = STATUS_URL.exec(url);
    if (status?.[1]) {
      rememberId(status[1]);
      continue;
    }
    const key = url.toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    others.push(url);
  }
  return [...statusIds.map(archiveStatusUrl), ...others];
}

/** True when `text` already contains this URL, or the same status id in another host shape. */
export function archiveTextHasUrl(text: string, url: string): boolean {
  const body = text.toLowerCase();
  if (body.includes(url.toLowerCase())) return true;
  const id = STATUS_URL.exec(url)?.[1];
  if (!id) return false;
  return new RegExp(`(?:x|twitter)\\.com/(?:i/status/|[a-z0-9_]{1,15}/status/)${id}\\b`, "i").test(text);
}

/**
 * Caption plus any attachment URL that is not already in the text.
 * An empty caption becomes the URLs alone. No signals leaves the text unchanged.
 */
export function textWithArchiveAttachments(
  text: string | undefined,
  signals: LinkSignals | undefined,
): string {
  const body = text ?? "";
  const missing = archiveAttachmentUrls(signals).filter((url) => !archiveTextHasUrl(body, url));
  if (missing.length === 0) return body;
  const trimmed = body.trim();
  if (!trimmed) return missing.join("\n");
  return `${trimmed}\n${missing.join("\n")}`;
}

/**
 * Keep the stored caption. Add URL lines from a freshly decrypted copy when
 * they are not already stored. A blank stored row takes the decrypted text.
 */
export function mergeArchiveStoredText(stored: string, incoming: string): string {
  const current = stored ?? "";
  const next = (incoming ?? "").trim();
  if (!current.trim()) return next;
  if (!next) return current;
  const missing = next
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//i.test(line) && !archiveTextHasUrl(current, line));
  if (missing.length === 0) return current;
  return `${current.replace(/\s+$/, "")}\n${missing.join("\n")}`;
}
