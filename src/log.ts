type Level = "debug" | "info" | "warn" | "error";

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** `LOG_TZ` when it is a real IANA zone. Otherwise the system zone. */
export function resolveLogTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.LOG_TZ?.trim();
  if (!raw) return systemTimeZone();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
    return raw;
  } catch {
    return systemTimeZone();
  }
}

/**
 * ISO-8601 local time with a numeric offset, for example
 * `2026-12-09T12:59:00.123-05:00`. Unset `LOG_TZ` uses the system zone.
 */
export function formatLogTimestamp(date = new Date(), timeZone = resolveLogTimeZone()): string {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    zone = "UTC";
  }
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
  const parts: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const match = /([+-]\d{2}:\d{2})/.exec(parts.timeZoneName ?? "");
  const offset = match?.[1] ?? "+00:00";
  const hour = parts.hour === "24" ? "00" : (parts.hour ?? "00");
  const fraction = (parts.fractionalSecond ?? "000").padEnd(3, "0").slice(0, 3);
  return `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}.${fraction}${offset}`;
}

function emit(level: Level, message: string, extra?: unknown): void {
  const line = `[${formatLogTimestamp()}] ${level.toUpperCase()} ${message}`;
  if (extra !== undefined) {
    const payload = extra instanceof Error ? extra.stack ?? extra.message : extra;
    console[level === "debug" ? "log" : level](line, payload);
    return;
  }
  console[level === "debug" ? "log" : level](line);
}

export const log = {
  debug: (message: string, extra?: unknown) => emit("debug", message, extra),
  info: (message: string, extra?: unknown) => emit("info", message, extra),
  warn: (message: string, extra?: unknown) => emit("warn", message, extra),
  error: (message: string, extra?: unknown) => emit("error", message, extra),
};
