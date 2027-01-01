import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import { momJoke, sanitizeTrollReply, TROLL_COOLDOWN_MS } from "../src/bot/troll.js";
import { loadDefaults } from "../src/config.js";
import { MockLlmClient } from "../src/llm/mock.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const bob: XUser = { id: "u-bob", username: "bob", name: "Bob" };
const owner: XUser = { id: "u-owner", username: "owner", name: "Owner" };
const groupId = "1578398451921985538";
const snowflake = "1712950172873809920";

const defaults: DefaultsConfig = {
  welcome: { enabled: false, text: "Welcome @{username}!" },
  rules: "Be nice.",
  help: "Type !rules",
  flood: { max_messages: 0, window_ms: 10_000, mute_ms: 60_000, warn_on_flood: false },
  warns: { limit: 3, auto_mute_ms: 60_000, notify_admins: false },
  filters: [],
  poll: { interval_ms: 1000, max_results: 50 },
  delete: { attempt_on_filter: false, attempt_on_flood: false, attempt_on_mute: false },
  xp: {
    enabled: false,
    xp_per_message: 10,
    xp_per_reaction: 5,
    cooldown_ms: 60_000,
    reactions_enabled: false,
    level_grant_enabled: false,
    level_grant_cooldown_ms: 3_600_000,
    leaderboard_size: 10,
  },
};

function runtime(): BotRuntimeConfig {
  return {
    botUserId: "bot-1",
    botUsername: "modbot",
    ownerId: owner.id,
    globalAdminIds: [],
    defaults,
  };
}

function message(partial: Partial<DmEvent> & Pick<DmEvent, "id" | "senderId" | "text">): DmEvent {
  const sender =
    partial.sender ??
    [alice, bob, owner].find((user) => user.id === partial.senderId);
  return {
    eventType: "MessageCreate",
    conversationId: groupId,
    participantIds: [],
    participants: [],
    mentions: [],
    sender,
    ...partial,
  };
}

const FIRST_JOKE = momJoke("@bob", () => 0);

describe("troll mode", () => {
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  function setup(llm?: MockLlmClient) {
    const store = new Store(":memory:");
    stores.push(store);
    const client = new MockXClient();
    client.addUser(alice);
    client.addUser(bob);
    client.addUser(owner);
    const engine = new ModerationEngine(store, client, runtime(), llm, { random: () => 0 });
    return { engine, client, store, llm };
  }

  it("persists the target and roasts only that person", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(
      message({ id: "on", senderId: alice.id, text: "!troll @bob" }),
    );
    expect(store.getTrollTarget(groupId, bob.id)).toMatchObject({
      userId: bob.id,
      username: "bob",
      lastMs: 0,
      roastNext: 0,
    });
    expect(client.sent.map((row) => row.text)).toEqual([
      "@alice Troll mode on for @bob. I'll reply when they talk in this chat. Enabled: @bob.",
    ]);

    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "I am not the target" }),
    );
    expect(client.sent).toHaveLength(1);

    await engine.processEvent(
      message({ id: "b1", senderId: bob.id, text: "hello from bob", createdAt: "2026-01-01T00:00:01Z" }),
      1_000,
    );
    expect(client.sent.map((row) => row.text)).toEqual([
      "@alice Troll mode on for @bob. I'll reply when they talk in this chat. Enabled: @bob.",
      FIRST_JOKE,
    ]);
    expect(client.sent.some((row) => row.text.includes(bob.id))).toBe(false);
  });

  it("keeps the target across a new engine and a reopened database", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    const restarted = new ModerationEngine(store, client, runtime(), undefined, { random: () => 0 });
    await restarted.processEvent(
      message({ id: "b1", senderId: bob.id, text: "still here" }),
      1_000_000,
    );
    expect(client.sent.at(-1)?.text).toBe(FIRST_JOKE);

    const file = path.join(os.tmpdir(), `x-combot-troll-${process.pid}.sqlite`);
    const disk = new Store(file);
    disk.addTrollTarget(groupId, bob.id, "bob");
    disk.addTrollTarget(groupId, alice.id, "alice");
    disk.close();
    const opened = new Store(file);
    expect(opened.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id, alice.id]);
    expect(opened.listTrollTargets("other-chat")).toEqual([]);
    opened.close();
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}-wal`, { force: true });
    fs.rmSync(`${file}-shm`, { force: true });
  });

  it("stays on through !troll off and a bare !untroll, and stops only for !untroll @handle", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "off", senderId: alice.id, text: "!troll off" }));
    await engine.processEvent(message({ id: "bare", senderId: alice.id, text: "!untroll" }));
    await engine.processEvent(message({ id: "wrong", senderId: alice.id, text: "!untroll @alice" }));
    expect(store.getTrollTarget(groupId, bob.id)?.userId).toBe(bob.id);
    await engine.processEvent(
      message({ id: "b1", senderId: bob.id, text: "still targeted" }),
      1_000_000,
    );
    expect(client.sent.at(-1)?.text).toBe(FIRST_JOKE);

    await engine.processEvent(message({ id: "stop", senderId: alice.id, text: "!untroll @bob" }));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "no roast" }),
      1_000_000 + TROLL_COOLDOWN_MS,
    );
    expect(client.sent.at(-1)?.text).toBe("@alice Troll mode off for @bob. Troll list is empty.");
    expect(client.sent.some((row) => row.text.includes("Troll mode stays on."))).toBe(true);
    expect(
      client.sent.some((row) =>
        row.text.includes("!untroll @user or !troll off @user removes someone."),
      ),
    ).toBe(true);
    expect(client.sent.some((row) => row.text.includes("Still trolling."))).toBe(true);
    expect(client.sent.some((row) => row.text.includes("Enabled: @bob."))).toBe(true);
    expect(client.sent.some((row) => row.text.includes("@alice is not on the troll list."))).toBe(
      true,
    );
  });

  it("turns one person off with !troll off @user and !troll @user off", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "off-lead", senderId: alice.id, text: "!troll off @bob" }));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll mode off for @bob. Troll list is empty.");

    await engine.processEvent(message({ id: "on-2", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(
      message({ id: "off-trail", senderId: owner.id, text: "/TROLL @bob OFF" }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toBe("@owner Troll mode off for @bob. Troll list is empty.");

    await engine.processEvent(message({ id: "on-3", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(
      message({ id: "status-on", senderId: owner.id, text: "!status" }),
    );
    expect(client.sent.at(-1)?.text).toMatch(/This chat:.*troll @bob/);
    await engine.processEvent(
      message({ id: "off-status", senderId: alice.id, text: "!troll off @bob" }),
    );
    await engine.processEvent(
      message({ id: "status-off", senderId: owner.id, text: "!status" }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toMatch(/This chat:.*troll off/);
    expect(client.sent.at(-1)?.text).not.toMatch(/troll @bob/);
  });

  it("clears the named list and troll-all with !troll off all and !troll all off", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(message({ id: "on-bob", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "all", senderId: alice.id, text: "!troll all" }));
    expect(store.isTrollAllEnabled(groupId)).toBe(true);
    await engine.processEvent(message({ id: "held", senderId: alice.id, text: "!troll off" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id]);
    expect(store.isTrollAllEnabled(groupId)).toBe(true);
    expect(client.sent.at(-1)?.text).toContain("!untroll all or !troll off all turns it off.");

    await engine.processEvent(message({ id: "off-all", senderId: alice.id, text: "!troll off all" }));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.isTrollAllEnabled(groupId)).toBe(false);
    expect(client.sent.at(-1)?.text).toBe(
      "@alice Troll list cleared. Troll all: off. Troll list is empty.",
    );

    await engine.processEvent(message({ id: "on-bob-2", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "all-2", senderId: alice.id, text: "!troll all" }));
    await engine.processEvent(message({ id: "all-off", senderId: owner.id, text: "!troll all off" }));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.isTrollAllEnabled(groupId)).toBe(false);
    expect(client.sent.at(-1)?.text).toBe(
      "@owner Troll list cleared. Troll all: off. Troll list is empty.",
    );
  });

  it("removes a stored handle when X lookup fails or returns a different id", async () => {
    const { engine, client, store } = setup();
    store.addTrollTarget(groupId, bob.id, "bob");
    client.users.delete("bob");
    await engine.processEvent(
      message({ id: "off-miss", senderId: alice.id, text: "!troll off @bob" }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll mode off for @bob. Troll list is empty.");

    store.addTrollTarget(groupId, bob.id, "bob");
    client.users.set(bob.id, bob);
    client.addUser({ id: "u-other", username: "bob", name: "Other Bob" });
    await engine.processEvent(
      message({ id: "off-wrong-id", senderId: alice.id, text: "!untroll @Bob" }),
    );
    expect(store.getTrollTarget(groupId, bob.id)).toBeUndefined();
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll mode off for @bob. Troll list is empty.");
    expect(client.sent.some((row) => row.text.includes("Could not resolve that user."))).toBe(false);
    expect(client.sent.some((row) => row.text.includes("is not on the troll list."))).toBe(false);
  });

  it("does not remove a stored handle when a numeric id or reply names a different user", async () => {
    const other: XUser = { id: "1888000111222333444", username: "bob", name: "Other Bob" };
    const { engine, client, store } = setup();
    store.addTrollTarget(groupId, bob.id, "bob");
    client.users.set(bob.id, { ...bob, username: "bob-old" });
    client.addUser(other);

    await engine.processEvent(
      message({ id: "id-other", senderId: alice.id, text: `!untroll ${other.id}` }),
    );
    expect(store.getTrollTarget(groupId, bob.id)?.userId).toBe(bob.id);
    expect(client.sent.at(-1)?.text).toContain("@bob is not on the troll list.");

    await engine.processEvent(
      message({
        id: "reply-other",
        senderId: alice.id,
        text: "!untroll",
        replyToSenderId: other.id,
        sender: alice,
      }),
    );
    expect(store.getTrollTarget(groupId, bob.id)?.userId).toBe(bob.id);
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id]);
    expect(client.sent.at(-1)?.text).toContain("@bob is not on the troll list.");
  });

  it("turns a display name and a numeric id off with !troll off", async () => {
    const { engine, client, store } = setup();
    client.addUser({ id: snowflake });
    await engine.processEvent(
      message({
        id: "name-on",
        senderId: alice.id,
        text: "!troll Bobby Tables",
        participants: [{ id: bob.id, name: "Bobby Tables" }],
      }),
    );
    await engine.processEvent(
      message({
        id: "name-off",
        senderId: alice.id,
        text: "!troll off Bobby Tables",
        participants: [{ id: bob.id, name: "Bobby Tables" }],
      }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);

    await engine.processEvent(
      message({ id: "id-on", senderId: alice.id, text: `!troll ${snowflake}` }),
    );
    await engine.processEvent(
      message({ id: "id-off", senderId: alice.id, text: `!troll ${snowflake} off` }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
  });

  it("does not reset the cooldown when !troll names someone again, and adding someone else keeps them", async () => {
    const { engine, client, store } = setup();
    const start = 4_000_000;
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "b1", senderId: bob.id, text: "one" }), start);
    await engine.processEvent(message({ id: "again", senderId: alice.id, text: "!troll @bob" }));
    expect(store.getTrollTarget(groupId, bob.id)?.userId).toBe(bob.id);
    expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(start);
    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "two" }),
      start + 1_000,
    );
    expect(client.sent.filter((row) => row.text === FIRST_JOKE)).toHaveLength(1);
    expect(client.sent.at(-1)?.text).toBe("@alice Already trolling @bob. Enabled: @bob.");
    await engine.processEvent(message({ id: "switch", senderId: alice.id, text: "!troll @alice" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id, alice.id]);
    expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(start);
    expect(client.sent.at(-1)?.text).toBe(
      "@alice Troll mode on for @alice. I'll reply when they talk in this chat. Enabled: @bob, @alice.",
    );
  });

  it("accepts a display name and a reply the bot can already resolve", async () => {
    const { engine, store } = setup();
    await engine.processEvent(
      message({
        id: "name",
        senderId: alice.id,
        text: "!troll Bobby Tables",
        participants: [{ id: bob.id, name: "Bobby Tables" }],
      }),
    );
    expect(store.getTrollTarget(groupId, bob.id)?.userId).toBe(bob.id);
    expect(store.getTrollTarget(groupId, bob.id)?.username).toBeUndefined();

    await engine.processEvent(
      message({
        id: "stop-name",
        senderId: alice.id,
        text: "!untroll Bobby Tables",
        participants: [{ id: bob.id, name: "Bobby Tables" }],
      }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
    await engine.processEvent(
      message({
        id: "reply",
        senderId: alice.id,
        text: "!troll",
        replyToSenderId: bob.id,
      }),
    );
    expect(store.getTrollTarget(groupId, bob.id)).toMatchObject({ userId: bob.id, username: "bob" });
  });

  it("does not roast a replay of the same message", async () => {
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    const spoken = message({ id: "b1", senderId: bob.id, text: "hello", sequenceId: "seq-1" });
    await engine.processEvent(spoken, 1_000_000);
    const again = await engine.processEvent(
      message({
        id: "b1-replay",
        senderId: bob.id,
        text: "hello",
        sequenceId: "seq-1",
      }),
      1_000_000 + 1_000,
    );
    expect(again.replies).toEqual([]);
    expect(client.sent).toHaveLength(2);
    expect(client.sent.at(-1)?.text).toBe(FIRST_JOKE);
  });

  it("caps troll replies to one per cooldown window", async () => {
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    const start = 5_000_000;
    await engine.processEvent(
      message({ id: "b1", senderId: bob.id, text: "one" }),
      start,
    );
    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "two" }),
      start + 1_000,
    );
    expect(client.sent).toHaveLength(2);
    await engine.processEvent(
      message({ id: "b3", senderId: bob.id, text: "three" }),
      start + TROLL_COOLDOWN_MS,
    );
    expect(client.sent).toHaveLength(3);
    expect(client.sent.slice(1).every((row) => /your mom/i.test(row.text))).toBe(true);
    expect(client.sent.slice(1).every((row) => row.text.includes("@bob"))).toBe(true);
  });

  it("roasts from the chat line and the public timeline, and still replies if the timeline fails", async () => {
    const llm = new MockLlmClient("@bob that car name is doing more work than you are.");
    const { engine, client } = setup(llm);
    client.posts.set(bob.id, ["bought a car and immediately named it Kevin"]);
    client.events.push(
      message({
        id: "old",
        senderId: bob.id,
        text: "I love pineapple pizza",
        createdAt: "2026-01-01T00:00:01Z",
      }),
    );
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    const start = 8_000_000;
    await engine.processEvent(message({ id: "b1", senderId: bob.id, text: "hello" }), start);
    expect(llm.calls).toHaveLength(0);

    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "actually the pizza was mid" }),
      start + TROLL_COOLDOWN_MS,
    );
    expect(client.sent.at(-1)?.text).toBe(
      "@bob that car name is doing more work than you are.",
    );
    const prompt = llm.calls[0]?.[1]?.content ?? "";
    expect(prompt).toContain("@bob");
    expect(prompt).toContain("actually the pizza was mid");
    expect(prompt).toContain("I love pineapple pizza");
    expect(prompt).toContain("bought a car and immediately named it Kevin");
    expect(prompt).not.toContain(bob.id);

    const failed = setup(new MockLlmClient("@bob still talking."));
    failed.client.failPosts = true;
    await failed.engine.processEvent(
      message({ id: "on2", senderId: alice.id, text: "!troll @bob" }),
    );
    await failed.engine.processEvent(
      message({ id: "c1", senderId: bob.id, text: "first" }),
      start,
    );
    await failed.engine.processEvent(
      message({ id: "c2", senderId: bob.id, text: "second line" }),
      start + TROLL_COOLDOWN_MS,
    );
    expect(failed.client.sent.at(-1)?.text).toBe("@bob still talking.");
    expect(failed.llm?.calls[0]?.[1]?.content).toContain("Public posts:\n(none)");
    expect(failed.llm?.calls[0]?.[1]?.content).toContain("second line");
  });

  it("never prints an API user id, including when the model echoes one", async () => {
    const llm = new MockLlmClient(`${snowflake} washed up.`);
    const { engine, client, store } = setup(llm);
    client.addUser({ id: snowflake });
    await engine.processEvent(
      message({ id: "on", senderId: alice.id, text: `!troll ${snowflake}` }),
    );
    expect(store.getTrollTarget(groupId, snowflake)?.userId).toBe(snowflake);
    const start = 9_000_000;
    await engine.processEvent(
      message({
        id: "s1",
        senderId: snowflake,
        sender: { id: snowflake },
        text: "hello",
      }),
      start,
    );
    await engine.processEvent(
      message({
        id: "s2",
        senderId: snowflake,
        sender: { id: snowflake },
        text: "hello again",
      }),
      start + TROLL_COOLDOWN_MS,
    );
    const blob = client.sent.map((row) => row.text).join("\n");
    expect(blob).not.toContain(snowflake);
    expect(blob).not.toMatch(/\d{15,20}/);
    expect(client.sent[0]?.text).toContain("someone");
    expect(client.sent[1]?.text).toMatch(/someone/i);
    expect(client.sent[1]?.text).toMatch(/your mom/i);
    expect(client.sent[2]?.text.toLowerCase()).toContain("someone");
    expect(llm.calls[0]?.[1]?.content ?? "").not.toContain(snowflake);
  });

  it("does not quote a message that trips the age filter", async () => {
    const llm = new MockLlmClient("@bob should not be called");
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));
    const start = 3_000_000;
    await engine.processEvent(message({ id: "b1", senderId: bob.id, text: "hello" }), start);
    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "that teen show was bad" }),
      start + TROLL_COOLDOWN_MS,
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent.at(-1)?.text).toMatch(/your mom/i);
    expect(client.sent.at(-1)?.text.toLowerCase()).not.toContain("teen");
  });

  it("is listed in the default help text", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.help).toMatch(/!troll @user/);
    expect(loaded.help).toMatch(/!troll all/);
    expect(loaded.help).toMatch(/!untroll @user/);
    expect(loaded.help).toMatch(/!troll off @user/);
    expect(loaded.help).toMatch(/!untroll all/);
    expect(loaded.help).toMatch(/!untroll clear/);
    expect(loaded.help).toMatch(/who is enabled/);
    expect(loaded.help).toMatch(/reply to the bot/);
    expect(loaded.help).toMatch(/!request answer is not roasted/);
  });

  it("adds a second target without clearing the first and roasts each on their own cooldown", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(message({ id: "on-bob", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "on-alice", senderId: alice.id, text: "!troll @alice" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id, alice.id]);

    const start = 6_000_000;
    await engine.processEvent(message({ id: "b1", senderId: bob.id, text: "bob talks" }), start);
    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "alice talks" }),
      start + 1_000,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@bob", () => 0))).toHaveLength(1);
    expect(client.sent.filter((row) => row.text === momJoke("@alice", () => 0))).toHaveLength(1);

    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "bob again" }),
      start + 2_000,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@bob", () => 0))).toHaveLength(1);
    await engine.processEvent(
      message({ id: "a2", senderId: alice.id, text: "alice again" }),
      start + 1_000 + TROLL_COOLDOWN_MS,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@alice", () => 0))).toHaveLength(2);

    await engine.processEvent(message({ id: "stop-bob", senderId: alice.id, text: "!untroll @bob" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([alice.id]);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll mode off for @bob. Enabled: @alice.");

    await engine.processEvent(message({ id: "list", senderId: alice.id, text: "!troll" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: off. Enabled: @alice.");
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([alice.id]);

    await engine.processEvent(
      message({
        id: "stop-reply",
        senderId: owner.id,
        text: "!untroll",
        replyToSenderId: alice.id,
      }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toBe("@owner Troll mode off for @alice. Troll list is empty.");

    await engine.processEvent(message({ id: "empty", senderId: alice.id, text: "!troll" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: off. Troll list is empty.");
    await engine.processEvent(message({ id: "empty-untroll", senderId: alice.id, text: "!untroll" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Troll list is empty.");
  });

  it("clears every target in this conversation with !untroll all and !untroll clear", async () => {
    const { engine, client, store } = setup();
    store.addTrollTarget("other-chat", bob.id, "bob");
    await engine.processEvent(message({ id: "on-bob", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "on-alice", senderId: alice.id, text: "!troll @alice" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id, alice.id]);

    await engine.processEvent(message({ id: "clear", senderId: alice.id, text: "!untroll all" }));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.isTrollAllEnabled(groupId)).toBe(false);
    expect(store.listTrollTargets("other-chat").map((row) => row.userId)).toEqual([bob.id]);
    expect(client.sent.at(-1)?.text).toBe(
      "@alice Troll list cleared. Troll all: off. Troll list is empty.",
    );

    const start = 8_000_000;
    await engine.processEvent(message({ id: "b1", senderId: bob.id, text: "no roast" }), start);
    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "no roast either" }),
      start + 1_000,
    );
    expect(client.sent.at(-1)?.text).toBe(
      "@alice Troll list cleared. Troll all: off. Troll list is empty.",
    );

    await engine.processEvent(message({ id: "empty-all", senderId: alice.id, text: "!UNTROLL ALL" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: off. Troll list is empty.");
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.listTrollTargets("other-chat").map((row) => row.userId)).toEqual([bob.id]);

    await engine.processEvent(message({ id: "on-bob-2", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "on-alice-2", senderId: owner.id, text: "!troll @alice" }));
    await engine.processEvent(
      message({
        id: "clear-alias",
        senderId: owner.id,
        text: "/untroll CLEAR",
        replyToSenderId: bob.id,
      }),
    );
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.getTrollTarget(groupId, bob.id)).toBeUndefined();
    expect(store.getTrollTarget(groupId, alice.id)).toBeUndefined();
    expect(store.listTrollTargets("other-chat").map((row) => row.userId)).toEqual([bob.id]);
    expect(client.sent.at(-1)?.text).toBe(
      "@owner Troll list cleared. Troll all: off. Troll list is empty.",
    );

    await engine.processEvent(message({ id: "on-bob-3", senderId: alice.id, text: "!troll @bob" }));
    await engine.processEvent(message({ id: "on-alice-3", senderId: alice.id, text: "!troll @alice" }));
    await engine.processEvent(message({ id: "bare", senderId: alice.id, text: "!untroll" }));
    expect(client.sent.at(-1)?.text).toBe(
      "@alice Still trolling. Enabled: @bob, @alice. !untroll @user or !troll off @user removes someone.",
    );
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id, alice.id]);
    await engine.processEvent(message({ id: "one", senderId: alice.id, text: "!untroll @bob" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([alice.id]);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll mode off for @bob. Enabled: @alice.");

    store.clearTrollTargets(groupId);
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.listTrollTargets("other-chat").map((row) => row.userId)).toEqual([bob.id]);
    store.clearTrollTargets(groupId);
    expect(store.listTrollTargets("other-chat").map((row) => row.userId)).toEqual([bob.id]);
  });

  it("roasts any speaker while !troll all is on, and !untroll all turns the flag off", async () => {
    const carol: XUser = { id: "u-carol", username: "carol", name: "Carol" };
    const { engine, client, store } = setup();
    client.addUser(carol);
    store.addTrollTarget("other-chat", bob.id, "bob");

    await engine.processEvent(
      message({
        id: "all",
        senderId: alice.id,
        text: "!troll all",
        replyToSenderId: bob.id,
      }),
    );
    expect(store.isTrollAllEnabled(groupId)).toBe(true);
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(client.sent.at(-1)?.text).toBe(
      "@alice Troll all: on. I'll reply when anyone talks in this chat. Troll list is empty.",
    );
    expect(client.sent.some((row) => row.text === momJoke("@alice", () => 0))).toBe(false);

    const start = 9_000_000;
    await engine.processEvent(
      message({ id: "c1", senderId: carol.id, sender: carol, text: "new here" }),
      start,
    );
    expect(client.sent.at(-1)?.text).toBe(momJoke("@carol", () => 0));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.getTrollAllState(groupId, carol.id)?.lastMs).toBe(start);

    await engine.processEvent(
      message({ id: "c2", senderId: carol.id, sender: carol, text: "still talking" }),
      start + 1_000,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@carol", () => 0))).toHaveLength(1);

    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "alice too" }),
      start + 1_000,
    );
    expect(client.sent.at(-1)?.text).toBe(momJoke("@alice", () => 0));

    await engine.processEvent(
      message({
        id: "bot",
        senderId: "bot-1",
        sender: { id: "bot-1", username: "modbot" },
        text: "I am the bot",
      }),
      start + 2_000,
    );
    expect(client.sent.at(-1)?.text).toBe(momJoke("@alice", () => 0));

    await engine.processEvent(
      message({
        id: "elsewhere",
        conversationId: "other-chat",
        senderId: carol.id,
        sender: carol,
        text: "different chat",
      }),
      start + 2_000,
    );
    expect(client.sent.at(-1)?.text).toBe(momJoke("@alice", () => 0));
    expect(store.isTrollAllEnabled("other-chat")).toBe(false);

    await engine.processEvent(
      message({ id: "c3", senderId: carol.id, sender: carol, text: "after the pause" }),
      start + TROLL_COOLDOWN_MS,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@carol", () => 0))).toHaveLength(2);

    await engine.processEvent(message({ id: "status", senderId: alice.id, text: "!troll" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: on. Troll list is empty.");
    expect(store.listTrollTargets(groupId)).toEqual([]);

    await engine.processEvent(message({ id: "name-bob", senderId: alice.id, text: "!troll @bob" }));
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id]);
    expect(store.isTrollAllEnabled(groupId)).toBe(true);
    await engine.processEvent(message({ id: "status-named", senderId: alice.id, text: "!TROLL" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: on. Enabled: @bob.");

    await engine.processEvent(message({ id: "again", senderId: owner.id, text: "/troll ALL" }));
    expect(store.isTrollAllEnabled(groupId)).toBe(true);
    expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([bob.id]);
    expect(client.sent.at(-1)?.text).toBe(
      "@owner Troll all: on. Already enabled. Enabled: @bob.",
    );

    const later = start + TROLL_COOLDOWN_MS * 2;
    await engine.processEvent(message({ id: "b1", senderId: bob.id, text: "bob talks" }), later);
    expect(client.sent.at(-1)?.text).toBe(momJoke("@bob", () => 0));
    expect(client.sent.filter((row) => row.text === momJoke("@bob", () => 0))).toHaveLength(1);

    await engine.processEvent(message({ id: "drop-bob", senderId: alice.id, text: "!untroll @bob" }));
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.isTrollAllEnabled(groupId)).toBe(true);
    expect(client.sent.at(-1)?.text).toBe(
      "@alice @bob is off the named list. Troll all: on, so they still get replies. Troll list is empty.",
    );
    await engine.processEvent(
      message({ id: "b2", senderId: bob.id, text: "still in cooldown" }),
      later + 1_000,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@bob", () => 0))).toHaveLength(1);
    await engine.processEvent(
      message({ id: "b3", senderId: bob.id, text: "still covered" }),
      later + TROLL_COOLDOWN_MS,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@bob", () => 0))).toHaveLength(2);

    await engine.processEvent(
      message({ id: "owner-status", senderId: owner.id, text: "!status" }),
      later + TROLL_COOLDOWN_MS + 1_000,
    );
    expect(client.sent.some((row) => /This chat:.*troll all/.test(row.text))).toBe(true);

    store.setTrollAllEnabled("other-chat", true);
    await engine.processEvent(message({ id: "stop", senderId: alice.id, text: "!untroll all" }));
    expect(store.isTrollAllEnabled(groupId)).toBe(false);
    expect(store.listTrollTargets(groupId)).toEqual([]);
    expect(store.isTrollAllEnabled("other-chat")).toBe(true);
    expect(store.listTrollTargets("other-chat").map((row) => row.userId)).toEqual([bob.id]);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: off. Troll list is empty.");

    const after = later + TROLL_COOLDOWN_MS * 2;
    await engine.processEvent(
      message({ id: "c4", senderId: carol.id, sender: carol, text: "quiet now" }),
      after,
    );
    await engine.processEvent(message({ id: "b4", senderId: bob.id, text: "also quiet" }), after);
    expect(client.sent.at(-1)?.text).toBe("@alice Troll all: off. Troll list is empty.");
  });

  it("does not roast a reply to the bot, a line aimed at the bot, or a !request answer", async () => {
    const llm = new MockLlmClient(JSON.stringify({ action: "ask", question: "Who is it for?" }));
    const { engine, client, store } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!troll @bob" }));

    const start = 11_000_000;
    const bobJokes = () => client.sent.filter((row) => row.text === momJoke("@bob", () => 0)).length;

    await engine.processEvent(
      message({
        id: "reply-bot",
        senderId: bob.id,
        text: "dice history please",
        replyToSenderId: "bot-1",
      }),
      start,
    );
    expect(bobJokes()).toBe(0);
    expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(0);

    await engine.processEvent(
      message({
        id: "reply-verified",
        senderId: bob.id,
        text: "still for the bot",
        replyTo: { senderId: "bot-1", verified: true },
      }),
      start + 1_000,
    );
    expect(bobJokes()).toBe(0);

    await engine.processEvent(
      message({ id: "at-bot", senderId: bob.id, text: "@modbot what about dice" }),
      start + 2_000,
    );
    expect(bobJokes()).toBe(0);

    await engine.processEvent(
      message({
        id: "mention",
        senderId: bob.id,
        text: "hey can you help",
        mentions: [{ username: "modbot", id: "bot-1" }],
      }),
      start + 3_000,
    );
    expect(bobJokes()).toBe(0);

    await engine.processEvent(
      message({ id: "ask", senderId: bob.id, text: "!ask how does dice work" }),
      start + 4_000,
    );
    expect(bobJokes()).toBe(0);
    expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(0);

    await engine.processEvent(
      message({
        id: "reply-alice",
        senderId: bob.id,
        text: "this is for alice",
        replyToSenderId: alice.id,
      }),
      start + 5_000,
    );
    expect(bobJokes()).toBe(1);

    const forgedAt = start + 5_000 + TROLL_COOLDOWN_MS;
    const sentBeforeForged = client.sent.length;
    await engine.processEvent(
      message({
        id: "forged",
        senderId: bob.id,
        text: "forged reply should still roast",
        replyTo: { senderId: "bot-1", verified: false },
      }),
      forgedAt,
    );
    expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(forgedAt);
    expect(client.sent.length).toBe(sentBeforeForged + 1);

    await engine.processEvent(message({ id: "all", senderId: owner.id, text: "!troll all" }));
    await engine.processEvent(
      message({
        id: "alice-reply",
        senderId: alice.id,
        text: "answering the bot",
        replyToSenderId: "bot-1",
      }),
      start + 6_000,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@alice", () => 0))).toHaveLength(0);
    await engine.processEvent(
      message({ id: "alice-chat", senderId: alice.id, text: "normal alice chat" }),
      start + 6_000,
    );
    expect(client.sent.filter((row) => row.text === momJoke("@alice", () => 0))).toHaveLength(1);

    await engine.processEvent(
      message({ id: "req", senderId: bob.id, text: "!request" }),
      forgedAt + 1_000,
    );
    await engine.processEvent(
      message({ id: "req-answer", senderId: bob.id, text: "a command that shows dice history" }),
      forgedAt + TROLL_COOLDOWN_MS,
    );
    expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(forgedAt);
    expect(client.sent.some((row) => row.text.includes("Who is it for?"))).toBe(true);
    const aliceAgainAt = forgedAt + TROLL_COOLDOWN_MS;
    await engine.processEvent(
      message({ id: "alice-still", senderId: alice.id, text: "alice keeps chatting" }),
      aliceAgainAt,
    );
    expect(store.getTrollAllState(groupId, alice.id)?.lastMs).toBe(aliceAgainAt);
  });

  it("keeps a migrated single-target row and still accepts another person", () => {
    const file = path.join(os.tmpdir(), `x-combot-troll-migrate-${process.pid}.sqlite`);
    const legacy = new Database(file);
    legacy.exec(`
      CREATE TABLE troll_targets (
        conversation_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        username TEXT,
        last_ms INTEGER NOT NULL DEFAULT 0,
        roast_next INTEGER NOT NULL DEFAULT 0
      );
    `);
    legacy
      .prepare(
        `INSERT INTO troll_targets (conversation_id, user_id, username, last_ms, roast_next)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(groupId, bob.id, "bob", 5_000, 1);
    legacy.close();

    try {
      const store = new Store(file);
      try {
        expect(store.listTrollTargets(groupId)).toEqual([
          { userId: bob.id, username: "bob", lastMs: 5_000, roastNext: 1 },
        ]);
        store.addTrollTarget(groupId, alice.id, "alice");
        expect(store.listTrollTargets(groupId).map((row) => row.userId)).toEqual([
          bob.id,
          alice.id,
        ]);
        expect(store.getTrollTarget(groupId, bob.id)?.lastMs).toBe(5_000);
      } finally {
        store.close();
      }

      const reopened = new Store(file);
      try {
        expect(reopened.listTrollTargets(groupId).map((row) => row.userId)).toEqual([
          bob.id,
          alice.id,
        ]);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}-wal`, { force: true });
      fs.rmSync(`${file}-shm`, { force: true });
    }
  });
});

describe("sanitizeTrollReply", () => {
  it("strips snowflakes and keeps the label", () => {
    const text = sanitizeTrollReply(
      `${snowflake} washed up. Second sentence stays. Third stays. Fourth is gone.`,
      "someone",
      [snowflake],
    );
    expect(text).not.toContain(snowflake);
    expect(text.toLowerCase()).toContain("someone");
    expect(text).not.toContain("Fourth");
  });
});
