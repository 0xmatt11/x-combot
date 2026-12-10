import type { ChatHistory } from "../bot/chat-history.js";
import type { LlmClient } from "../llm/client.js";
import type { Store } from "../store.js";
import { alertsConfigured, type OpsConfig } from "./config.js";
import { backupChatLine, runExternalBackup, type BackupResult } from "./backup.js";
import { renderStatusBoard, type StatusBoard } from "./board.js";
import { diskUsage } from "./disk.js";
import {
  digestStatusText,
  digestUsage,
  parseDigestArgs,
  type DigestFlags,
} from "./digest.js";
import { listQuotes, saveQuote } from "./quotes.js";
import { searchGroup, whoSaid } from "./search.js";
import type { Seasons } from "./seasons.js";
import { capTranscript, catchupWindow, historyLines, summarizeCatchup } from "./summarize.js";

export interface OpsCommandInput {
  name:
    | "ops"
    | "backup"
    | "search"
    | "whosaid"
    | "quote"
    | "quotes"
    | "catchup"
    | "leaderboard"
    | "halloffame"
    | "digest";
  query?: string;
  hours?: number;
  scope?: string;
  args?: string;
  replyKeys: string[];
  nowMs: number;
  conversationId: string;
  senderId: string;
  ownerId: string;
  isOwner: boolean;
  /** Used by catch-up when the group limits LLM commands to admins. */
  isAdmin?: boolean;
  llmAllow?: "everyone" | "admins";
  config: OpsConfig;
  store: Store;
  history: ChatHistory;
  seasons?: Seasons;
  llm?: LlmClient;
  llmEnabled: boolean;
  llmPerUser: number;
  llmWindowMs: number;
  excludeMessageId?: string;
  board?: StatusBoard;
  backupRunner?: (command: string, timeoutMs: number) => Promise<BackupResult>;
  onBackup?: (ok: boolean) => void;
}

/** `undefined` means stay silent (owner-only command from someone else). */
export async function opsCommandText(input: OpsCommandInput): Promise<string | undefined> {
  switch (input.name) {
    case "ops":
      if (!input.isOwner) return undefined;
      return input.board ? renderStatusBoard(input.board) : "Status is not available.";
    case "backup":
      return runBackup(input);
    case "search":
      return runSearch(input);
    case "whosaid":
      return runWhoSaid(input);
    case "quote":
      return saveQuote(input.store.db, input.history, {
        conversationId: input.conversationId,
        keys: input.replyKeys,
        savedBy: input.senderId,
        nowMs: input.nowMs,
        enabled: input.config.quotesEnabled,
      });
    case "quotes":
      return listQuotes(
        input.store.db,
        input.conversationId,
        input.config.quoteListLimit,
        input.config.quotesEnabled,
      );
    case "catchup":
      return catchup(input);
    case "leaderboard":
      return leaderboard(input);
    case "halloffame":
      return hall(input);
    case "digest":
      return digestCommand(input);
    default:
      return undefined;
  }
}

async function runBackup(input: OpsCommandInput): Promise<string | undefined> {
  if (!input.isOwner) return undefined;
  const runner = input.backupRunner ?? ((command, timeoutMs) => runExternalBackup({ command, timeoutMs }));
  const result = await runner(input.config.backupCommand, input.config.backupTimeoutMs);
  if (!result.permission) input.onBackup?.(result.ok);
  return backupChatLine(result);
}

function runSearch(input: OpsCommandInput): string {
  if (!input.config.searchEnabled) return "Search is off in this bot.";
  const words = (input.query ?? "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return "Usage: !search <words>";
  return searchGroup(
    input.history,
    input.conversationId,
    words,
    input.config.searchLimit,
    input.config.timezone,
  );
}

function runWhoSaid(input: OpsCommandInput): string {
  if (!input.config.searchEnabled) return "Search is off in this bot.";
  const phrase = input.query?.trim() ?? "";
  if (!phrase) return "Usage: !whosaid <phrase>";
  return whoSaid(
    input.history,
    input.conversationId,
    phrase,
    input.config.searchLimit,
    input.config.timezone,
  );
}

async function catchup(input: OpsCommandInput): Promise<string> {
  if (!input.config.summarizeEnabled) return "Catch-up is off in this bot.";
  if (!input.llmEnabled) return "LLM replies are disabled in this group. An admin can `!set llm_enabled on`.";
  if (!input.llm) {
    return "LLM replies are not configured. Set LLM_PROVIDER and the matching key or URL.";
  }
  if (!input.history.enabled) return "Stored history is off, so catch-up has nothing to read.";
  if (input.llmAllow === "admins" && input.isAdmin !== true) {
    return "LLM commands are limited to configured admins in this group.";
  }
  const uses = input.store.recordLlmUse(
    input.conversationId,
    input.senderId,
    input.nowMs,
    input.llmWindowMs,
  );
  if (uses > input.llmPerUser) {
    return `Slow down — LLM rate limit is ${input.llmPerUser} requests / ${Math.round(input.llmWindowMs / 1000)}s per user.`;
  }
  const previous = input.history.previousOwnMessageAt(
    input.conversationId,
    input.senderId,
    input.nowMs + 1,
    input.excludeMessageId,
  );
  const window = catchupWindow({
    previousOwnAt: previous,
    nowMs: input.nowMs,
    defaultHours: input.config.catchupHours,
    explicitHours: input.hours,
  });
  const sinceMs =
    input.hours === undefined && previous !== undefined ? previous + 1 : window.sinceMs;
  const lines = historyLines(
    input.history,
    input.conversationId,
    sinceMs,
    input.excludeMessageId,
    input.config.summarizeMaxMessages,
  );
  const capped = capTranscript(lines, input.config.summarizeMaxChars, input.config.summarizeMaxMessages);
  if (!capped.text.trim()) return `Nothing new in stored history ${window.label}.`;
  try {
    const answer = await summarizeCatchup({
      llm: input.llm,
      transcript: capped.text,
      label: window.label,
      truncated: capped.truncated,
    });
    return answer || "Nothing to add.";
  } catch {
    return "The language model failed to reply. Try again later.";
  }
}

function leaderboard(input: OpsCommandInput): string {
  if (!input.seasons) return "Season boards are off. !top is the lifetime XP list.";
  const scope = input.scope?.trim().toLowerCase();
  if (scope === "all") {
    if (!input.isOwner) return "Cross-group boards are limited to the owner. Here is this chat:\n" + input.seasons.formatLeaders(input.conversationId, input.nowMs, 10);
    return input.seasons.formatAll(input.nowMs, 15);
  }
  return input.seasons.formatLeaders(input.conversationId, input.nowMs, 10);
}

function hall(input: OpsCommandInput): string {
  if (!input.seasons) return "Season boards are off.";
  const scope = input.scope?.trim().toLowerCase();
  if (scope === "all") {
    if (!input.isOwner) return "The cross-group hall of fame is limited to the owner.";
    return input.seasons.formatHall(undefined, 8, true);
  }
  return input.seasons.formatHall(input.conversationId, 8, false);
}

function digestCommand(input: OpsCommandInput): string {
  const parsed = parseDigestArgs(input.args);
  if (parsed.action === "usage") return digestUsage();
  const current = digestFlags(input.store, input.conversationId);
  if (parsed.action === "status") return digestStatusText(input.config.digestEnabled, current);
  if (parsed.action === "off") {
    input.store.patchSettings(input.conversationId, { digest_daily: false, digest_weekly: false });
    return digestStatusText(input.config.digestEnabled, { daily: false, weekly: false });
  }
  const next: DigestFlags = {
    daily: parsed.daily ?? current.daily,
    weekly: parsed.weekly ?? current.weekly,
  };
  input.store.patchSettings(input.conversationId, {
    digest_daily: next.daily,
    digest_weekly: next.weekly,
  });
  return digestStatusText(input.config.digestEnabled, next);
}

function digestFlags(store: Store, conversationId: string): DigestFlags {
  const settings = store.getSettings(conversationId);
  return {
    daily: settings?.digest_daily === true,
    weekly: settings?.digest_weekly === true,
  };
}

export function alertsOn(config: OpsConfig): boolean {
  return alertsConfigured(config);
}

export function diskFor(target: string) {
  return diskUsage(target);
}
