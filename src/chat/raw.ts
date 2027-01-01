import type { RawChatEvent, RawChatEventsPage } from "./http.js";

/**
 * Fill `id` from `sequence_id` when a payload omits `id`, and derive `created_at`
 * from a millisecond timestamp when `created_at` is absent. The Chat events list
 * returns `id` and `created_at`; it does not accept `created_at_msec`.
 */
export function normalizeRawChatEvent(raw: RawChatEvent): RawChatEvent {
  const id = firstString(raw.id, raw.sequence_id);
  let createdAt = raw.created_at;
  if (!createdAt && raw.created_at_msec != null && raw.created_at_msec !== "") {
    const ms = Number(raw.created_at_msec);
    if (Number.isFinite(ms)) createdAt = new Date(ms).toISOString();
  }
  return {
    ...raw,
    id,
    created_at: createdAt,
  };
}

export function normalizeChatPage(page: RawChatEventsPage): RawChatEventsPage {
  return {
    ...page,
    data: (page.data ?? []).map((raw) => normalizeRawChatEvent(raw)),
  };
}

export function newestRawId(page: RawChatEventsPage | undefined): string | undefined {
  for (const raw of page?.data ?? []) {
    if (raw.id) return raw.id;
  }
  return undefined;
}

/**
 * Events strictly newer than `watermarkId`, in API order (newest first).
 * An `"empty"` watermark means the conversation had no events at seed time,
 * so every id on the page is new. `undefined` means "not seeded yet" and
 * returns nothing — the poller records a cursor without replaying history.
 */
export function rawEventsAfterWatermark(
  pages: RawChatEventsPage[],
  watermarkId: string | undefined,
): RawChatEvent[] {
  if (watermarkId === undefined) return [];
  const stopAt = watermarkId === "empty" ? undefined : watermarkId;
  const newer: RawChatEvent[] = [];
  for (const page of pages) {
    let reached = false;
    for (const raw of page.data ?? []) {
      if (!raw.id) continue;
      if (stopAt && (raw.id === stopAt || raw.sequence_id === stopAt)) {
        reached = true;
        break;
      }
      newer.push(raw);
    }
    if (reached) break;
  }
  return newer;
}

/**
 * Cursor to store after a poll. Walk oldest-first and stop at the first
 * ciphertext that did not decrypt, so a later success cannot skip a failure
 * permanently. Returns undefined when the cursor does not move.
 */
export function nextWatermarkId(
  newerNewestFirst: RawChatEvent[],
  decryptedIds: ReadonlySet<string>,
  current: string,
): string | undefined {
  let cursor = current;
  for (const raw of [...newerNewestFirst].reverse()) {
    if (!raw.id) continue;
    if (raw.encoded_event && !decryptedIds.has(raw.id)) break;
    cursor = raw.id;
  }
  return cursor !== current ? cursor : undefined;
}

/** Events on the newest page that are newer than the stored watermark. */
export function newerOnNewestPage(
  page: RawChatEventsPage | undefined,
  watermarkId: string,
): RawChatEvent[] {
  if (!page) return [];
  const ids = (page.data ?? []).map((event) => event.id).filter((id): id is string => Boolean(id));
  const onPage = watermarkId === "empty" || ids.includes(watermarkId);
  return rawEventsAfterWatermark([page], onPage ? watermarkId : "empty");
}

function firstString(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}
