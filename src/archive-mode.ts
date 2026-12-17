/**
 * Archive-only mode records encrypted Chat into the local SQLite file.
 * It does not send, delete, upload, register keys, or create subscriptions.
 * The OAuth token endpoint stays allowed so a refresh can keep the read token alive.
 */

export const ARCHIVE_ONLY_LOG_LINE = "Archive-only mode: X writes are blocked.";

const OAUTH_TOKEN_PATH = "/2/oauth2/token";
const OAUTH_TOKEN_HOST = "api.x.com";

export function archiveOnlyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.ARCHIVE_ONLY?.trim().toLowerCase();
  if (!value) return false;
  if (value === "1" || value === "true" || value === "yes") return true;
  if (value === "0" || value === "false" || value === "no") return false;
  throw new Error("ARCHIVE_ONLY must be true or false");
}

/** POST /2/oauth2/token on api.x.com. Other hosts and other paths are writes. */
export function isOAuthTokenRequest(target: string): boolean {
  try {
    const absolute = target.startsWith("http://") || target.startsWith("https://");
    const url = absolute ? new URL(target) : new URL(target, `https://${OAUTH_TOKEN_HOST}`);
    return url.host === OAUTH_TOKEN_HOST && url.pathname === OAUTH_TOKEN_PATH;
  } catch {
    return false;
  }
}

/**
 * Call before any X network I/O. GET is allowed. The only POST is the OAuth
 * token endpoint used by `src/oauth.ts` and `src/x/token-file.ts`.
 */
export function assertArchiveWriteAllowed(method: string | undefined, target: string): void {
  if (!archiveOnlyEnabled()) return;
  const verb = (method ?? "GET").toUpperCase();
  if (verb === "GET" || verb === "HEAD") return;
  if (verb === "POST" && isOAuthTokenRequest(target)) return;
  throw new Error(`${ARCHIVE_ONLY_LOG_LINE} Refused ${verb}.`);
}

/** Unset BOT_USER_ID means the process is whichever account the token belongs to. */
export function resolveActingUserId(
  configured: string | undefined,
  authenticatedId: string,
): string {
  const set = configured?.trim();
  return set ? set : authenticatedId;
}

export function refuseArchiveOnlyScript(script: "chat:register" | "chat:rotate"): void {
  if (!archiveOnlyEnabled()) return;
  throw new Error(
    `${script} is refused because ARCHIVE_ONLY=true. ${ARCHIVE_ONLY_LOG_LINE}`,
  );
}

/** The link refill writes stored text and only runs on an archive-only process. */
export function requireArchiveOnlyScript(script: string): void {
  if (archiveOnlyEnabled()) return;
  throw new Error(`${script} only runs when ARCHIVE_ONLY=true.`);
}

export interface ArchiveRuntime {
  archiveOnly: boolean;
  /** Create chat.received. Forced off in archive-only mode. */
  activitySubscribe: boolean;
  commands: boolean;
  games: boolean;
  welcomes: boolean;
  welcomeCatchup: boolean;
  llmReplies: boolean;
  moderation: boolean;
  ownerBackOnlineDm: boolean;
  releaseAnnouncements: boolean;
  opsDigests: boolean;
  telegramControl: boolean;
  telegramAlerts: boolean;
  historyRecording: boolean;
  historyBackfill: boolean;
  mediaBackfill: boolean;
  /** Ignore CHAT_MEDIA_BACKUP_MAX_BYTES and keep every attachment. */
  keepAllMedia: boolean;
  conversationDiscovery: boolean;
}

/**
 * What startup is allowed to run.
 * History, backfill, media backfill, and inbox discovery follow their own switches.
 * Archive-only mode does not turn those off. It turns the interactive loops off.
 */
export function archiveRuntime(input: {
  archiveOnly: boolean;
  activitySubscribe: boolean;
  historyEnabled: boolean;
  mediaBackupEnabled: boolean;
  mediaBackfillEnabled: boolean;
}): ArchiveRuntime {
  const historyRecording = input.archiveOnly ? true : input.historyEnabled;
  const historyBackfill = historyRecording;
  const mediaBackfill = input.archiveOnly
    ? true
    : input.historyEnabled && input.mediaBackupEnabled && input.mediaBackfillEnabled;
  if (!input.archiveOnly) {
    return {
      archiveOnly: false,
      activitySubscribe: input.activitySubscribe,
      commands: true,
      games: true,
      welcomes: true,
      welcomeCatchup: true,
      llmReplies: true,
      moderation: true,
      ownerBackOnlineDm: true,
      releaseAnnouncements: true,
      opsDigests: true,
      telegramControl: true,
      telegramAlerts: true,
      historyRecording,
      historyBackfill,
      mediaBackfill,
      keepAllMedia: false,
      conversationDiscovery: true,
    };
  }
  return {
    archiveOnly: true,
    activitySubscribe: false,
    commands: false,
    games: false,
    welcomes: false,
    welcomeCatchup: false,
    llmReplies: false,
    moderation: false,
    ownerBackOnlineDm: false,
    releaseAnnouncements: false,
    opsDigests: false,
    telegramControl: false,
    telegramAlerts: false,
    historyRecording,
    historyBackfill,
    mediaBackfill,
    keepAllMedia: true,
    conversationDiscovery: true,
  };
}
