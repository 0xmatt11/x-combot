import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ModerationEngine } from "../src/bot/engine.js";
import {
  chatLinkSignals,
  classicDmLinkSignals,
  containsLink,
  findLinks,
  buildLinkroastMessages,
  isStockLinkroastOpener,
  LINKROAST_COOLDOWN_MS,
  LINKROAST_MAX_CHARS,
  LINKROAST_MAX_TOKENS,
  LINKROAST_ON_ACK,
  LINKROAST_OPENER_LIMIT,
  LINKROAST_SYSTEM_PROMPT,
  LINKROAST_TEMPERATURE,
  LinkroastOpeners,
  linkroastFallback,
  messageHasRoastableLink,
  sanitizeLinkroastReply,
} from "../src/bot/linkroast.js";
import { chatEventToDm } from "../src/chat/normalize.js";
import { loadDefaults } from "../src/config.js";
import { MockLlmClient } from "../src/llm/mock.js";
import { OpenAiCompatibleClient } from "../src/llm/openai.js";
import { Store } from "../src/store.js";
import type { BotRuntimeConfig, DefaultsConfig, DmEvent, XUser } from "../src/types.js";
import { normalizeClassicDmEvent } from "../src/x/live-client.js";
import { MockXClient } from "../src/x/mock-client.js";

const alice: XUser = { id: "u-alice", username: "alice", name: "Alice" };
const bob: XUser = { id: "u-bob", username: "bob", name: "Bob" };
const owner: XUser = { id: "u-owner", username: "owner", name: "Owner" };
const groupId = "1578398451921985538";
const otherGroup = "1578398451921985539";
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

const FIRST_FALLBACK = linkroastFallback("@alice", () => 0);

/** Model replies in these tests are already 1 or 2 short sentences. */
function asShortRoast(line: string): string {
  return line;
}

describe("link detection", () => {
  it("matches any http(s) URL, www without a scheme, shortlinks, and x.com statuses", () => {
    expect(findLinks("https://x.com/alice/status/123")).toEqual([
      "https://x.com/alice/status/123",
    ]);
    expect(containsLink("http://www.x.com/alice/status/123")).toBe(true);
    expect(containsLink("https://twitter.com/alice/status/1234567890123456789")).toBe(true);
    expect(containsLink("https://www.twitter.com/alice/status/1?s=20")).toBe(true);
    expect(containsLink("https://mobile.twitter.com/alice/status/1")).toBe(true);
    expect(containsLink("https://mobile.x.com/alice/status/1")).toBe(true);
    expect(containsLink("https://x.com/i/status/99")).toBe(true);
    expect(containsLink("https://x.com/i/web/status/99")).toBe(true);
    expect(containsLink("see https://x.com/alice/status/42.")).toBe(true);
    expect(containsLink("(https://x.com/alice/status/42)")).toBe(true);
    expect(containsLink("www.x.com/bob/status/7")).toBe(true);
    expect(containsLink("HTTPS://X.COM/Alice/Status/99")).toBe(true);
    expect(findLinks("https://x.com/a/status/1 and https://twitter.com/b/status/2")).toEqual([
      "https://x.com/a/status/1",
      "https://twitter.com/b/status/2",
    ]);
    expect(containsLink("https://x.com/alice")).toBe(true);
    expect(containsLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(containsLink("https://t.co/abc123")).toBe(true);
    expect(containsLink("https://opensea.io/collection/milady")).toBe(true);
    expect(findLinks("see www.example.com/news.")).toEqual(["www.example.com/news"]);
    expect(containsLink("WWW.YouTube.com/watch?v=1")).toBe(true);
  });

  it("ignores bare domains, emails, and text with no URL", () => {
    expect(containsLink("example.com/status/123")).toBe(false);
    expect(containsLink("notx.com/user/status/1")).toBe(false);
    expect(containsLink("alice@example.com")).toBe(false);
    expect(containsLink("ftp://example.com/file")).toBe(false);
    expect(containsLink("just talking about status")).toBe(false);
    expect(containsLink("")).toBe(false);
    expect(containsLink("http://localhost/secret")).toBe(false);
  });

  it("reads classic URL entities and a referenced post id", () => {
    expect(
      classicDmLinkSignals({
        entities: {
          urls: [
            {
              url: "https://t.co/abc123",
              expanded_url: "https://www.youtube.com/watch?v=1",
              display_url: "youtube.com/watch",
            },
          ],
        },
        referenced_tweets: [{ id: snowflake }],
      }),
    ).toEqual({
      urls: [
        "https://t.co/abc123",
        "https://www.youtube.com/watch?v=1",
        "https://youtube.com/watch",
      ],
      statusIds: [snowflake],
    });
    expect(
      messageHasRoastableLink({
        text: "shared a post",
        linkSignals: { urls: [], statusIds: [snowflake] },
      }),
    ).toBe(true);
    expect(messageHasRoastableLink({ text: "hello" })).toBe(false);
  });

  it("reads Chat post and url cards, url entities, and ignores media", () => {
    expect(
      chatLinkSignals({
        content: {
          text: "look",
          attachments: [{ attachment_type: "post", rest_id: snowflake }],
        },
      }),
    ).toEqual({ urls: [], statusIds: [snowflake] });
    expect(
      chatLinkSignals({
        attachments: [
          { attachmentType: "post", postUrl: "https://x.com/alice/status/42" },
        ],
      }),
    ).toEqual({ urls: ["https://x.com/alice/status/42"], statusIds: [] });
    expect(
      chatLinkSignals({
        content: {
          attachments: [{ post: { rest_id: "99", post_url: "https://x.com/a/status/99" } }],
        },
      }),
    ).toEqual({ urls: ["https://x.com/a/status/99"], statusIds: ["99"] });
    const cardOnly = chatEventToDm(
      groupId,
      { id: "evt-empty", sender_id: alice.id },
      {
        type: "message",
        content: {
          contentType: "text",
          attachments: [{ attachmentType: "post", restId: snowflake }],
        },
      },
    );
    expect(cardOnly?.text).toBe("");
    expect(cardOnly?.linkSignals?.statusIds).toEqual([snowflake]);
    expect(
      chatLinkSignals({
        content: {
          text: "",
          attachments: [{ attachmentType: "url", url: "https://news.example.com/story" }],
        },
      }),
    ).toEqual({ urls: ["https://news.example.com/story"], statusIds: [] });
    expect(
      chatLinkSignals({
        content: {
          text: "no url in the text",
          entities: [{ type: "url", url: "https://opensea.io/item/1" }],
        },
      }),
    ).toEqual({ urls: ["https://opensea.io/item/1"], statusIds: [] });
    expect(
      chatLinkSignals({
        content: {
          text: "fwd",
          forwardedMessage: { messageText: "https://example.com/fwd" },
        },
      }),
    ).toEqual({ urls: ["https://example.com/fwd"], statusIds: [] });
    expect(
      chatLinkSignals({
        content: {
          text: "pic",
          attachments: [
            {
              attachmentType: "media",
              legacyMediaUrlHttps: "https://ton.x.com/i/ton/data/xchat_media/abc",
            },
          ],
        },
      }),
    ).toBeUndefined();
    expect(
      chatLinkSignals({
        content: {
          text: "lol",
          replyingToPreview: { text: "https://example.com/old" },
        },
      }),
    ).toBeUndefined();
    expect(
      chatLinkSignals({
        content: {
          text: "span only https://example.com/in-text",
          entities: [[0, 10, "url"]],
        },
      }),
    ).toBeUndefined();
  });
});

describe("link roast mode", () => {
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
    const engine = new ModerationEngine(store, client, runtime(), llm, {
      random: () => 0,
      // A link whose path contains "milady" also posts one still. Keep that on
      // the image path so the roast text stays the only chat line.
      milady: {
        async randomImage() {
          return {
            url: "https://memedepot.com/cdn-cgi/imagedelivery/naCPMwxXX46-hrE49eZovw/57b85cf0-f015-4285-ad1c-8a3ea4eda400/public",
          };
        },
      },
      fetchImage: async () => ({ bytes: Uint8Array.from([1, 2, 3]), mimeType: "image/png" }),
    });
    return { engine, client, store, llm };
  }

  it("toggles with a short ack and stays on across a new engine", async () => {
    const { engine, client, store } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!LiNkRoAsT oN" }));
    expect(store.isLinkroastEnabled(groupId)).toBe(true);
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
    ]);

    await engine.processEvent(message({ id: "again", senderId: bob.id, text: "!linkroast ON" }));
    expect(client.sent.at(-1)?.text).toBe("@bob Link roast is already on.");

    const restarted = new ModerationEngine(store, client, runtime(), undefined, { random: () => 0 });
    expect(store.isLinkroastEnabled(groupId)).toBe(true);
    await restarted.processEvent(
      message({ id: "off", senderId: alice.id, text: "/LINKROAST off" }),
    );
    expect(store.isLinkroastEnabled(groupId)).toBe(false);
    expect(client.sent.at(-1)?.text).toBe("@alice Link roast off.");

    await restarted.processEvent(message({ id: "off2", senderId: alice.id, text: "!linkroast off" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Link roast is already off.");
    await restarted.processEvent(message({ id: "bare", senderId: alice.id, text: "!linkroast" }));
    expect(client.sent.at(-1)?.text).toBe("@alice Use !linkroast on or !linkroast off.");
  });

  it("roasts a status link with the LLM and ignores text with no URL", async () => {
    const roast = asShortRoast("@alice your timeline called. It wants the group chat back.");
    const llm = new MockLlmClient(roast);
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 1_000_000;

    await engine.processEvent(
      message({
        id: "plain",
        senderId: alice.id,
        text: "follow me",
      }),
      start,
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(1);

    await engine.processEvent(
      message({
        id: "status",
        senderId: alice.id,
        text: `new post https://x.com/alice/status/${snowflake}`,
      }),
      start,
    );
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      roast,
    ]);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.[0]?.content).toMatch(/short vulgar roast/i);
    expect(llm.calls[0]?.[1]?.content).toMatch(/Do not start with the label/);
    expect(llm.calls[0]?.[1]?.content).not.toMatch(/unsolicited promo|just dropped a link/i);
    expect(llm.calls[0]?.[1]?.content).toContain("@alice");
    expect(llm.calls[0]?.[1]?.content ?? "").not.toContain(snowflake);
    expect(client.sent.some((row) => row.text.includes(snowflake))).toBe(false);
  });

  it("rate-limits one roast per user and still roasts someone else", async () => {
    const llm = new MockLlmClient([
      asShortRoast("@alice first roast stays."),
      asShortRoast("@bob gets a turn."),
      asShortRoast("@alice second roast stays."),
    ]);
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 2_000_000;

    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "https://x.com/alice/status/1" }),
      start,
    );
    await engine.processEvent(
      message({ id: "a2", senderId: alice.id, text: "https://twitter.com/alice/status/2" }),
      start + 10_000,
    );
    await engine.processEvent(
      message({ id: "b1", senderId: bob.id, text: "https://www.x.com/bob/status/3" }),
      start + 20_000,
    );
    await engine.processEvent(
      message({ id: "a3", senderId: alice.id, text: "https://mobile.twitter.com/alice/status/4" }),
      start + LINKROAST_COOLDOWN_MS,
    );

    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      asShortRoast("@alice first roast stays."),
      asShortRoast("@bob gets a turn."),
      asShortRoast("@alice second roast stays."),
    ]);
    expect(llm.calls).toHaveLength(3);
  });

  it("stops roasting when turned off and ignores the bot", async () => {
    const llm = new MockLlmClient("@alice should not be used after off");
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(message({ id: "off", senderId: alice.id, text: "!linkroast off" }));
    const start = 3_000_000;
    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "https://x.com/alice/status/9" }),
      start,
    );
    await engine.processEvent(
      message({
        id: "bot",
        senderId: "bot-1",
        sender: { id: "bot-1", username: "modbot" },
        text: "https://x.com/modbot/status/9",
      }),
      start,
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      "@alice Link roast off.",
    ]);
  });

  it("does not roast a different conversation", async () => {
    const llm = new MockLlmClient("@alice nope");
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(
      message({
        id: "other",
        senderId: alice.id,
        conversationId: otherGroup,
        text: "https://x.com/alice/status/5",
      }),
      4_000_000,
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent).toHaveLength(1);
  });

  it("uses a template when the completion fails or the LLM is off", async () => {
    const failing = new MockLlmClient([]);
    const { engine, client, store } = setup(failing);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 5_000_000;
    await engine.processEvent(
      message({ id: "a1", senderId: alice.id, text: "https://x.com/alice/status/11" }),
      start,
    );
    expect(client.sent.at(-1)?.text).toBe(`@alice ${FIRST_FALLBACK}`);
    expect(client.sent.at(-1)?.text.toLowerCase()).toMatch(/link|post|tweet|promo|status/);

    store.patchSettings(groupId, { llm_enabled: false });
    const quiet = new MockLlmClient("@alice the model should stay quiet");
    const engineOff = new ModerationEngine(store, client, runtime(), quiet, {
      random: () => 0,
    });
    await engineOff.processEvent(
      message({ id: "a2", senderId: alice.id, text: "https://twitter.com/alice/status/12" }),
      start + LINKROAST_COOLDOWN_MS,
    );
    expect(quiet.calls).toHaveLength(0);
    expect(client.sent.at(-1)?.text).toBe(`@alice ${FIRST_FALLBACK}`);
  });

  it("does not quote a message that trips the age filter", async () => {
    const llm = new MockLlmClient("@alice should not be called");
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(
      message({
        id: "bad",
        senderId: alice.id,
        text: "that teen show https://x.com/alice/status/8",
      }),
      6_000_000,
    );
    expect(llm.calls).toHaveLength(0);
    expect(client.sent.at(-1)?.text).toBe(`@alice ${FIRST_FALLBACK}`);
    expect(client.sent.at(-1)?.text.toLowerCase()).not.toContain("teen");
  });

  it("roasts generic URLs, shortlinks, www, profiles, and a shared post with no pasted URL", async () => {
    const llm = new MockLlmClient([
      asShortRoast("@alice youtube stays."),
      asShortRoast("@bob shortlink stays."),
      asShortRoast("@alice www stays."),
      asShortRoast("@bob profile stays."),
      asShortRoast("@alice card stays."),
      asShortRoast("@bob news stays."),
      asShortRoast("@alice entity stays."),
    ]);
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 7_000_000;
    const later = (step: number) => start + step * LINKROAST_COOLDOWN_MS;

    await engine.processEvent(
      message({
        id: "yt",
        senderId: alice.id,
        text: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      }),
      later(0),
    );
    await engine.processEvent(
      message({ id: "short", senderId: bob.id, text: "https://t.co/abc123" }),
      later(0),
    );
    await engine.processEvent(
      message({ id: "www", senderId: alice.id, text: "www.opensea.io/collection/milady" }),
      later(1),
    );
    await engine.processEvent(
      message({ id: "profile", senderId: bob.id, text: "https://x.com/bob" }),
      later(1),
    );
    await engine.processEvent(
      message({
        id: "card",
        senderId: alice.id,
        text: "look",
        linkSignals: { urls: [], statusIds: [snowflake] },
      }),
      later(2),
    );
    const shared = chatEventToDm(
      groupId,
      { id: "evt-share", sender_id: bob.id },
      {
        type: "message",
        senderId: bob.id,
        content: {
          contentType: "text",
          text: "card only",
          attachments: [{ attachmentType: "url", url: "https://news.example.com/story" }],
        },
      },
    );
    expect(shared?.text).toBe("card only");
    expect(shared?.linkSignals?.urls).toEqual(["https://news.example.com/story"]);
    await engine.processEvent(
      message({
        id: "evt-share",
        senderId: bob.id,
        text: shared?.text ?? "",
        linkSignals: shared?.linkSignals,
      }),
      later(2),
    );

    const classic = normalizeClassicDmEvent(
      {
        id: "dm-entity",
        event_type: "MessageCreate",
        dm_conversation_id: groupId,
        sender_id: alice.id,
        text: "via the card",
        entities: {
          urls: [{ expanded_url: "https://opensea.io/item/1" }],
        },
        referenced_tweets: [{ id: snowflake }],
      },
      new Map([[alice.id, alice]]),
    );
    expect(classic.linkSignals?.urls).toEqual(["https://opensea.io/item/1"]);
    expect(classic.linkSignals?.statusIds).toEqual([snowflake]);
    expect(classic.replyToSenderId).toBeUndefined();
    expect(containsLink(classic.text)).toBe(false);
    await engine.processEvent(
      message({
        id: "dm-entity",
        senderId: alice.id,
        text: classic.text ?? "",
        linkSignals: classic.linkSignals,
      }),
      later(3),
    );

    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      asShortRoast("@alice youtube stays."),
      asShortRoast("@bob shortlink stays."),
      asShortRoast("@alice www stays."),
      asShortRoast("@bob profile stays."),
      asShortRoast("@alice card stays."),
      asShortRoast("@bob news stays."),
      asShortRoast("@alice entity stays."),
    ]);
    expect(llm.calls).toHaveLength(7);
    expect(llm.calls[0]?.[1]?.content ?? "").not.toContain("youtube.com");
    expect(client.sent.some((row) => row.text.includes(snowflake))).toBe(false);
  });

  it("roasts a Sent a post card when the text has no URL", async () => {
    // chat-xdk decrypt of a share-sheet post. The chat UI labels this
    // "Sent a post" and draws the tweet preview from restId. message_text
    // is empty, and the ciphertext often has no http URL.
    const sentAPost = {
      type: "message",
      id: "msg-sent-a-post",
      senderId: alice.id,
      sequenceId: "9001",
      content: {
        contentType: "text",
        text: "",
        sentFrom: "shareSheet",
        attachments: [{ post: { restId: snowflake } }],
      },
      attachments: [{ attachmentType: "post", restId: snowflake }],
    };
    expect(chatLinkSignals({ content: sentAPost.content })).toEqual({
      urls: [],
      statusIds: [snowflake],
    });
    expect(chatLinkSignals({ attachments: sentAPost.attachments })).toEqual({
      urls: [],
      statusIds: [snowflake],
    });
    const event = chatEventToDm(
      groupId,
      { id: "evt-sent-a-post", sender_id: alice.id, sequence_id: "9001" },
      sentAPost,
    );
    expect(event?.text).toBe("");
    expect(containsLink(event?.text)).toBe(false);
    expect(event?.linkSignals).toEqual({ urls: [], statusIds: [snowflake] });

    const roast = asShortRoast("@alice that preview is not a conversation.");
    const llm = new MockLlmClient(roast);
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(
      message({
        id: event?.id ?? "evt-sent-a-post",
        senderId: alice.id,
        text: event?.text ?? "",
        linkSignals: event?.linkSignals,
      }),
      9_000_000,
    );
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      roast,
    ]);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.[1]?.content).toContain("(no caption)");
    expect(llm.calls[0]?.[1]?.content ?? "").not.toContain(snowflake);
  });

  it("does not roast a bang command that includes a URL", async () => {
    const { engine, client } = setup();
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 8_000_000;
    await engine.processEvent(
      message({
        id: "rules",
        senderId: alice.id,
        text: "!rules https://www.youtube.com/watch?v=1",
      }),
      start,
    );
    await engine.processEvent(
      message({
        id: "banana",
        senderId: alice.id,
        text: "!banana https://t.co/abc123",
      }),
      start + 1_000,
    );
    await engine.processEvent(
      message({
        id: "ask",
        senderId: bob.id,
        text: "/ask what is https://example.com/docs",
      }),
      start + 2_000,
    );
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      "@alice Be nice.",
      "@bob LLM replies are not configured. Set LLM_PROVIDER (openai, grok, or local) and the matching key/URL: OPENAI_API_KEY, XAI_API_KEY, or LLM_BASE_URL for a local server.",
    ]);

    await engine.processEvent(
      message({
        id: "mid",
        senderId: alice.id,
        text: "read !rules at https://example.com/docs",
      }),
      start + LINKROAST_COOLDOWN_MS,
    );
    expect(client.sent.at(-1)?.text).toBe(`@alice ${FIRST_FALLBACK}`);
  });

  it("does not roast a link or Sent a post replied to the bot", async () => {
    const llm = new MockLlmClient("This is the ask answer.");
    const { engine, client, store } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 11_000_000;
    const roastCalls = () =>
      llm.calls.filter((call) =>
        call.some((row) => row.content.includes("You write one short vulgar roast")),
      );

    await engine.processEvent(
      message({
        id: "reply-url",
        senderId: alice.id,
        text: "following up https://x.com/alice/status/11",
        replyToSenderId: "bot-1",
      }),
      start,
    );
    await engine.processEvent(
      message({
        id: "reply-share",
        senderId: alice.id,
        text: "",
        replyToSenderId: "bot-1",
        linkSignals: { urls: [], statusIds: [snowflake] },
      }),
      start + 1_000,
    );
    await engine.processEvent(
      message({
        id: "reply-preview",
        senderId: bob.id,
        text: "https://example.com/from-preview",
        replyTo: { senderId: "bot-1", verified: true },
      }),
      start + 1_000,
    );

    expect(roastCalls()).toHaveLength(0);
    expect(store.getLinkroastLastMs(groupId, alice.id)).toBeUndefined();
    expect(store.getLinkroastLastMs(groupId, bob.id)).toBeUndefined();
    expect(client.sent.some((row) => row.text.includes("This is the ask answer."))).toBe(true);
    expect(client.sent.some((row) => row.text.includes(FIRST_FALLBACK))).toBe(false);
    expect(client.sent.filter((row) => row.text.includes("This is the ask answer."))).toHaveLength(2);
  });

  it("does not roast a link aimed at the bot", async () => {
    const llm = new MockLlmClient("This is the ask answer.");
    const { engine, client, store } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 12_000_000;
    const roastCalls = () =>
      llm.calls.filter((call) =>
        call.some((row) => row.content.includes("You write one short vulgar roast")),
      );

    await engine.processEvent(
      message({
        id: "at-bot",
        senderId: alice.id,
        text: "@bot what is this https://example.com/story",
      }),
      start,
    );
    await engine.processEvent(
      message({
        id: "at-handle",
        senderId: bob.id,
        text: "look at this https://news.example.com/a @modbot",
        mentions: [{ username: "modbot" }],
      }),
      start,
    );

    expect(roastCalls()).toHaveLength(0);
    expect(store.getLinkroastLastMs(groupId, alice.id)).toBeUndefined();
    expect(store.getLinkroastLastMs(groupId, bob.id)).toBeUndefined();
    expect(client.sent.some((row) => row.text.includes("This is the ask answer."))).toBe(true);
    expect(client.sent.some((row) => row.text.includes(FIRST_FALLBACK))).toBe(false);
    expect(client.sent.some((row) => row.text.includes(snowflake))).toBe(false);
  });

  it("still roasts a plain link from a user", async () => {
    const roast = asShortRoast("@alice plain link stays.");
    const llm = new MockLlmClient(roast);
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(
      message({
        id: "plain",
        senderId: alice.id,
        text: "https://example.com/unsolicited",
      }),
      13_000_000,
    );
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      roast,
    ]);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.[0]?.content).toContain("You write one short vulgar roast");
  });

  it("is listed in the default help text and the readme command table", () => {
    const loaded = loadDefaults("config/default.yaml");
    expect(loaded.help).toMatch(/!linkroast on/);
    expect(loaded.help).toMatch(/!linkroast off/);
    expect(loaded.help).toMatch(/Sent a post/);
    expect(loaded.help).toMatch(/one short vulgar roast, 1 or 2 sentences/);
    expect(loaded.help).toMatch(/No XP/);
    expect(loaded.help).toMatch(/Skips links replied to the bot or aimed at the bot/);
    expect(loaded.help).toMatch(/One roast per message/);
    const readme = fs.readFileSync("README.md", "utf8");
    expect(readme).toMatch(
      /\| `!linkroast on` \| One short vulgar roast \(1–2 sentences, about 200 characters\) of any link or shared post, no XP/,
    );
    expect(readme).toMatch(/about 200 characters/);
    expect(readme).toMatch(/no XP/);
    expect(readme).toMatch(/random short line from a pool of canned roasts, also with no XP/);
    expect(readme).toMatch(/Sent a post/);
    expect(readme).toMatch(/skips links replied to the bot or aimed at the bot/i);
    expect(readme).toMatch(/t\.co/);
    expect(readme).toMatch(/referenced_tweets/);
    expect(readme).not.toMatch(/two-paragraph brutal roast/);
  });

  it("roasts several links in one message once", async () => {
    const roast = asShortRoast("@alice two urls, one roast.");
    const llm = new MockLlmClient([roast, asShortRoast("@alice should not be called.")]);
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(
      message({
        id: "both",
        senderId: alice.id,
        text: "https://example.com/a and also https://news.example.com/b",
      }),
      14_000_000,
    );
    expect(llm.calls).toHaveLength(1);
    expect(client.sent.map((row) => row.text)).toEqual([
      `@alice ${LINKROAST_ON_ACK}`,
      roast,
    ]);
  });

  it("does not add a link roast when troll already replied to that message", async () => {
    const llm = new MockLlmClient(asShortRoast("@alice the link roast should stay quiet."));
    const { engine, client } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    await engine.processEvent(message({ id: "troll", senderId: alice.id, text: "!troll @alice" }));
    await engine.processEvent(
      message({ id: "link", senderId: alice.id, text: "https://example.com/both" }),
      15_000_000,
    );
    const roastCalls = llm.calls.filter((call) =>
      call.some((row) => row.content.includes("You write one short vulgar roast")),
    );
    expect(roastCalls).toHaveLength(0);
    expect(client.sent.some((row) => row.text.includes("the link roast should stay quiet"))).toBe(
      false,
    );
    expect(client.sent.filter((row) => row.text.includes("https://"))).toHaveLength(0);
    expect(client.sent.length).toBe(3);
  });

  it("passes the previous opener, angle, and token cap into the next completion", async () => {
    const first = asShortRoast(
      "@alice Holy shit, that domain is cooked. The bookmarks are a separate crime.",
    );
    const second = asShortRoast("@alice Your taste filed for bankruptcy.");
    const llm = new MockLlmClient([first, second]);
    const { engine } = setup(llm);
    await engine.processEvent(message({ id: "on", senderId: alice.id, text: "!linkroast on" }));
    const start = 16_000_000;
    await engine.processEvent(
      message({ id: "one", senderId: alice.id, text: "https://example.com/one" }),
      start,
    );
    await engine.processEvent(
      message({ id: "two", senderId: bob.id, text: "https://example.com/two" }),
      start,
    );
    expect(llm.completeOptions[0]).toEqual({
      temperature: LINKROAST_TEMPERATURE,
      maxTokens: LINKROAST_MAX_TOKENS,
    });
    expect(llm.calls[0]?.[1]?.content).toMatch(/Roast angle:/);
    expect(llm.calls[0]?.[1]?.content).toMatch(/Opener style:/);
    expect(llm.calls[0]?.[1]?.content).not.toMatch(/Recent openers/);
    const followup = llm.calls[1]?.[1]?.content ?? "";
    expect(followup).toContain("Do not reuse these openers");
    expect(followup).toContain("Holy shit, that domain is cooked.");
    expect(followup).not.toContain("separate crime");
  });
});

describe("link roast copy", () => {
  it("asks for a short vulgar roast and does not prime the old lead-in", () => {
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(/1 or 2 short sentences/i);
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(/200 characters/);
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(/vulgar/i);
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(/never lead with the label/i);
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(/just dropped a link/i);
    expect(LINKROAST_SYSTEM_PROMPT).not.toMatch(/Someone just dropped a link/i);
    expect(LINKROAST_SYSTEM_PROMPT).not.toMatch(/exactly two paragraphs/i);
    expect(LINKROAST_SYSTEM_PROMPT).not.toMatch(/unsolicited promo/i);
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(
      /do not end the roast with XP, points, a score, or any gamification suffix/i,
    );
    expect(LINKROAST_SYSTEM_PROMPT).toMatch(/protected class/i);
    expect(LINKROAST_SYSTEM_PROMPT).not.toMatch(/-1\s*xp/i);
    const messages = buildLinkroastMessages({
      label: "@alice",
      latest: "look at this",
      angle: "Insult the destination.",
      openerStyle: "Open on a swear. Not their name.",
      recentOpeners: ["Holy shit, that domain is cooked."],
    });
    expect(messages[1]?.content).toMatch(/1 or 2 short sentences/i);
    expect(messages[1]?.content).toMatch(/Do not start with the label/);
    expect(messages[1]?.content).toMatch(/Insult the destination/);
    expect(messages[1]?.content).toMatch(/Do not reuse these openers/);
    expect(messages[1]?.content).toContain("Holy shit, that domain is cooked.");
    expect(messages[1]?.content).not.toMatch(/brutal two-paragraph|unsolicited promo|without asking/i);
    expect(messages[1]?.content).toMatch(/XP, points, or score suffix/);
  });

  it("canned roasts are short, vulgar, and do not share an opener", () => {
    const seen = new Set<string>();
    const firstWords = new Set<string>();
    for (let i = 0; i < 24; i++) {
      const text = linkroastFallback("@alice", () => (i + 0.01) / 24);
      expect(text.length).toBeLessThanOrEqual(LINKROAST_MAX_CHARS);
      expect(text.length).toBeGreaterThan(20);
      expect(text.startsWith("@alice")).toBe(false);
      expect(isStockLinkroastOpener(text)).toBe(false);
      expect(text).not.toMatch(/-?\d+\s*xp|\bxp\b|\d+\s*points?\b|\bpts\b/i);
      expect(text).not.toMatch(/\n\n/);
      expect(sanitizeLinkroastReply(text, "@alice", [], () => 0)).toBe(text);
      expect(seen.has(text)).toBe(false);
      seen.add(text);
      firstWords.add(text.split(/\s+/)[0] ?? "");
    }
    expect(seen.size).toBe(24);
    expect(firstWords.size).toBeGreaterThanOrEqual(16);
  });
});

describe("sanitizeLinkroastReply", () => {
  it("strips snowflakes and URLs and keeps at most two sentences", () => {
    const text = sanitizeLinkroastReply(
      `${snowflake} posted https://www.youtube.com/watch?v=1 and https://x.com/alice/status/${snowflake} again. Second sentence stays. Third stays in the next paragraph.`,
      "@alice",
      [snowflake],
    );
    expect(text).not.toContain(snowflake);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text.toLowerCase()).not.toContain("@alice");
    expect(text).toMatch(/Second sentence stays/);
    expect(text).not.toMatch(/Third stays/);
    expect(text.length).toBeLessThanOrEqual(LINKROAST_MAX_CHARS);
  });

  it("drops a trailing score, a stock lead-in, and anything after two sentences", () => {
    const text = sanitizeLinkroastReply(
      "@alice just dropped a link in here without asking. Your taste is actual dogshit. This second sentence stays. This fourth sentence is gone.\n\n-1 xp",
      "@alice",
    );
    expect(text).toBe("Your taste is actual dogshit. This second sentence stays.");
    expect(text).not.toMatch(/dropped a link|unsolicited|-1\s*xp/i);
    expect(text).not.toContain("fourth");
    expect(text.length).toBeLessThanOrEqual(LINKROAST_MAX_CHARS);
  });

  it("keeps a short one-line reply and does not glue the label on the front", () => {
    const text = sanitizeLinkroastReply("That domain is dogshit. -1 xp", "@alice", [], () => 0);
    expect(text).toBe("That domain is dogshit.");
    expect(text.startsWith("@alice")).toBe(false);
    expect(text).not.toMatch(/-?\d+\s*xp|\bxp\b|\d+\s*points?\b/i);
  });

  it("trims a long roast at a sentence boundary inside 200 characters", () => {
    const text = sanitizeLinkroastReply(
      `@alice ${"absolutely ".repeat(40)}gross.`,
      "@alice",
    );
    expect(text.length).toBeLessThanOrEqual(LINKROAST_MAX_CHARS);
    expect(text.length).toBeGreaterThan(20);
    expect(text.endsWith("absolutely")).toBe(true);
    expect(text).not.toContain("gross");
    expect(text.endsWith("absolut")).toBe(false);
  });
});

describe("link roast opener memory", () => {
  it("keeps the last 20 openers per chat and forgets the rest", () => {
    const memory = new LinkroastOpeners();
    for (let i = 0; i < LINKROAST_OPENER_LIMIT + 5; i++) {
      memory.remember("chat-a", `Opener ${i} is unique. The rest of roast ${i} stays out.`);
    }
    memory.remember("chat-b", "Other chat opener stays.");
    const recent = memory.recent("chat-a");
    expect(recent).toHaveLength(LINKROAST_OPENER_LIMIT);
    expect(recent[0]).toBe("Opener 5 is unique.");
    expect(recent.at(-1)).toBe(`Opener ${LINKROAST_OPENER_LIMIT + 4} is unique.`);
    expect(recent.some((line) => line.includes("stays out"))).toBe(false);
    expect(memory.recent("chat-b")).toEqual(["Other chat opener stays."]);
  });
});

describe("link roast completion budget", () => {
  it("sends a higher temperature and a low max_tokens", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const client = new OpenAiCompatibleClient({
      apiKey: "test",
      baseUrl: "https://api.x.ai/v1",
      model: "grok-4.6",
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "That domain is dogshit." } }] }),
          { status: 200 },
        );
      },
    });
    const text = await client.complete(
      buildLinkroastMessages({ label: "@alice", latest: "look" }),
      { temperature: LINKROAST_TEMPERATURE, maxTokens: LINKROAST_MAX_TOKENS },
    );
    expect(text).toBe("That domain is dogshit.");
    expect(bodies[0]?.temperature).toBe(LINKROAST_TEMPERATURE);
    expect(bodies[0]?.max_tokens).toBe(LINKROAST_MAX_TOKENS);
    expect(LINKROAST_TEMPERATURE).toBeGreaterThan(0.4);
    expect(LINKROAST_MAX_TOKENS).toBeLessThanOrEqual(80);
  });
});
