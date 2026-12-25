import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModerationEngine } from "../src/bot/engine.js";
import { ChatPoller } from "../src/chat/poller.js";
import type { ChatService } from "../src/chat/service.js";
import {
  commitWelcomeCatchup,
  confirmWelcomeCatchup,
  describeWelcomeCatchup,
  envWelcomeCatchupMs,
  formatWelcomeDuration,
  parseWelcomeCatchupInput,
  resolveWelcomeCatchup,
  savedWelcomeCatchupMs,
  selectChatPollInterval,
  WELCOME_BACK_PROMPT,
  WELCOME_CATCHUP_MAX_MS,
  WELCOME_CATCHUP_MIN_MS,
  welcomeCatchupEffect,
  welcomeChoicePopup,
  welcomeCustomPopup,
  welcomeMenuSelection,
} from "../src/chat/welcome-catchup.js";
import { Store } from "../src/store.js";
import { isProtectedRel } from "../src/update/decide.js";

const GROUP = "g100";

describe("welcome catch-up bounds and precedence", () => {
  it("accepts plain seconds and minutes inside 30 seconds to 15 minutes", () => {
    expect(WELCOME_CATCHUP_MIN_MS).toBe(30_000);
    expect(WELCOME_CATCHUP_MAX_MS).toBe(15 * 60_000);
    expect(parseWelcomeCatchupInput("30 seconds")).toEqual({ ok: true, ms: 30_000 });
    expect(parseWelcomeCatchupInput("90s")).toEqual({ ok: true, ms: 90_000 });
    expect(parseWelcomeCatchupInput("1 minute")).toEqual({ ok: true, ms: 60_000 });
    expect(parseWelcomeCatchupInput("2 minutes")).toEqual({ ok: true, ms: 120_000 });
    expect(parseWelcomeCatchupInput("15m")).toEqual({ ok: true, ms: 900_000 });
    expect(parseWelcomeCatchupInput("900 seconds")).toEqual({ ok: true, ms: 900_000 });

    for (const text of ["10 seconds", "29s", "16 minutes", "20 minutes", "5", "1.5 minutes", ""]) {
      const parsed = parseWelcomeCatchupInput(text);
      expect(parsed.ok, text).toBe(false);
      if (!parsed.ok) expect(parsed.message).toMatch(/^Send /);
    }
    expect(formatWelcomeDuration(60_000)).toBe("1 minute");
    expect(formatWelcomeDuration(90_000)).toBe("90 seconds");
  });

  it("uses the menu, then the env var, then the YAML default", () => {
    expect(
      resolveWelcomeCatchup({ envMs: undefined, savedMs: undefined, yamlMs: 300_000 }),
    ).toMatchObject({ appliedMs: 300_000, source: "yaml" });
    expect(
      resolveWelcomeCatchup({ envMs: undefined, savedMs: 60_000, yamlMs: 300_000 }),
    ).toMatchObject({ appliedMs: 60_000, source: "menu", savedMs: 60_000 });
    expect(
      resolveWelcomeCatchup({ envMs: 45_000, savedMs: 60_000, yamlMs: 300_000 }),
    ).toMatchObject({ appliedMs: 60_000, source: "menu", savedMs: 60_000, envMs: 45_000 });
    expect(
      resolveWelcomeCatchup({ envMs: 300_000, savedMs: 120_000, yamlMs: 300_000 }),
    ).toMatchObject({ appliedMs: 120_000, source: "menu", savedMs: 120_000 });
    expect(resolveWelcomeCatchup({ envMs: 45_000, yamlMs: 300_000 })).toMatchObject({
      appliedMs: 45_000,
      source: "env",
    });
    expect(resolveWelcomeCatchup({ envMs: 500, yamlMs: 300_000 }).appliedMs).toBe(500);
    expect(resolveWelcomeCatchup({ envMs: Number.NaN, savedMs: 60_000, yamlMs: 300_000 }).source).toBe(
      "menu",
    );
    expect(resolveWelcomeCatchup({ envMs: 0, savedMs: undefined, yamlMs: 300_000 }).source).toBe("yaml");
    expect(envWelcomeCatchupMs(500)).toBe(500);
    expect(savedWelcomeCatchupMs("1000")).toBeUndefined();
    expect(savedWelcomeCatchupMs("60000")).toBe(60_000);
    expect(savedWelcomeCatchupMs("nope")).toBeUndefined();

    expect(
      selectChatPollInterval({
        activityOn: true,
        savedMs: 60_000,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(60_000);
    expect(
      selectChatPollInterval({
        activityOn: true,
        envMs: 45_000,
        savedMs: 60_000,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(60_000);
    expect(
      selectChatPollInterval({
        activityOn: true,
        envMs: 300_000,
        savedMs: 120_000,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(120_000);
    expect(
      selectChatPollInterval({
        activityOn: true,
        envMs: 300_000,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(300_000);
    expect(
      selectChatPollInterval({
        activityOn: false,
        envMs: 45_000,
        savedMs: 60_000,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(45_000);
    expect(
      selectChatPollInterval({
        activityOn: false,
        savedMs: 60_000,
        yamlMs: 300_000,
        primaryMs: 12_000,
      }),
    ).toBe(12_000);

    const menu = describeWelcomeCatchup({
      yamlMs: 300_000,
      savedMs: 60_000,
      activityOn: true,
    });
    expect(menu).toMatch(/Running every 1 minute, set from this menu/);
    expect(menu).toMatch(/restart is not required/i);
    expect(menu).toMatch(/rate-limit wait already in progress/);
    const both = describeWelcomeCatchup({
      yamlMs: 300_000,
      envMs: 45_000,
      savedMs: 60_000,
      activityOn: true,
    });
    expect(both).toMatch(/Running every 1 minute, set from this menu/);
    expect(both).toMatch(/CHAT_POLL_INTERVAL_MS is 45 seconds/);
    expect(both).toMatch(/not the interval that runs/);
    expect(both).not.toMatch(/wins over this menu/);
    const envOnly = describeWelcomeCatchup({
      yamlMs: 300_000,
      envMs: 45_000,
      activityOn: true,
    });
    expect(envOnly).toMatch(/Running every 45 seconds from CHAT_POLL_INTERVAL_MS/);
    expect(envOnly).toMatch(/No menu value is saved/);
    const off = describeWelcomeCatchup({ yamlMs: 300_000, activityOn: false });
    expect(off).toMatch(/Activity is off/);
    expect(welcomeCatchupEffect({ activityOn: true, pollerReady: true })).toBe("live");
    expect(welcomeCatchupEffect({ activityOn: false, pollerReady: true })).toBe("inactive");
    const applied: number[] = [];
    expect(
      commitWelcomeCatchup(
        {
          setIntervalMs(ms) {
            applied.push(ms);
          },
        },
        120_000,
        { activityOn: true },
      ),
    ).toBe("live");
    expect(
      commitWelcomeCatchup(
        {
          setIntervalMs(ms) {
            applied.push(ms);
          },
        },
        120_000,
        { activityOn: false },
      ),
    ).toBe("inactive");
    expect(applied).toEqual([120_000]);
  });

  it("marks the saved choice and keeps the confirmation short enough for a tap popup", () => {
    expect(welcomeMenuSelection("Welcome check\nEvery 5 minutes.")).toBeUndefined();
    expect(welcomeMenuSelection(describeWelcomeCatchup({ yamlMs: 300_000, activityOn: true }))).toBe("default");
    expect(
      welcomeMenuSelection(describeWelcomeCatchup({ yamlMs: 300_000, savedMs: 120_000, activityOn: true })),
    ).toBe("2 minutes");
    expect(
      welcomeMenuSelection(
        describeWelcomeCatchup({ yamlMs: 300_000, envMs: 300_000, savedMs: 120_000, activityOn: true }),
      ),
    ).toBe("2 minutes");
    expect(
      welcomeMenuSelection(describeWelcomeCatchup({ yamlMs: 300_000, envMs: 300_000, activityOn: true })),
    ).toBe("default");
    expect(
      welcomeMenuSelection(describeWelcomeCatchup({ yamlMs: 300_000, savedMs: 90_000, activityOn: true })),
    ).toBe("custom");
    expect(
      welcomeMenuSelection(describeWelcomeCatchup({ yamlMs: 300_000, savedMs: 120_000, activityOn: false })),
    ).toBe("2 minutes");
    expect(welcomeMenuSelection(describeWelcomeCatchup({ yamlMs: 300_000, activityOn: false }))).toBe("default");

    for (const effect of ["live", "inactive"] as const) {
      for (const action of ["set", "clear"] as const) {
        const confirmation = confirmWelcomeCatchup(action, 120_000, effect, 300_000);
        const popup = welcomeChoicePopup(confirmation);
        expect(popup.length).toBeLessThanOrEqual(180);
        expect(popup.startsWith(confirmation)).toBe(true);
      }
    }
    const overridden = welcomeChoicePopup(confirmWelcomeCatchup("set", 120_000, "live", 300_000, 300_000));
    expect(overridden).toMatch(/Catch-up is 2 minutes/);
    expect(overridden).toMatch(/The next check uses it/);
    expect(overridden).toMatch(/CHAT_POLL_INTERVAL_MS is not running/);
    expect(overridden).not.toMatch(/still set/);
    expect(overridden).toContain(WELCOME_BACK_PROMPT);
    const cleared = confirmWelcomeCatchup("clear", 300_000, "live", 300_000, 300_000);
    expect(cleared).toMatch(/The next check uses CHAT_POLL_INTERVAL_MS \(every 5 minutes\)/);
    expect(welcomeChoicePopup(cleared).length).toBeLessThanOrEqual(180);
    expect(welcomeCustomPopup()).toMatch(/Tap Cancel to go back/);
  });

  it("keeps the saved interval in the database file an update does not replace", () => {
    expect(isProtectedRel("data/bot.sqlite")).toBe(true);
    expect(isProtectedRel("data/bot.sqlite-wal")).toBe(true);
  });
});

describe("welcome catch-up poller", () => {
  const stores: Store[] = [];
  const pollers: ChatPoller[] = [];
  const dirs: string[] = [];

  afterEach(() => {
    for (const poller of pollers) poller.stop();
    pollers.length = 0;
    for (const store of stores) store.close();
    stores.length = 0;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function track(poller: ChatPoller, store: Store): void {
    pollers.push(poller);
    stores.push(store);
  }

  it("polls on the saved interval and moves the next check when that interval changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 1_000_000;
    let pulls = 0;
    const savedMs = 60_000;
    const interval = selectChatPollInterval({
      activityOn: true,
      savedMs,
      yamlMs: 300_000,
      primaryMs: 12_000,
    });
    expect(interval).toBe(savedMs);
    const dir = mkdtempSync(path.join(tmpdir(), "x-combot-welcome-"));
    dirs.push(dir);
    const store = new Store(path.join(dir, "bot.sqlite"));
    store.authorizeChat(GROUP);
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          return { events: [], newestId: "n", watermarkId: "n" };
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      interval,
      [GROUP],
      50,
      interval,
      { now: () => now },
    );
    track(poller, store);

    await poller.tick();
    expect(pulls).toBe(1);
    now += 59_999;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(pulls).toBe(1);
    now += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(pulls).toBe(2);

    expect(commitWelcomeCatchup(poller, 120_000, { activityOn: true })).toBe("live");
    now += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pulls).toBe(2);
    now += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pulls).toBe(3);

    expect(commitWelcomeCatchup(poller, 30_000, { activityOn: true })).toBe("live");
    now += 29_999;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(pulls).toBe(3);
    now += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(pulls).toBe(4);
  });

  it("keeps a retry deadline that is shorter than the old interval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 5_000;
    let pulls = 0;
    const store = new Store(":memory:");
    store.authorizeChat(GROUP);
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          now += 40_000;
          if (pulls === 1) {
            const error = new Error("HTTP 429") as Error & { status: number; retryAfterMs: number };
            error.status = 429;
            error.retryAfterMs = 120_000;
            throw error;
          }
          return { events: [], newestId: "n", watermarkId: "n" };
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      300_000,
      [GROUP],
      50,
      300_000,
      { now: () => now },
    );
    track(poller, store);

    await poller.tick();
    expect(pulls).toBe(1);
    expect(commitWelcomeCatchup(poller, 30_000, { activityOn: true })).toBe("live");
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pulls).toBe(1);
    now += 90_000;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(pulls).toBe(2);
  });

  it("does not cut a rate-limit backoff short when the interval changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 5_000;
    let pulls = 0;
    const store = new Store(":memory:");
    store.authorizeChat(GROUP);
    const poller = new ChatPoller(
      {
        pullNew: async () => {
          pulls += 1;
          if (pulls === 1) {
            const error = new Error("HTTP 429") as Error & { status: number; retryAfterMs: number };
            error.status = 429;
            error.retryAfterMs = 120_000;
            throw error;
          }
          return { events: [], newestId: "n", watermarkId: "n" };
        },
      } as unknown as ChatService,
      store,
      { processEvent: vi.fn() } as unknown as ModerationEngine,
      60_000,
      [GROUP],
      50,
      60_000,
      { now: () => now },
    );
    track(poller, store);

    await poller.tick();
    expect(pulls).toBe(1);
    expect(commitWelcomeCatchup(poller, 30_000, { activityOn: true })).toBe("live");
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pulls).toBe(1);
    now += 90_000;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(pulls).toBe(2);
  });
});
