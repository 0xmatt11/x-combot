import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { DEFAULT_LLM_CONFIG, DEFAULT_XP_CONFIG } from "../src/config.js";
import { MockLlmClient } from "../src/llm/mock.js";
import { defaultOpsConfig } from "../src/ops/config.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "user-a", username: "alice", name: "Alice" };
const owner: XUser = { id: "owner-1", username: "owner", name: "Owner" };
const groupId = "1001";

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "help",
  help_short: "short",
  admin_help: "admin help",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
  llm: { ...DEFAULT_LLM_CONFIG, enabled: true, rate_limit_per_user: 2, rate_limit_window_ms: 60_000 },
  xp: { ...DEFAULT_XP_CONFIG, xp_per_message: 10, cooldown_ms: 0 },
};

const stores: Store[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

function runtime(): BotRuntimeConfig {
  return { botUserId: "bot-1", ownerId: owner.id, globalAdminIds: [], defaults };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "senderId" | "text">): DmEvent {
  const sender = partial.senderId === owner.id ? owner : alice;
  return {
    eventType: "MessageCreate",
    conversationId: groupId,
    participantIds: [],
    participants: [],
    mentions: [],
    sender,
    createdAt: "2026-12-09T15:00:00.000Z",
    ...partial,
  };
}

describe("ops commands", () => {
  it("keeps !ops and !backup owner-only and runs the backup hook", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(owner);
    const backups: boolean[] = [];
    const engine = new ModerationEngine(store, client, runtime(), undefined, {
      opsConfig: defaultOpsConfig(),
      backupRunner: async () => ({ ok: true, code: 0, timedOut: false }),
      onBackup: (ok) => backups.push(ok),
    });
    const hidden = await engine.processEvent(message({ id: "1", senderId: alice.id, text: "!ops" }));
    expect(hidden.replies).toEqual([]);
    const shown = await engine.processEvent(message({ id: "2", senderId: owner.id, text: "!ops" }));
    expect(shown.replies[0]).toContain("Stream:");
    expect(shown.replies[0]).not.toMatch(/token=|Bearer /);
    const backup = await engine.processEvent(message({ id: "3", senderId: owner.id, text: "!backup" }));
    expect(backup.replies[0]).toContain("Backup finished.");
    expect(backups).toEqual([true]);
    const denied = await engine.processEvent(message({ id: "4", senderId: alice.id, text: "!backup" }));
    expect(denied.replies).toEqual([]);
  });

  it("does not alert when a backup is not allowed to start", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(owner);
    const backups: boolean[] = [];
    const engine = new ModerationEngine(store, client, runtime(), undefined, {
      opsConfig: defaultOpsConfig(),
      backupRunner: async () => ({ ok: false, code: null, timedOut: false, permission: true }),
      onBackup: (ok) => backups.push(ok),
    });
    const backup = await engine.processEvent(message({ id: "5", senderId: owner.id, text: "!backup" }));
    expect(backup.replies[0]).toMatch(/not allowed/);
    expect(backups).toEqual([]);

    const failed = new ModerationEngine(store, client, runtime(), undefined, {
      opsConfig: defaultOpsConfig(),
      backupRunner: async () => ({ ok: false, code: 1, timedOut: false }),
      onBackup: (ok) => backups.push(ok),
    });
    const ran = await failed.processEvent(message({ id: "6", senderId: owner.id, text: "!backup" }));
    expect(ran.replies[0]).toContain("Backup failed.");
    expect(backups).toEqual([false]);
  });

  it("searches this chat, saves a quote, and catch-up uses stored history", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(owner);
    const llm = new MockLlmClient("Picnic is Thursday.");
    store.authorizeChat("g1");
    const engine = new ModerationEngine(store, client, runtime(), llm, {
      opsConfig: { ...defaultOpsConfig(), summarizeMaxChars: 500, summarizeMaxMessages: 5 },
    });
    await engine.processEvent(
      message({
        id: "m1",
        senderId: alice.id,
        text: "the picnic is thursday",
        conversationId: "g1",
        createdAt: "2026-12-09T14:00:00.000Z",
        sequenceId: "seq-1",
      }),
    );
    const found = await engine.processEvent(
      message({
        id: "m2",
        senderId: alice.id,
        text: "!search picnic",
        conversationId: "g1",
        createdAt: "2026-12-09T16:00:00.000Z",
      }),
    );
    expect(found.replies[0]).toContain("picnic is thursday");
    const quote = await engine.processEvent(
      message({
        id: "m3",
        senderId: alice.id,
        text: "!quote",
        conversationId: "g1",
        createdAt: "2026-12-09T16:01:00.000Z",
        replyTo: { sequenceId: "seq-1", verified: true },
      }),
    );
    expect(quote.replies[0]).toContain("Saved");
    const list = await engine.processEvent(
      message({
        id: "m4",
        senderId: alice.id,
        text: "!quotes",
        conversationId: "g1",
        createdAt: "2026-12-09T16:02:00.000Z",
      }),
    );
    expect(list.replies[0]).toContain("picnic is thursday");
    const catchup = await engine.processEvent(
      message({
        id: "m5",
        senderId: owner.id,
        text: "!catchup",
        conversationId: "g1",
        createdAt: "2026-12-09T16:03:00.000Z",
        sender: owner,
      }),
    );
    expect(catchup.replies.at(-1)).toContain("Picnic is Thursday.");
    const prompt = llm.calls.at(-1)?.map((item) => item.content).join("\n") ?? "";
    expect(prompt).toContain("picnic is thursday");
    expect(prompt).not.toContain("!catchup");
  });

  it("lets an admin turn digests on and shows the season board", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, runtime(), undefined, {
      opsConfig: { ...defaultOpsConfig(), digestEnabled: false, seasonsEnabled: true },
    });
    const blocked = await engine.processEvent(message({ id: "d1", senderId: alice.id, text: "!digest on" }));
    expect(blocked.replies[0]).toContain("admins");
    const enabled = await engine.processEvent(message({ id: "d2", senderId: owner.id, text: "!digest daily on" }));
    expect(enabled.replies[0]).toContain("Daily: on");
    expect(enabled.replies[0]).toContain("off");
    await engine.processEvent(
      message({ id: "p1", senderId: alice.id, text: "hello", createdAt: "2026-12-09T12:00:00.000Z" }),
    );
    const board = await engine.processEvent(
      message({ id: "p2", senderId: alice.id, text: "!leaderboard", createdAt: "2026-12-09T12:01:00.000Z" }),
    );
    expect(board.replies.at(-1)).toContain("Season");
    expect(board.replies.at(-1)).toContain("@alice");
    const hall = await engine.processEvent(
      message({ id: "p3", senderId: alice.id, text: "!halloffame all", createdAt: "2026-12-09T12:02:00.000Z" }),
    );
    expect(hall.replies.at(-1)).toContain("owner");
  });

  it("refuses catch-up when the group limits the model to admins", async () => {
    const store = new Store(":memory:");
    stores.push(store);
    store.authorizeChat("g1");
    store.patchSettings("g1", { llm_allow: "admins" });
    const client = new MockXClient();
    client.addUser(alice);
    const llm = new MockLlmClient("should not run");
    const engine = new ModerationEngine(store, client, runtime(), llm, {
      opsConfig: defaultOpsConfig(),
    });
    const result = await engine.processEvent(
      message({
        id: "c1",
        senderId: alice.id,
        text: "!catchup",
        conversationId: "g1",
      }),
    );
    expect(result.replies[0]).toContain("admins");
    expect(llm.calls).toHaveLength(0);
  });
});
