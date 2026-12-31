import { describe, expect, it } from "vitest";
import {
  isAdmin,
  parseCommand,
  parseLlmWake,
  parseUnknownBang,
  parseUserRef,
  renderTemplate,
} from "../src/bot/parser.js";

describe("parseCommand", () => {
  it("parses public help and rules commands", () => {
    expect(parseCommand("!help")).toEqual({ name: "help" });
    expect(parseCommand("/rules")).toEqual({ name: "rules" });
    expect(parseCommand("  !HELP  ")).toEqual({ name: "help" });
    expect(parseCommand("!help all")).toEqual({ name: "help", all: true });
    expect(parseCommand("!HELP ALL please")).toEqual({ name: "help", all: true });
    expect(parseCommand("/help all")).toEqual({ name: "help", all: true });
    expect(parseCommand("!commands")).toEqual({ name: "help", all: true });
    expect(parseCommand("/COMMANDS")).toEqual({ name: "help", all: true });
    expect(parseCommand("!help please")).toEqual({ name: "help" });
    expect(parseUnknownBang("!commands")).toBeUndefined();
    expect(parseUnknownBang("!help")).toBeUndefined();
  });

  it("parses !status like other bangs and ignores extra words", () => {
    expect(parseCommand("!status")).toEqual({ name: "status" });
    expect(parseCommand("!STATUS")).toEqual({ name: "status" });
    expect(parseCommand("  /Status  ")).toEqual({ name: "status" });
    expect(parseCommand("!status please")).toEqual({ name: "status" });
    expect(parseUnknownBang("!status")).toBeUndefined();
    expect(parseUnknownBang("/STATUS now")).toBeUndefined();
  });

  it("returns undefined for plain chat", () => {
    expect(parseCommand("hello there")).toBeUndefined();
    expect(parseCommand("")).toBeUndefined();
    expect(parseCommand(undefined)).toBeUndefined();
    expect(parseCommand("!unknown-cmd")).toBeUndefined();
  });

  it("parses !warn with username, id, and reason", () => {
    expect(parseCommand("!warn @alice spamming links")).toEqual({
      name: "warn",
      target: { raw: "@alice", username: "alice" },
      reason: "spamming links",
    });
    expect(parseCommand("!warn 1234567890")).toEqual({
      name: "warn",
      target: { raw: "1234567890", id: "1234567890" },
    });
  });

  it("parses delete with optional event id", () => {
    expect(parseCommand("!del")).toEqual({ name: "del" });
    expect(parseCommand("!del 1582838499983564806")).toEqual({
      name: "del",
      eventId: "1582838499983564806",
    });
    expect(parseCommand("!del not-an-id")).toBeUndefined();
  });

  it("parses any !purge count, not only 25, 50, and 100", () => {
    expect(parseCommand("!purge 25")).toEqual({ name: "purge", count: 25 });
    expect(parseCommand("!purge 50")).toEqual({ name: "purge", count: 50 });
    expect(parseCommand("!purge 100")).toEqual({ name: "purge", count: 100 });
    expect(parseCommand("!PURGE 7")).toEqual({ name: "purge", count: 7 });
    expect(parseCommand("/purge 25")).toEqual({ name: "purge", count: 25 });
    expect(parseCommand("!purge 101")).toEqual({ name: "purge", count: 100, capped: true });
    expect(parseCommand("!purge 200")).toEqual({ name: "purge", count: 100, capped: true });
    expect(parseCommand("!purge 999999")).toEqual({ name: "purge", count: 100, capped: true });
    expect(parseCommand("!purge")).toEqual({ name: "purge" });
    expect(parseCommand("!purge 0")).toEqual({ name: "purge" });
    expect(parseCommand("!purge -5")).toEqual({ name: "purge" });
    expect(parseCommand("!purge abc")).toEqual({ name: "purge" });
    expect(parseCommand("!purge 25 please")).toEqual({ name: "purge" });
    expect(parseUnknownBang("!purge")).toBeUndefined();
    expect(parseUnknownBang("!purge 25")).toBeUndefined();
    expect(parseUnknownBang("!purge nope")).toBeUndefined();
  });

  it("parses notes and get", () => {
    expect(parseCommand("!note")).toEqual({ name: "note" });
    expect(parseCommand("!note topic")).toEqual({ name: "note", key: "topic" });
    expect(parseCommand("!note topic remember the meetup")).toEqual({
      name: "note",
      key: "topic",
      value: "remember the meetup",
    });
    expect(parseCommand("!get topic")).toEqual({ name: "get", key: "topic" });
  });

  it("parses a user command with no args so a reply can supply the target", () => {
    expect(parseCommand("!warn")).toEqual({ name: "warn" });
    expect(parseCommand("/warn")).toEqual({ name: "warn" });
    expect(parseCommand("!kick")).toEqual({ name: "kick" });
    expect(parseCommand("/kick")).toEqual({ name: "kick" });
    expect(parseCommand("!warns")).toEqual({ name: "warns" });
    expect(parseCommand("!unwarn")).toEqual({ name: "unwarn" });
    expect(parseCommand("!mute")).toEqual({ name: "mute" });
    expect(parseCommand("/unmute")).toEqual({ name: "unmute" });
    expect(parseCommand("!admin")).toEqual({ name: "admin" });
    expect(parseCommand("/ADMIN")).toEqual({ name: "admin" });
    expect(parseCommand("!admin help")).toEqual({ name: "admin" });
    expect(parseUnknownBang("!admin")).toBeUndefined();
    expect(parseCommand("!admin add")).toEqual({ name: "admin", action: "add" });
    expect(parseCommand("!admin remove")).toEqual({ name: "admin", action: "remove" });
    expect(parseCommand("!warn !!!")).toBeUndefined();
    expect(parseCommand("!audit")).toEqual({ name: "audit" });
    expect(parseCommand("!auditlog 5")).toEqual({ name: "audit", count: 5 });
    expect(parseCommand("/auditlog")).toEqual({ name: "audit" });
    expect(parseUnknownBang("!audit")).toBeUndefined();
    expect(parseCommand("!del")).toEqual({ name: "del" });
    expect(parseCommand("!note")).toEqual({ name: "note" });
  });

  it("parses mute, kick, admin, and set", () => {
    expect(parseCommand("!mute @bob 15")).toEqual({
      name: "mute",
      target: { raw: "@bob", username: "bob" },
      minutes: 15,
    });
    expect(parseCommand("!kick @bob being rude")).toEqual({
      name: "kick",
      target: { raw: "@bob", username: "bob" },
      reason: "being rude",
    });
    expect(parseCommand("!admin add @carol")).toEqual({
      name: "admin",
      action: "add",
      target: { raw: "@carol", username: "carol" },
    });
    expect(parseCommand("!set warn_limit 4")).toEqual({
      name: "set",
      key: "warn_limit",
      value: "4",
    });
  });

  it("parses !boobs case-insensitively and keeps extra text off the query", () => {
    expect(parseCommand("!boobs")).toEqual({ name: "boobs" });
    expect(parseCommand("!BOOBS")).toEqual({ name: "boobs" });
    expect(parseCommand("  /boobs  ")).toEqual({ name: "boobs" });
    expect(parseCommand("!boobs teen")).toEqual({ name: "boobs", extra: "teen" });
    expect(parseCommand("!boobs please")).toEqual({ name: "boobs", extra: "please" });
  });

  it("parses !imagine and keeps the prompt text", () => {
    expect(parseCommand("!imagine a neon cat in a cyberpunk alley")).toEqual({
      name: "imagine",
      prompt: "a neon cat in a cyberpunk alley",
    });
    expect(parseCommand("  /IMAGINE   a neon cat  ")).toEqual({
      name: "imagine",
      prompt: "a neon cat",
    });
    expect(parseCommand("!imagine")).toEqual({ name: "imagine", prompt: "" });
    expect(parseCommand("!imagine   ")).toEqual({ name: "imagine", prompt: "" });
    expect(parseUnknownBang("!imagine a cat")).toBeUndefined();
  });

  it("parses !video and keeps the prompt text", () => {
    expect(parseCommand("!video a paper boat in the rain")).toEqual({
      name: "video",
      prompt: "a paper boat in the rain",
    });
    expect(parseCommand("  /VIDEO   a paper boat  ")).toEqual({
      name: "video",
      prompt: "a paper boat",
    });
    expect(parseCommand("!video")).toEqual({ name: "video", prompt: "" });
    expect(parseCommand("!video   ")).toEqual({ name: "video", prompt: "" });
    expect(parseUnknownBang("!video a boat")).toBeUndefined();
  });

  it("parses !voice and keeps the text, including a leading voice id", () => {
    expect(parseCommand("!voice hello from the group")).toEqual({
      name: "voice",
      prompt: "hello from the group",
    });
    expect(parseCommand("  /VOICE   eve hello there  ")).toEqual({
      name: "voice",
      prompt: "eve hello there",
    });
    expect(parseCommand("!voice --voice=ara hello")).toEqual({
      name: "voice",
      prompt: "--voice=ara hello",
    });
    expect(parseCommand("!voice")).toEqual({ name: "voice", prompt: "" });
    expect(parseCommand("!voice   ")).toEqual({ name: "voice", prompt: "" });
    expect(parseUnknownBang("!voice hello")).toBeUndefined();
  });

  it("parses !ass and does not run retired !booty", () => {
    expect(parseCommand("!ass")).toEqual({ name: "ass" });
    expect(parseCommand("!ASS")).toEqual({ name: "ass" });
    expect(parseCommand("!ass teen")).toEqual({ name: "ass", extra: "teen" });
    expect(parseCommand("  /booty  ")).toBeUndefined();
    expect(parseCommand("!Booty")).toBeUndefined();
    expect(parseCommand("!booties")).toBeUndefined();
    expect(parseCommand("!BOOTIES")).toBeUndefined();
    expect(parseCommand("!booty please")).toBeUndefined();
    expect(parseCommand("!booties please")).toBeUndefined();
    expect(parseUnknownBang("!booties")).toBeUndefined();
    expect(parseUnknownBang("!booty extra")).toBeUndefined();
  });

  it("parses !cheese and keeps extra text off the search query", () => {
    expect(parseCommand("!cheese")).toEqual({ name: "cheese" });
    expect(parseCommand("!CHEESE")).toEqual({ name: "cheese" });
    expect(parseCommand("  /cheese  ")).toEqual({ name: "cheese" });
    expect(parseCommand("!cheese please")).toEqual({ name: "cheese", extra: "please" });
    expect(parseCommand("!cheese a kitten made of cheese")).toEqual({
      name: "cheese",
      extra: "a kitten made of cheese",
    });
    expect(parseUnknownBang("!cheese")).toBeUndefined();
    expect(parseUnknownBang("!cheese please")).toBeUndefined();
  });

  it("parses !meow with an optional picture count", () => {
    expect(parseCommand("!meow")).toEqual({ name: "meow" });
    expect(parseCommand("!MEOW")).toEqual({ name: "meow" });
    expect(parseCommand("  /meow  ")).toEqual({ name: "meow" });
    expect(parseCommand("!meow 1")).toEqual({ name: "meow", count: 1 });
    expect(parseCommand("/meow 5")).toEqual({ name: "meow", count: 5 });
    expect(parseCommand("!meow 100")).toEqual({ name: "meow", count: 100 });
    expect(parseCommand("!meow 101")).toEqual({ name: "meow", count: 100, capped: true });
    expect(parseCommand("!meow 500")).toEqual({ name: "meow", count: 100, capped: true });
    expect(parseCommand(`!meow ${"9".repeat(30)}`)).toEqual({ name: "meow", count: 100, capped: true });
    expect(parseCommand("!meow 0")).toEqual({ name: "meow", extra: "0" });
    expect(parseCommand("!meow 01")).toEqual({ name: "meow", extra: "01" });
    expect(parseCommand("!meow -3")).toEqual({ name: "meow", extra: "-3" });
    expect(parseCommand("!meow 1.5")).toEqual({ name: "meow", extra: "1.5" });
    expect(parseCommand("!meow please")).toEqual({ name: "meow", extra: "please" });
    expect(parseCommand("!meow orange tabby")).toEqual({ name: "meow", extra: "orange tabby" });
    expect(parseCommand("!meow 5 please")).toEqual({ name: "meow", extra: "5 please" });
    expect(parseUnknownBang("!meow")).toBeUndefined();
    expect(parseUnknownBang("!meow 5")).toBeUndefined();
    expect(parseUnknownBang("!meow please")).toBeUndefined();
  });

  it("parses !milady with an optional picture count", () => {
    expect(parseCommand("!milady")).toEqual({ name: "milady" });
    expect(parseCommand("!MILADY")).toEqual({ name: "milady" });
    expect(parseCommand("!Milady")).toEqual({ name: "milady" });
    expect(parseCommand("!MiLaDy")).toEqual({ name: "milady" });
    expect(parseCommand("/Milady")).toEqual({ name: "milady" });
    expect(parseCommand("!Milady 2")).toEqual({ name: "milady", count: 2 });
    expect(parseCommand("  /milady  ")).toEqual({ name: "milady" });
    expect(parseCommand("!milady 1")).toEqual({ name: "milady", count: 1 });
    expect(parseCommand("/milady 5")).toEqual({ name: "milady", count: 5 });
    expect(parseCommand("!milady 100")).toEqual({ name: "milady", count: 100 });
    expect(parseCommand("!milady 101")).toEqual({ name: "milady", count: 100, capped: true });
    expect(parseCommand("!milady 500")).toEqual({ name: "milady", count: 100, capped: true });
    expect(parseCommand(`!milady ${"9".repeat(30)}`)).toEqual({ name: "milady", count: 100, capped: true });
    expect(parseCommand("!milady 0")).toEqual({ name: "milady", extra: "0" });
    expect(parseCommand("!milady 01")).toEqual({ name: "milady", extra: "01" });
    expect(parseCommand("!milady -3")).toEqual({ name: "milady", extra: "-3" });
    expect(parseCommand("!milady 1.5")).toEqual({ name: "milady", extra: "1.5" });
    expect(parseCommand("!milady please")).toEqual({ name: "milady", extra: "please" });
    expect(parseCommand("!milady background red")).toEqual({
      name: "milady",
      extra: "background red",
    });
    expect(parseCommand("!milady 5 please")).toEqual({ name: "milady", extra: "5 please" });
    expect(parseUnknownBang("!milady")).toBeUndefined();
    expect(parseUnknownBang("!milady 5")).toBeUndefined();
    expect(parseUnknownBang("!milady please")).toBeUndefined();
  });

  it("does not register !undertow", () => {
    expect(parseCommand("!undertow")).toBeUndefined();
    expect(parseCommand("!UNDERTOW")).toBeUndefined();
    expect(parseCommand("  /undertow  ")).toBeUndefined();
    expect(parseUnknownBang("!undertow")).toEqual({ token: "!undertow", args: "" });
    expect(parseUnknownBang("!undertow please")).toEqual({ token: "!undertow", args: "please" });
  });

  it("parses !fathom and keeps extra text off the lookup", () => {
    expect(parseCommand("!fathom")).toEqual({ name: "fathom" });
    expect(parseCommand("!FATHOM")).toEqual({ name: "fathom" });
    expect(parseCommand("  /fathom  ")).toEqual({ name: "fathom" });
    expect(parseCommand("!fathom please")).toEqual({ name: "fathom", extra: "please" });
    expect(parseCommand("!fathom background red")).toEqual({
      name: "fathom",
      extra: "background red",
    });
    expect(parseUnknownBang("!fathom")).toBeUndefined();
    expect(parseUnknownBang("!fathom please")).toBeUndefined();
  });

  it("parses xp, level, rank, and the leaderboard aliases", () => {
    expect(parseCommand("!xp")).toEqual({ name: "xp" });
    expect(parseCommand("/level")).toEqual({ name: "xp" });
    expect(parseCommand("!RANK @bob")).toEqual({
      name: "xp",
      target: { raw: "@bob", username: "bob" },
    });
    expect(parseCommand("!top")).toEqual({ name: "top" });
    expect(parseCommand("/toplvl")).toEqual({ name: "top" });
    expect(parseCommand("!leaderboard")).toEqual({ name: "leaderboard" });
    expect(parseUnknownBang("!xp")).toBeUndefined();
    expect(parseUnknownBang("!top")).toBeUndefined();
  });

  it("parses !dice with optional notation and a slash alias", () => {
    expect(parseCommand("!dice")).toEqual({ name: "dice" });
    expect(parseCommand("  /DICE  ")).toEqual({ name: "dice" });
    expect(parseCommand("!dice 2d20")).toEqual({ name: "dice", notation: "2d20" });
    expect(parseCommand("!dice 1d6+2")).toEqual({ name: "dice", notation: "1d6+2" });
  });

  it("parses rps, coinflip, 8ball, and the games menu", () => {
    expect(parseCommand("!rps")).toEqual({ name: "rps" });
    expect(parseCommand("!rps ROCK")).toEqual({ name: "rps", choice: "ROCK" });
    expect(parseCommand("/rps s")).toEqual({ name: "rps", choice: "s" });
    expect(parseCommand("!coinflip")).toEqual({ name: "coinflip" });
    expect(parseCommand("!flip heads")).toEqual({ name: "coinflip", call: "heads" });
    expect(parseCommand("/COINFLIP tails")).toEqual({ name: "coinflip", call: "tails" });
    expect(parseCommand("!8ball")).toEqual({ name: "eightball" });
    expect(parseCommand("!8ball will it rain?")).toEqual({
      name: "eightball",
      question: "will it rain?",
    });
    expect(parseCommand("/eightball  really?")).toEqual({
      name: "eightball",
      question: "really?",
    });
    expect(parseCommand("!games")).toEqual({ name: "games" });
    expect(parseCommand("  /GAMES  ")).toEqual({ name: "games" });
    expect(parseCommand("!games extra")).toEqual({ name: "games" });
    expect(parseCommand("!minesweeper")).toEqual({ name: "minesweeper" });
    expect(parseCommand("/MINESWEEPER easy")).toEqual({ name: "minesweeper", args: "easy" });
    expect(parseCommand("!minesweeper r B3")).toEqual({ name: "minesweeper", args: "r B3" });
    expect(parseCommand("!minesweeper f C2")).toEqual({ name: "minesweeper", args: "f C2" });
  });

  it("parses word and solo games", () => {
    expect(parseCommand("!wordle")).toEqual({ name: "wordle" });
    expect(parseCommand("/WORDLE crane")).toEqual({ name: "wordle", guess: "crane" });
    expect(parseCommand("!anagram diamond")).toEqual({ name: "anagram", guess: "diamond" });
    expect(parseCommand("!scramble")).toEqual({ name: "scramble" });
    expect(parseCommand("!guess 12")).toEqual({ name: "guess", guess: "12" });
    expect(parseCommand("/higherlower higher")).toEqual({
      name: "higherlower",
      call: "higher",
    });
    expect(parseCommand("!wouldyourather B")).toEqual({
      name: "wouldyourather",
      choice: "B",
    });
    expect(parseCommand("!truthordare truth")).toEqual({
      name: "truthordare",
      mode: "truth",
    });
    expect(parseUnknownBang("!wordle crane")).toBeUndefined();
    expect(parseUnknownBang("!anagram")).toBeUndefined();
    expect(parseUnknownBang("!scramble frog")).toBeUndefined();
    expect(parseUnknownBang("!guess")).toBeUndefined();
    expect(parseUnknownBang("!higherlower")).toBeUndefined();
    expect(parseUnknownBang("!wouldyourather")).toBeUndefined();
    expect(parseUnknownBang("!truthordare dare")).toBeUndefined();
  });

  it("parses multiplayer games and keeps them off the unknown-command path", () => {
    expect(parseCommand("!tictactoe")).toEqual({ name: "tictactoe" });
    expect(parseCommand("/tictactoe @bob")).toEqual({ name: "tictactoe", args: "@bob" });
    expect(parseCommand("!connect4 4")).toEqual({ name: "connect4", args: "4" });
    expect(parseCommand("!duel attack")).toEqual({ name: "duel", args: "attack" });
    expect(parseCommand("/hangman start")).toEqual({ name: "hangman", args: "start" });
    expect(parseCommand("!story Once upon a time.")).toEqual({
      name: "story",
      args: "Once upon a time.",
    });
    expect(parseUnknownBang("!tictactoe @bob")).toBeUndefined();
    expect(parseUnknownBang("!connect4")).toBeUndefined();
    expect(parseUnknownBang("!duel")).toBeUndefined();
    expect(parseUnknownBang("!hangman e")).toBeUndefined();
    expect(parseUnknownBang("/story stop")).toBeUndefined();
  });

  it("parses casino games instead of leaving them unknown", () => {
    expect(parseCommand("!slots")).toEqual({ name: "slots", args: "" });
    expect(parseCommand("!slot xp 10")).toEqual({ name: "slots", args: "xp 10" });
    expect(parseCommand("!blackjack")).toEqual({ name: "blackjack", args: "" });
    expect(parseCommand("/BJ hit")).toEqual({ name: "blackjack", args: "hit" });
    expect(parseCommand("!blackjack stand")).toEqual({ name: "blackjack", args: "stand" });
    expect(parseCommand("!poker draw 1 3")).toEqual({ name: "poker", args: "draw 1 3" });
    expect(parseCommand("!roulette red 10")).toEqual({ name: "roulette", args: "red 10" });
    expect(parseCommand("!crash out")).toEqual({ name: "crash", args: "out" });
    expect(parseCommand("!crash auto 2.5")).toEqual({ name: "crash", args: "auto 2.5" });
    expect(parseCommand("!trivia")).toEqual({ name: "trivia", args: "" });
    expect(parseCommand("/quiz b")).toEqual({ name: "trivia", args: "b" });
    expect(parseCommand("!ship @alice @bob")).toEqual({ name: "ship", args: "@alice @bob" });
    expect(parseCommand("!ship Matt Milady")).toEqual({ name: "ship", args: "Matt Milady" });
    expect(parseCommand("!hit")).toEqual({ name: "hit", args: "" });
    expect(parseCommand("!stand")).toEqual({ name: "stand", args: "" });
    expect(parseUnknownBang("!blackjack")).toBeUndefined();
    expect(parseUnknownBang("!slots xp 10")).toBeUndefined();
    expect(parseUnknownBang("!poker")).toBeUndefined();
    expect(parseUnknownBang("!roulette 17")).toBeUndefined();
    expect(parseUnknownBang("!crash")).toBeUndefined();
    expect(parseUnknownBang("!trivia a")).toBeUndefined();
    expect(parseUnknownBang("!ship @alice")).toBeUndefined();
    expect(parseUnknownBang("!hit")).toBeUndefined();
    expect(parseUnknownBang("!stand")).toBeUndefined();
  });

  it("parses LLM ask, summarize, and analyze commands", () => {
    expect(parseCommand("!ask what did we decide?")).toEqual({
      name: "ask",
      prompt: "what did we decide?",
    });
    expect(parseCommand("/summarize")).toEqual({ name: "summarize" });
    expect(parseCommand("!summarize focus on deadlines")).toEqual({
      name: "summarize",
      prompt: "focus on deadlines",
    });
    expect(parseCommand("!analyze who owns the launch?")).toEqual({
      name: "analyze",
      prompt: "who owns the launch?",
    });
    expect(parseCommand("!ask")).toEqual({ name: "ask", prompt: "" });
  });
});

describe("parseUnknownBang", () => {
  it("captures invented bang commands and their arguments", () => {
    expect(parseUnknownBang("!diediesillygoat")).toEqual({
      token: "!diediesillygoat",
      args: "",
    });
    expect(parseUnknownBang("!banana please clap")).toEqual({
      token: "!banana",
      args: "please clap",
    });
    expect(parseUnknownBang("  /Banana  ")).toEqual({ token: "/Banana", args: "" });
  });

  it("ignores plain text, known commands, and names the bang regex cannot parse", () => {
    expect(parseUnknownBang("hello there")).toBeUndefined();
    expect(parseUnknownBang("talk !banana later")).toBeUndefined();
    expect(parseUnknownBang("!help")).toBeUndefined();
    expect(parseUnknownBang("!ask what now")).toBeUndefined();
    expect(parseUnknownBang("!boobs")).toBeUndefined();
    expect(parseUnknownBang("!ass")).toBeUndefined();
    expect(parseUnknownBang("!booty extra")).toBeUndefined();
    expect(parseUnknownBang("!dice 2d20")).toBeUndefined();
    expect(parseUnknownBang("!rps rock")).toBeUndefined();
    expect(parseUnknownBang("!flip")).toBeUndefined();
    expect(parseUnknownBang("!coinflip heads")).toBeUndefined();
    expect(parseUnknownBang("!8ball will it rain?")).toBeUndefined();
    expect(parseUnknownBang("!eightball")).toBeUndefined();
    expect(parseUnknownBang("!games")).toBeUndefined();
    expect(parseUnknownBang("!minesweeper easy")).toBeUndefined();
    expect(parseUnknownBang("!12345")).toBeUndefined();
    expect(parseCommand("!12345")).toBeUndefined();
    expect(parseUnknownBang("!summary focus")).toBeUndefined();
    expect(parseUnknownBang("!delete 12")).toBeUndefined();
    expect(parseUnknownBang("!warn")).toBeUndefined();
    expect(parseUnknownBang("!del not-an-id")).toBeUndefined();
    expect(parseUnknownBang("!purge 12")).toBeUndefined();
    expect(parseUnknownBang("!unknown-cmd")).toBeUndefined();
    expect(parseCommand("!diediesillygoat")).toBeUndefined();
  });
});

describe("parseUserRef", () => {
  it("accepts @username and snowflake ids", () => {
    expect(parseUserRef("@Alice")).toEqual({ raw: "@Alice", username: "Alice" });
    expect(parseUserRef("42")).toEqual({ raw: "42", id: "42" });
    expect(parseUserRef("bad name")).toBeUndefined();
  });
});

describe("isAdmin", () => {
  it("treats owner as always admin", () => {
    expect(isAdmin("owner", "owner", [], [])).toBe(true);
    expect(isAdmin("x", "owner", ["a"], ["b"])).toBe(false);
    expect(isAdmin("a", "owner", ["a"], [])).toBe(true);
    expect(isAdmin("b", "owner", [], ["b"])).toBe(true);
  });
});

describe("parseLlmWake", () => {
  const options = {
    botUsername: "modbot",
    botUserId: "bot-1",
    wakePrefixes: ["!ask", "@bot"],
  };

  it("matches configurable prefixes and @botname", () => {
    expect(parseLlmWake("@bot what time is standup?", options)).toEqual({
      kind: "ask",
      prompt: "what time is standup?",
    });
    expect(parseLlmWake("@modbot, ship it?", options)).toEqual({
      kind: "ask",
      prompt: "ship it?",
    });
    expect(parseLlmWake("!ask explain the plan", options)).toEqual({
      kind: "ask",
      prompt: "explain the plan",
    });
  });

  it("ignores mid-message mentions and unrelated chat", () => {
    expect(parseLlmWake("hello there", options)).toBeUndefined();
    expect(parseLlmWake("talk to @modbot later", options)).toBeUndefined();
    expect(parseLlmWake("!warn @bob", options)).toBeUndefined();
  });
});

describe("parseCommand !troll", () => {
  it("parses !troll @x and !untroll @x", () => {
    expect(parseCommand("!troll @x")).toEqual({
      name: "troll",
      target: { raw: "@x", username: "x" },
    });
    expect(parseCommand("/troll @alice")).toEqual({
      name: "troll",
      target: { raw: "@alice", username: "alice" },
    });
    expect(parseCommand("!TROLL off")).toEqual({ name: "troll", off: true });
    expect(parseCommand("!troll off @bob")).toEqual({
      name: "untroll",
      target: { raw: "@bob", username: "bob" },
    });
    expect(parseCommand("!troll @bob off")).toEqual({
      name: "untroll",
      target: { raw: "@bob", username: "bob" },
    });
    expect(parseCommand("/troll off @alice")).toEqual({
      name: "untroll",
      target: { raw: "@alice", username: "alice" },
    });
    expect(parseCommand("!TROLL OFF @Bob")).toEqual({
      name: "untroll",
      target: { raw: "@Bob", username: "Bob" },
    });
    expect(parseCommand("!troll off Bobby Tables")).toEqual({
      name: "untroll",
      target: { raw: "Bobby Tables" },
    });
    expect(parseCommand("!troll Bobby Tables off")).toEqual({
      name: "untroll",
      target: { raw: "Bobby Tables" },
    });
    expect(parseCommand("!troll off 1712950172873809920")).toEqual({
      name: "untroll",
      target: { raw: "1712950172873809920", id: "1712950172873809920" },
    });
    expect(parseCommand("!troll off all")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("!troll all off")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("/TROLL ALL OFF")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("!troll off @all")).toEqual({
      name: "untroll",
      target: { raw: "@all", username: "all" },
    });
    expect(parseCommand("!troll")).toEqual({ name: "troll" });
    expect(parseCommand("!troll all")).toEqual({ name: "troll", all: true });
    expect(parseCommand("!TROLL ALL")).toEqual({ name: "troll", all: true });
    expect(parseCommand("/troll all")).toEqual({ name: "troll", all: true });
    expect(parseCommand("!troll allison")).toEqual({
      name: "troll",
      target: { raw: "allison", username: "allison" },
    });
    expect(parseCommand("!troll @all")).toEqual({
      name: "troll",
      target: { raw: "@all", username: "all" },
    });
    expect(parseCommand("!untroll")).toEqual({ name: "untroll" });
    expect(parseCommand("!untroll @alice")).toEqual({
      name: "untroll",
      target: { raw: "@alice", username: "alice" },
    });
    expect(parseCommand("/untroll @x")).toEqual({
      name: "untroll",
      target: { raw: "@x", username: "x" },
    });
    expect(parseCommand("!untroll all")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("!UNTROLL ALL")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("!untroll clear")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("/untroll Clear")).toEqual({ name: "untroll", all: true });
    expect(parseCommand("!untroll allison")).toEqual({
      name: "untroll",
      target: { raw: "allison", username: "allison" },
    });
    expect(parseCommand("!untroll @all")).toEqual({
      name: "untroll",
      target: { raw: "@all", username: "all" },
    });
    expect(parseCommand("!troll Bobby Tables")).toEqual({
      name: "troll",
      target: { raw: "Bobby Tables" },
    });
    expect(parseUnknownBang("!troll @x")).toBeUndefined();
    expect(parseUnknownBang("!troll all")).toBeUndefined();
    expect(parseUnknownBang("!untroll @x")).toBeUndefined();
    expect(parseUnknownBang("!untroll all")).toBeUndefined();
    expect(parseUnknownBang("!untroll clear")).toBeUndefined();
    expect(parseUnknownBang("!troll off")).toBeUndefined();
    expect(parseUnknownBang("!troll off @bob")).toBeUndefined();
    expect(parseUnknownBang("!troll @bob off")).toBeUndefined();
    expect(parseUnknownBang("!troll off all")).toBeUndefined();
  });
});

describe("parseCommand !roast", () => {
  it("parses !roast and /roast the same way as a one-shot target", () => {
    expect(parseCommand("!roast @bob")).toEqual({
      name: "roast",
      target: { raw: "@bob", username: "bob" },
    });
    expect(parseCommand("/roast @alice")).toEqual({
      name: "roast",
      target: { raw: "@alice", username: "alice" },
    });
    expect(parseCommand("!ROAST")).toEqual({ name: "roast" });
    expect(parseCommand("!roast Bobby Tables")).toEqual({
      name: "roast",
      target: { raw: "Bobby Tables" },
    });
    expect(parseUnknownBang("!roast @bob")).toBeUndefined();
    expect(parseUnknownBang("/roast")).toBeUndefined();
  });
});

describe("parseCommand cartoon bits", () => {
  it("registers !darwin, !lastwords, and !finalboss and ignores extra words", () => {
    expect(parseCommand("!darwin")).toEqual({ name: "darwin" });
    expect(parseCommand("!DARWIN")).toEqual({ name: "darwin" });
    expect(parseCommand("  /darwin  ")).toEqual({ name: "darwin" });
    expect(parseCommand("!darwin please")).toEqual({ name: "darwin" });
    expect(parseCommand("!lastwords")).toEqual({ name: "lastwords" });
    expect(parseCommand("/LASTWORDS a speech")).toEqual({ name: "lastwords" });
    expect(parseCommand("!finalboss")).toEqual({ name: "finalboss" });
    expect(parseCommand("!FinalBoss phase two")).toEqual({ name: "finalboss" });
    expect(parseUnknownBang("!darwin")).toBeUndefined();
    expect(parseUnknownBang("!lastwords please")).toBeUndefined();
    expect(parseUnknownBang("/finalboss")).toBeUndefined();
  });

  it("parses !obituary like a one-shot roast target", () => {
    expect(parseCommand("!obituary")).toEqual({ name: "obituary" });
    expect(parseCommand("!OBITUARY")).toEqual({ name: "obituary" });
    expect(parseCommand("/obituary @bob")).toEqual({
      name: "obituary",
      target: { raw: "@bob", username: "bob" },
    });
    expect(parseCommand("!obituary Bobby Tables")).toEqual({
      name: "obituary",
      target: { raw: "Bobby Tables" },
    });
    expect(parseCommand("!obituary 1234567890")).toEqual({
      name: "obituary",
      target: { raw: "1234567890", id: "1234567890" },
    });
    expect(parseUnknownBang("!obituary")).toBeUndefined();
    expect(parseUnknownBang("!obituary @bob")).toBeUndefined();
  });
});

describe("parseCommand !linkroast", () => {
  it("parses on and off without caring about case", () => {
    expect(parseCommand("!linkroast on")).toEqual({ name: "linkroast", action: "on" });
    expect(parseCommand("!LINKROAST ON")).toEqual({ name: "linkroast", action: "on" });
    expect(parseCommand("!LinkRoast Off")).toEqual({ name: "linkroast", action: "off" });
    expect(parseCommand("/linkroast OFF")).toEqual({ name: "linkroast", action: "off" });
    expect(parseCommand("!linkroast")).toEqual({ name: "linkroast" });
    expect(parseCommand("!linkroast later")).toEqual({ name: "linkroast" });
    expect(parseUnknownBang("!linkroast on")).toBeUndefined();
    expect(parseUnknownBang("!LINKROAST OFF")).toBeUndefined();
    expect(parseUnknownBang("!linkroast")).toBeUndefined();
  });
});

describe("renderTemplate", () => {
  it("substitutes welcome placeholders", () => {
    expect(renderTemplate("hi @{username} ({user_id})", { username: "alice", user_id: "1" })).toBe(
      "hi @alice (1)",
    );
  });
});
