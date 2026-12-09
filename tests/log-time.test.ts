import { describe, expect, it } from "vitest";
import { formatLogTimestamp, resolveLogTimeZone, systemTimeZone } from "../src/log.js";

describe("log timestamps", () => {
  const sample = new Date("2026-12-09T17:59:00.123Z");

  it("defaults to the system zone and keeps a numeric offset", () => {
    expect(resolveLogTimeZone({})).toBe(systemTimeZone());
    const stamp = formatLogTimestamp(sample, "UTC");
    expect(stamp).toBe("2026-12-09T17:59:00.123+00:00");
  });

  it("uses LOG_TZ and falls back when the zone is not real", () => {
    expect(resolveLogTimeZone({ LOG_TZ: "America/New_York" })).toBe("America/New_York");
    expect(resolveLogTimeZone({ LOG_TZ: "Not/AZone" })).toBe(systemTimeZone());
    expect(formatLogTimestamp(sample, "America/New_York")).toBe("2026-12-09T12:59:00.123-05:00");
  });
});
