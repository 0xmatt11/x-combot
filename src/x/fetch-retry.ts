/**
 * Timeouts and bounded retries for X API and OAuth token calls.
 * 401, 402, and 429 are returned to the caller, which already handles them.
 * A 5xx response is safe to retry: the server said the call failed.
 * A thrown timeout or reset is retried only for idempotent methods, so a lost
 * token-refresh response cannot rotate the refresh token twice.
 */

export const API_FETCH_TIMEOUT_MS = 20_000;
export const API_FETCH_BYTES_TIMEOUT_MS = 60_000;
export const API_FETCH_ATTEMPTS = 3;
export const API_FETCH_BASE_DELAY_MS = 200;

const TRANSIENT_STATUS = new Set([408, 500, 502, 503, 504]);
const CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export function isTransientHttpStatus(status: number): boolean {
  return TRANSIENT_STATUS.has(status);
}

export function retryBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = API_FETCH_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1);
  const jitter = base * 0.2 * (random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

function methodOf(init: RequestInit | undefined): string {
  return (init?.method ?? "GET").toUpperCase();
}

function isIdempotent(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

export function isConnectFailure(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && CONNECT_CODES.has(code);
}

export function isTimeoutFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError";
}

function callerAborted(signal: AbortSignal | undefined, error: unknown): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError" && !isTimeoutFailure(error);
}

function shouldRetryThrow(error: unknown, method: string): boolean {
  if (isConnectFailure(error)) return true;
  if (!isIdempotent(method)) return false;
  if (isTimeoutFailure(error)) return true;
  if (error instanceof TypeError) return true;
  const code = errorCode(error);
  return code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EPIPE" || code === "UND_ERR_SOCKET";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FetchRetryOptions {
  attempts?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  fetchImpl?: typeof fetch;
}

/**
 * One attempt uses its own timeout. A caller signal abort is not retried.
 * The last 5xx response is returned so the caller can log it once.
 */
export async function fetchWithTransientRetry(
  input: string | URL,
  init: RequestInit = {},
  options: FetchRetryOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, options.attempts ?? API_FETCH_ATTEMPTS);
  const timeoutMs = options.timeoutMs ?? API_FETCH_TIMEOUT_MS;
  const sleep = options.sleep ?? delay;
  const random = options.random ?? Math.random;
  const fetchImpl = options.fetchImpl ?? fetch;
  const method = methodOf(init);
  let lastResponse: Response | undefined;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const caller = init.signal ?? undefined;
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      const response = await fetchImpl(input, { ...init, signal });
      if (!isTransientHttpStatus(response.status) || attempt === attempts) return response;
      lastResponse = response;
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (callerAborted(caller, error)) throw error;
      if (attempt === attempts || !shouldRetryThrow(error, method)) throw error;
    }
    await sleep(retryBackoffMs(attempt, random));
  }
  if (lastResponse) return lastResponse;
  throw new Error("fetch retry produced no response");
}
