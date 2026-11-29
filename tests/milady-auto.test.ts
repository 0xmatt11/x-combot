import { describe, expect, it } from "vitest";
import {
  decideMiladyAuto,
  DEFAULT_MILADY_AUTO_COOLDOWN_SEC,
  isMiladyCommandText,
  messageMentionsMilady,
} from "../src/bot/milady-auto.js";

const NOW = 1_700_000_000_000;
const ALICE = "u-alice";
const BOT = "bot-1";

function decide(
  partial: Partial<Parameters<typeof decideMiladyAuto>[0]> & Pick<Parameters<typeof decideMiladyAuto>[0], "text">,
) {
  return decideMiladyAuto({
    senderId: ALICE,
    botUserId: BOT,
    enabled: true,
    cooldownSec: DEFAULT_MILADY_AUTO_COOLDOWN_SEC,
    nowMs: NOW,
    ...partial,
  });
}

describe("milady mention matcher", () => {
  it("matches milady in any case, including inside a longer word", () => {
    for (const text of ["milady", "Milady", "MILADY", "miladys", "xxMiLaDyyz", "I love milady"]) {
      expect(messageMentionsMilady(text)).toBe(true);
      expect(decide({ text }).trigger).toBe(true);
    }
    for (const text of ["", "lady", "mila", "millady", "hello"]) {
      expect(messageMentionsMilady(text)).toBe(false);
      expect(decide({ text })).toEqual({ trigger: false, reason: "no-match" });
    }
    expect(messageMentionsMilady(undefined)).toBe(false);
    expect(messageMentionsMilady(null)).toBe(false);
  });

  it("skips a message that is already the !milady command in any case", () => {
    for (const text of ["!milady", "!Milady", "!MILADY", "!MiLaDy", "/milady", "/Milady", "  !milady  ", "!milady 3", "!Milady please"]) {
      expect(isMiladyCommandText(text)).toBe(true);
      expect(decide({ text })).toEqual({ trigger: false, reason: "command" });
    }
    expect(isMiladyCommandText("have you tried !milady")).toBe(false);
    expect(decide({ text: "have you tried !milady" }).trigger).toBe(true);
    expect(isMiladyCommandText("!meow milady")).toBe(false);
  });

  it("skips the bot's own messages", () => {
    expect(decide({ text: "milady", senderId: BOT, botUserId: BOT })).toEqual({
      trigger: false,
      reason: "self",
    });
    expect(decide({ text: "!Milady", senderId: BOT, botUserId: BOT })).toEqual({
      trigger: false,
      reason: "self",
    });
    expect(decide({ text: "miladys", senderId: ALICE, botUserId: BOT }).trigger).toBe(true);
    expect(decide({ text: "milady", senderId: undefined, botUserId: BOT }).trigger).toBe(true);
  });

  it("waits out a per-chat cooldown and treats 0 as no wait", () => {
    expect(DEFAULT_MILADY_AUTO_COOLDOWN_SEC).toBe(60);
    const last = NOW - 59_000;
    expect(decide({ text: "milady", lastTriggerMs: last, nowMs: NOW })).toEqual({
      trigger: false,
      reason: "cooldown",
    });
    expect(decide({ text: "MILADYS", lastTriggerMs: NOW - 60_000, nowMs: NOW }).trigger).toBe(true);
    expect(
      decide({ text: "milady", cooldownSec: 0, lastTriggerMs: NOW, nowMs: NOW }).trigger,
    ).toBe(true);
    expect(decide({ text: "milady" }).trigger).toBe(true);
    expect(decide({ text: "!milady", lastTriggerMs: NOW, nowMs: NOW }).reason).toBe("command");
  });

  it("stays off when the switch is off, including a matching mention", () => {
    expect(decide({ text: "milady", enabled: false })).toEqual({ trigger: false, reason: "disabled" });
    expect(decide({ text: "!Milady", enabled: false }).reason).toBe("command");
  });
});
