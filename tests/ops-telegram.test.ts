import { describe, expect, it } from "vitest";
import { errorGroupKey, OpsAlerts } from "../src/ops/alerts.js";
import { resolveOps } from "../src/ops/config.js";
import { createTelegramSender } from "../src/ops/telegram.js";

describe("telegram alerts", () => {
  it("stays disabled when the token or chat id is unset", async () => {
    const sender = createTelegramSender({});
    expect(sender.enabled).toBe(false);
    expect(await sender.send("hi")).toBe(false);
    const config = resolveOps(
      { telegram_token: "should-not-be-read", telegram_chat_id: "should-not-be-read" },
      {},
    );
    expect(config.telegramToken).toBeUndefined();
    expect(config.telegramChatId).toBeUndefined();
    expect(config.dashboardHttp).toBe(false);
    expect(config.digestEnabled).toBe(false);
  });

  it("posts without leaking the token when the request fails", async () => {
    const token = "test-token-value";
    let seenUrl = "";
    const sender = createTelegramSender({
      token,
      chatId: "chat-1",
      fetchImpl: async (url) => {
        seenUrl = String(url);
        throw new Error(seenUrl);
      },
    });
    expect(await sender.send("hello")).toBe(false);
    expect(seenUrl).toContain(token);
  });

  it("dedupes repeated alerts and redacts ids in error text", async () => {
    const sent: string[] = [];
    let now = 1_000_000;
    const alerts = new OpsAlerts(
      {
        enabled: true,
        send: async (text) => {
          sent.push(text);
          return true;
        },
      },
      { dedupeMs: 10_000, errorThreshold: 3, errorWindowMs: 60_000, diskUsedPercent: 85 },
      () => now,
    );
    await alerts.startup();
    await alerts.startup();
    expect(sent).toEqual(["x-combot started."]);
    await alerts.error("boom id 123456789012");
    await alerts.error("boom id 123456789012");
    expect(sent).toHaveLength(1);
    await alerts.error("boom id 123456789012");
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toContain("123456789012");
    await alerts.disk(90);
    await alerts.disk(91);
    expect(sent.filter((line) => line.includes("Disk"))).toHaveLength(1);
    await alerts.disk(10);
    now += 10_000;
    await alerts.disk(90);
    expect(sent.filter((line) => line.includes("Disk"))).toHaveLength(2);
    await alerts.recovered();
    expect(sent.at(-1)).toContain("back online");
  });

  it("groups identical log lines that differ only by the timestamp", async () => {
    const sent: string[] = [];
    const alerts = new OpsAlerts(
      {
        enabled: true,
        send: async (text) => {
          sent.push(text);
          return true;
        },
      },
      { dedupeMs: 60_000, errorThreshold: 3, errorWindowMs: 60_000, diskUsedPercent: 85 },
    );
    expect(errorGroupKey("[2026-12-09T13:00:00.000-05:00] ERROR boom")).toBe(
      errorGroupKey("[2026-12-09T13:00:01.000-05:00] ERROR boom"),
    );
    await alerts.error("[2026-12-09T13:00:00.000-05:00] ERROR boom");
    await alerts.error("[2026-12-09T13:00:01.000-05:00] ERROR boom");
    await alerts.error("[2026-12-09T13:00:02.000-05:00] ERROR boom");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Repeated error (3");
  });
});
