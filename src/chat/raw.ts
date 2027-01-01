import type { RawChatEvent, RawChatEventsPage } from "./http.js";

const SNOWFLAKE_ID = /^\d+$/;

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

/** Newest listed event that still has an id. Deleted watermarks are not on this page. */
export function newestExistingRawId(pages: RawChatEventsPage[]): string | undefined {
  for (const page of pages) {
    const id = newestRawId(page);
    if (id) return id;
  }
  return undefined;
}

export function parseSnowflakeId(value: string | undefined): bigint | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !SNOWFLAKE_ID.test(trimmed)) return undefined;
  try {
    return BigInt(trimmed);
  } catch {
    return undefined;
  }
}

function eventSnowflake(raw: RawChatEvent): bigint | undefined {
  return parseSnowflakeId(raw.sequence_id) ?? parseSnowflakeId(raw.id);
}

/**
 * True when this listed event is the watermark, or a snowflake/sequence id
 * at or older than a numeric watermark. A deleted watermark is missing from
 * the page; an older surviving id still marks the boundary.
 */
export function rawEventAtOrBeforeWatermark(raw: RawChatEvent, watermarkId: string): boolean {
  if (!watermarkId || watermarkId === "empty") return false;
  if (raw.id === watermarkId || raw.sequence_id === watermarkId) return true;
  const eventId = eventSnowflake(raw);
  const mark = parseSnowflakeId(watermarkId);
  if (eventId === undefined || mark === undefined) return false;
  return eventId <= mark;
}

export function pageReachesWatermark(page: RawChatEventsPage, watermarkId: string): boolean {
  if (watermarkId === "empty") return true;
  return (page.data ?? []).some((event) => rawEventAtOrBeforeWatermark(event, watermarkId));
}

export function pagesReachWatermark(pages: RawChatEventsPage[], watermarkId: string): boolean {
  if (watermarkId === "empty") return true;
  return pages.some((page) => pageReachesWatermark(page, watermarkId));
}

/**
 * True when this window is safe to interpret: the watermark or an older
 * snowflake is present, or every listed snowflake is newer than a numeric
 * watermark that has fallen off the retained history.
 */
export function pagesResolveWatermark(pages: RawChatEventsPage[], watermarkId: string): boolean {
  if (watermarkId === "empty") return true;
  if (pagesReachWatermark(pages, watermarkId)) return true;
  const mark = parseSnowflakeId(watermarkId);
  if (mark === undefined) return false;
  const listed = pages.flatMap((page) => page.data ?? []).filter((raw) => raw.id);
  if (listed.length === 0) return true;
  return listed.every((raw) => {
    const id = eventSnowflake(raw);
    return id !== undefined && id > mark;
  });
}

export function pagesContainExactWatermark(
  pages: RawChatEventsPage[],
  watermarkId: string,
): boolean {
  if (watermarkId === "empty") return true;
  return pages.some((page) =>
    (page.data ?? []).some((event) => event.id === watermarkId || event.sequence_id === watermarkId),
  );
}

/**
 * Events strictly newer than `watermarkId`, in API order (newest first).
 * An `"empty"` watermark means the conversation had no events at seed time,
 * so every id on the page is new. `undefined` means "not seeded yet" and
 * returns nothing — the poller records a cursor without replaying history.
 *
 * Numeric snowflake/sequence ids are compared with BigInt, so a deleted
 * watermark still stops at the first surviving event that is at or older
 * than that id. If the watermark cannot be located and no older event is
 * in the fetched window, nothing is treated as new.
 */
export function rawEventsAfterWatermark(
  pages: RawChatEventsPage[],
  watermarkId: string | undefined,
): RawChatEvent[] {
  if (watermarkId === undefined) return [];
  const stopAt = watermarkId === "empty" ? undefined : watermarkId;
  const newer: RawChatEvent[] = [];
  let reached = stopAt === undefined;
  for (const page of pages) {
    for (const raw of page.data ?? []) {
      if (!raw.id) continue;
      if (stopAt && rawEventAtOrBeforeWatermark(raw, stopAt)) {
        reached = true;
        break;
      }
      newer.push(raw);
    }
    if (reached) break;
  }
  if (!reached) {
    const mark = parseSnowflakeId(watermarkId);
    if (
      mark !== undefined &&
      newer.length > 0 &&
      newer.every((raw) => {
        const id = eventSnowflake(raw);
        return id !== undefined && id > mark;
      })
    ) {
      return newer;
    }
    return [];
  }
  return newer;
}

/**
 * Cursor to store after a poll. Walk oldest-first and stop at the first
 * ciphertext that did not decrypt, so a later success cannot skip a failure
 * permanently. Returns undefined when the cursor does not move.
 * The stored id is always one that was present in `newerNewestFirst`.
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

function firstString(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}
