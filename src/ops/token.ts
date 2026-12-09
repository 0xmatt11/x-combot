/** User access tokens from X last about two hours. Age is that estimate, not a stored issue time. */
export const USER_TOKEN_LIFETIME_MS = 2 * 60 * 60 * 1000;
/** Refresh runs when the access token expires within this skew. Matches the live client. */
export const TOKEN_REFRESH_SKEW_MS = 60_000;

export interface TokenClock {
  ageMs?: number;
  refreshInMs?: number;
}

export function describeToken(nowMs: number, expiresAtMs: number | undefined): TokenClock {
  if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return {};
  const issuedAt = expiresAtMs - USER_TOKEN_LIFETIME_MS;
  return {
    ageMs: Math.max(0, nowMs - issuedAt),
    refreshInMs: expiresAtMs - TOKEN_REFRESH_SKEW_MS - nowMs,
  };
}
