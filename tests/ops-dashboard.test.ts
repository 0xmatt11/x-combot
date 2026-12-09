import http from "node:http";
import { describe, expect, it } from "vitest";
import { OpsActivity } from "../src/ops/activity.js";
import { renderStatusBoard, type StatusBoard } from "../src/ops/board.js";
import { authorizeDashboard, isLoopbackHost, listenDashboard } from "../src/ops/dashboard-http.js";
import { diskUsage, formatBytes } from "../src/ops/disk.js";
import { redactLine } from "../src/ops/redact.js";
import { describeToken } from "../src/ops/token.js";

const NOW = Date.parse("2026-12-09T18:00:00.000Z");

function board(partial: Partial<StatusBoard> = {}): StatusBoard {
  return {
    nowMs: NOW,
    timezone: "America/New_York",
    startedAtMs: NOW - 2 * 3_600_000,
    version: "1.0.0",
    sha: "abc1234",
    stream: "connected",
    lastEventAtMs: NOW - 60_000,
    tokenExpiresAtMs: NOW + 30 * 60_000,
    groups: [{ id: "g1001", count: 4, lastAtMs: NOW - 60_000 }],
    commands: [{ name: "ask", count: 3 }],
    recentErrors: 2,
    disk: { freeBytes: 5 * 1024 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 * 1024, usedPercent: 50 },
    hall: ["2026-11  @alice  40 xp"],
    logTail: ["ERROR token=supersecretvalue12345678901234567890 user 123456789012"],
    ...partial,
  };
}

describe("status board", () => {
  it("renders uptime, stream, token, groups, commands, disk, hall, and a redacted log", () => {
    const text = renderStatusBoard(board());
    expect(text).toContain("Up 2h 0m");
    expect(text).toContain("v1.0.0 abc1234");
    expect(text).toContain("Stream: connected");
    expect(text).toContain("13:00");
    expect(text).toContain("Token:");
    expect(text).toContain("group 1001");
    expect(text).not.toContain("g1001");
    expect(text).toContain("!ask  3");
    expect(text).toContain("50% used");
    expect(text).toContain("2026-11  @alice  40 xp");
    expect(text).toContain("Errors in the last hour: 2");
    expect(text).not.toContain("supersecret");
    expect(text).not.toContain("123456789012");
  });

  it("redacts bearer tokens and long ids", () => {
    const line = redactLine("ERROR Bearer abcdef Bearer-skip bot9:AAAAAAAAAA id 1234567890");
    expect(line).not.toContain("abcdef");
    expect(line).not.toContain("1234567890");
    expect(line).toContain("[redacted]");
  });

  it("estimates token age from a two hour lifetime", () => {
    const clock = describeToken(NOW, NOW + 30 * 60_000);
    expect(clock.ageMs).toBe(90 * 60_000);
    expect(clock.refreshInMs).toBe(29 * 60_000);
  });

  it("formats free space", () => {
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.0 GB");
    const usage = diskUsage("/tmp", () => ({ blocks: 100, bavail: 15, bsize: 1 }));
    expect(usage?.usedPercent).toBe(85);
    expect(usage?.freeBytes).toBe(15);
  });
});

describe("activity counters", () => {
  it("counts messages and commands since process start", () => {
    const activity = new OpsActivity(NOW);
    activity.noteMessage("g1001", NOW + 1);
    activity.noteMessage("g1001", NOW + 2);
    activity.noteCommand("search");
    activity.noteError(NOW);
    expect(activity.groups()[0]).toMatchObject({ count: 2 });
    expect(activity.topCommands()[0]).toEqual({ name: "search", count: 1 });
    expect(activity.errorCount(NOW)).toBe(1);
    expect(activity.lastEventAt()).toBe(NOW + 2);
  });
});

describe("dashboard http", () => {
  it("stays closed without a token and refuses a public host", async () => {
    const closed = await listenDashboard({
      host: "127.0.0.1",
      port: 0,
      token: undefined,
      render: () => "secret",
    });
    expect(closed).toBeUndefined();
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    await expect(
      listenDashboard({
        host: "0.0.0.0",
        port: 0,
        token: "0123456789abcdef",
        render: () => "nope",
      }),
    ).rejects.toThrow(/localhost/);
  });

  it("requires the bearer token on localhost", async () => {
    const token = "0123456789abcdef";
    expect(authorizeDashboard(undefined, token)).toBe(false);
    expect(authorizeDashboard("Bearer wrong-token-value", token)).toBe(false);
    expect(authorizeDashboard(`Bearer ${token}`, token)).toBe(true);
    const server = await listenDashboard({
      host: "127.0.0.1",
      port: 0,
      token,
      render: () => "uptime ok",
    });
    expect(server).toBeDefined();
    try {
      const denied = await get(server!.port, undefined);
      expect(denied.status).toBe(401);
      expect(denied.body).not.toContain("uptime");
      const allowed = await get(server!.port, token);
      expect(allowed.status).toBe(200);
      expect(allowed.body).toContain("uptime ok");
    } finally {
      await server!.close();
    }
  });
});

function get(port: number, token: string | undefined): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/status",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}
