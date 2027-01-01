import { AsyncLocalStorage } from "node:async_hooks";
import {
  DEFAULT_LEAVE_TEXT,
  isFullContextMode,
  normalizeAllow,
  normalizeContextMode,
  resolveConversationConfig,
} from "../config.js";
import { log } from "../log.js";
import { Store } from "../store.js";
import type {
  BotRuntimeConfig,
  ConversationSettings,
  DeleteBatchResult,
  DeleteResult,
  DmEvent,
  LlmContextMode,
  MediaCaption,
  OutboundImage,
  ResolvedConversationConfig,
  SendMessageResult,
  XUser,
} from "../types.js";
import {
  emptyDeleteBatch,
  formatDeleteOkLog,
  isAlreadyDeletedError,
  isDeletePermissionError,
} from "../chat/delete-batch.js";
import { isNotAMemberError } from "../chat/inaccessible.js";
import { isChatGroupId } from "../chat/ids.js";
import {
  displayName,
  isGroupConversation,
  isNumericUserId,
  type XClient,
} from "../x/client.js";
import type { ChatMessage, LlmClient } from "../llm/client.js";
import { buildLlmMessages, buildUnknownCommandMessages, selectContextTurns, splitReply } from "../llm/context.js";
import { asChatCopy } from "./user-copy.js";
import { opsCommandText } from "../ops/commands.js";
import { defaultOpsConfig, type OpsConfig } from "../ops/config.js";
import type { OpsActivity } from "../ops/activity.js";
import type { BackupResult } from "../ops/backup.js";
import { diskUsage } from "../ops/disk.js";
import { attachSeasons, type Seasons } from "../ops/seasons.js";
import type { StatusBoard } from "../ops/board.js";
import {
  boundedHistoryRetryMs,
  chatErrorStatus,
  dmEventFromLlmRetry,
  isRecoverableChatError,
  llmRetryDelayMs,
  llmRetryExhausted,
  LLM_RATE_LIMIT_ACK,
  LLM_RATE_LIMIT_GAVE_UP,
  LLM_RETRY_DRAIN_BATCH,
  parseLlmRetryPayload,
  readRetryAfterMs,
  snapshotLlmRetry,
  type LlmHandleOutcome,
} from "../llm/chat-retry.js";
import { createPurgeMemory, type PurgeMemory } from "./purge-memory.js";
import {
  CHAT_HISTORY_BACKFILL_PAGE_SIZE,
  createChatHistory,
  HistoryReadBackoff,
  isHistoryEndpointBackoff,
  loadMediaBackfillDecryptAttempts,
  LOCAL_ASK_RECENT_MESSAGES,
  type ChatHistory,
  type ChatHistoryOptions,
} from "./chat-history.js";
import type { ChatMediaBackup } from "../chat/media-backup.js";
import { fetchConversationTurns } from "../llm/history.js";
import {
  buildRoastMessages,
  buildTrollMessages,
  momJoke,
  noteThinChatHistory,
  sanitizeTrollReply,
  stripApiIds,
  TROLL_COOLDOWN_MS,
} from "./troll.js";
import {
  buildLinkroastMessages,
  LINKROAST_COOLDOWN_MS,
  LINKROAST_MAX_TOKENS,
  LINKROAST_ON_ACK,
  LINKROAST_TEMPERATURE,
  LinkroastOpeners,
  linkroastFallback,
  messageHasRoastableLink,
  pickLinkroastAngle,
  pickLinkroastOpenerStyle,
  sanitizeLinkroastReply,
  skipsLinkroastForBotContext,
  statusAuthorHandles,
} from "./linkroast.js";
import {
  formatTimelineContext,
  formatTimelineResult,
  PublicTimelineLookup,
  type PublicTimeline,
} from "./timeline.js";
import { prefetchTimelines, subjectsForQuestion } from "./user-context.js";
import { createWebSearch, formatWebSearchResult, type WebSearch } from "./web-search.js";
import { runAgent, type AgentTool } from "../llm/agent.js";
import { USER_CONTEXT_TOOL_NOTE } from "../llm/tools.js";
import { LlmWorkerPool, MAX_IN_PROCESS_LLM_WORKERS } from "../llm/workers.js";
import {
  ADULT_IMAGE_RETRY_MESSAGE,
  ADULT_VISION_UNAVAILABLE_MESSAGE,
  containsBannedAgeTerm,
  imageHost,
  redactSecrets,
  type AdultImageCandidate,
} from "./adult-filter.js";
import { selectAdultImage, type AdultVisionImage, type AdultVisionJudge } from "./adult-vision.js";
import { ImageSearchError, type ImageSearch } from "./image-search.js";
import { selectCheesePhotos } from "./cheese.js";
import { createCheeseImageSearch, type CheeseImageSearch } from "./cheese-search.js";
import {
  createMiladyLookup,
  isSafeMiladyImageUrl,
  MILADY_CAPPED,
  MILADY_UNAVAILABLE,
  MILADY_USAGE,
  MiladyLookupError,
  type MiladyImage,
  type MiladyLookup,
} from "./milady.js";
import { decideMiladyAuto, DEFAULT_MILADY_AUTO_COOLDOWN_SEC } from "./milady-auto.js";
import {
  decideYeagMirror,
  DEFAULT_YEAG_MIRROR_COOLDOWN_SEC,
  YEAG_MIRROR_TEXT,
} from "./yeag-mirror.js";
import {
  createMeowLookup,
  isSafeMeowImageUrl,
  MEOW_CAPPED,
  MEOW_UNAVAILABLE,
  MEOW_USAGE,
  MeowLookupError,
  type MeowImage,
  type MeowLookup,
} from "./meow.js";
import type { SendImagesOptions } from "../x/image-attachments.js";
import {
  createFathomLookup,
  downloadFathomImage,
  FATHOM_UNAVAILABLE,
  FathomLookupError,
  isFathomSvgUrl,
  isSafeFathomImageUrl,
  type FathomImage,
  type FathomLookup,
} from "./fathom.js";
import {
  formatImagineModerationReply,
  imaginePromptRejection,
  ImagineError,
  IMAGINE_FAILED_MESSAGE,
  IMAGINE_UNAVAILABLE_MESSAGE,
  isImagineGenerationApiUrl,
  isImagineModerationError,
  normalizeImaginePrompt,
  suggestSofterImaginePrompts,
  type AdultImageCommand,
  type ImagineBackend,
  type ImagineGenerator,
  type ImagineImage,
} from "./imagine.js";
import {
  annotateImagineHelp,
  defaultImagineTogglePath,
  IMAGINE_OFF_MESSAGE,
  readImagineToggle,
  VIDEO_OFF_MESSAGE,
} from "./imagine-toggle.js";
import {
  formatVideoReadyMessage,
  isShareableVideoUrl,
  isVideoModerationError,
  normalizeVideoPrompt,
  VIDEO_ATTACH_FAILED_MESSAGE,
  VIDEO_FAILED_MESSAGE,
  VIDEO_MODERATED_INTRO,
  VIDEO_STARTED_MESSAGE,
  VIDEO_UNAVAILABLE_MESSAGE,
  videoPromptRejection,
  VideoError,
  type GeneratedVideo,
  type VideoGenerator,
} from "./video.js";
import {
  imaginePublicPoolFor,
  pickImaginePublicMedia,
  type ImaginePublicUrls,
} from "./imagine-public.js";
import {
  parseVoiceRequest,
  VOICE_ATTACH_FAILED_MESSAGE,
  VOICE_CHAT_REQUIRED_MESSAGE,
  VOICE_FAILED_MESSAGE,
  VOICE_UNAVAILABLE_MESSAGE,
  voicePromptRejection,
  VoiceError,
  type SpokenAudio,
  type VoiceGenerator,
} from "./voice.js";
import {
  createRecentImageMemory,
  imageContentHash,
  type RecentImageMemory,
} from "./recent-images.js";
import { matchFilters } from "./filters.js";
import { floodDetectionEnabled } from "./flood.js";
import {
  GameRoom,
  TRIVIA_QUESTIONS,
  anagramReply,
  buildTriviaInterpretMessages,
  coinflipReply,
  deterministicTriviaChoice,
  deterministicTriviaDifficulty,
  diceReply,
  eightBallReply,
  gamesMenu,
  loadGrowSettings,
  playDod,
  playDtop,
  playGrow,
  playLoan,
  playPvp,
  playSize,
  guessReply,
  higherLowerOpen,
  higherLowerReply,
  looksLikeTriviaAttempt,
  looseCasinoVerb,
  looseHigherLowerCall,
  looseWouldChoice,
  mergeMembers,
  minesweeperReply,
  namedPlayer,
  parseTriviaInterpret,
  playCasino,
  resolveDiceRoller,
  rpsReply,
  scrambleReply,
  shipReply,
  splitLeadingMention,
  truthOrDareReply,
  wordleReply,
  wouldYouRatherOpen,
  wouldYouRatherReply,
  CasinoTable,
  type CasinoGame,
  type GamePlayer,
  type MultiplayerKind,
} from "./games/index.js";
import {
  chooseObituarySubject,
  darwinReply,
  finalBossReply,
  lastWordsReply,
  obituaryReply,
} from "./epitaph.js";
import {
  isAdmin,
  isChatAuthMessage,
  isCommandMessage,
  isLlmCommandName,
  llmRequestFromCommand,
  parseCommand,
  parseLlmWake,
  parseUnknownBang,
  PURGE_MAX,
  renderTemplate,
  type LlmWakeMatch,
  type ParsedCommand,
  type UnknownBangCommand,
  type UserRef,
} from "./parser.js";
import { executeOwnerUpdateCommand } from "../update/chat.js";
import {
  buildFeatureRequestMessages,
  buildFeatureRequestPayload,
  buildFeatureRequestSafetyMessages,
  cannedFeatureQuestion,
  defaultFeatureRequestPendingDir,
  deliverFeatureRequest,
  fallbackFeatureFiling,
  featureRequestConfirmation,
  featureRequestOwnerDm,
  parseFeatureRequestModel,
  parseFeatureRequestSafety,
  readRequestReply,
  writeFeatureRequestFile,
  substantiveRequestText,
  unknownFeatureSafety,
  FEATURE_REQUEST_MAX_QUESTIONS,
  FEATURE_REQUEST_TIMEOUT_MS,
  type ClarificationTurn,
  type FeatureRequestFetch,
  type FeatureRequestFiling,
  type FeatureRequestPayload,
  type FeatureRequestSafety,
  type FeatureRequester,
} from "./feature-request.js";
import {
  formatStatusReport,
  readBuildVersion,
  type RuntimeHealth,
  type StatusKeyHealth,
} from "./status.js";
import {
  alreadyMaxLevelMessage,
  alreadyMinLevelMessage,
  applyXp,
  formatGrantCooldown,
  formatLeaderboard,
  formatXpStatus,
  grantAnnouncement,
  levelUpAnnouncement,
  parseLevelVote,
  revokeAnnouncement,
  selfLevelMessage,
  setLevel,
  skipsPassiveXp,
  unresolvedReplyMessage,
  xpDisabledMessage,
} from "./xp.js";

/** Label for a bytes-only Imagine attachment. Not requested, and not remembered as an image URL. */
const GROK_IMAGINE_PAGE = "https://grok.com/imagine";

function inlineVideo(video: GeneratedVideo): { bytes: Uint8Array; mimeType: string } | undefined {
  if (!video.bytes || video.bytes.byteLength === 0) return undefined;
  return { bytes: video.bytes, mimeType: video.mimeType ?? "video/mp4" };
}

const SETTING_KEYS = new Set([
  "welcome_enabled",
  "welcome_text",
  "leave_enabled",
  "leave_text",
  "rules",
  "help",
  "flood_max_messages",
  "flood_window_ms",
  "flood_mute_ms",
  "warn_limit",
  "auto_mute_ms",
  "llm_enabled",
  "llm_allow",
  "llm_context_mode",
  "llm_recent_messages",
  "llm_reply_wake",
  "xp_enabled",
]);

export interface EngineActions {
  replies: string[];
  deletes: string[];
  notifies: string[];
  muted: boolean;
  warned: boolean;
  llm: boolean;
  /** Live side effects were skipped because the event was too old. */
  stale?: boolean;
}

export interface EngineDeps {
  imageSearch?: ImageSearch;
  /**
   * DuckDuckGo / Bing / Reddit lookup for `!cheese`.
   * Absent means the engine builds the default search on first use.
   * This command does not call Imagine or api.x.ai.
   */
  cheeseSearch?: CheeseImageSearch;
  /**
   * Memedepot still bank for `!milady` and `!milady N`. Absent means the engine
   * builds the default client on first use from `miladyUrls`, or from
   * `config/milady-bank.txt` when that list was not passed. This command does
   * not call OpenSea, Imagine, or api.x.ai.
   */
  milady?: MiladyLookup;
  /**
   * Stills loaded at startup from `config/milady-bank.txt`, plus `MILADY_EXTRA_URLS`.
   * Used when `milady` was not injected.
   */
  miladyUrls?: readonly string[];
  /**
   * Automatic post when a group message contains "milady".
   * Same handler as bare `!milady`. The match is a substring check, not a model call.
   * `enabled` defaults to on. `cooldownSec` defaults to 60. `0` disables the wait.
   * An explicit `!milady` does not use this and is not limited by the wait.
   */
  miladyAuto?: {
    enabled?: boolean;
    cooldownSec?: number;
  };
  /**
   * Yeag mirror. A group message that contains "yeag" as its own word posts
   * the plain text "yeag". The match is a word-boundary check, not a model call.
   * `enabled` defaults to on. `cooldownSec` defaults to 10. `0` disables the wait.
   * The bot's own "yeag" does not mirror again.
   */
  yeagMirror?: {
    enabled?: boolean;
    cooldownSec?: number;
  };
  /**
   * Cataas kitten lookup for `!meow` and `!meow N`, with the Wikimedia bank as fallback.
   * Absent means the engine builds the default client on first use from
   * `meowUrls`, or from `config/kitten-bank.txt` when that list was not passed.
   * This command does not call Imagine or api.x.ai.
   */
  meow?: MeowLookup;
  /**
   * Stills loaded at startup from `config/kitten-bank.txt`.
   * Used when `meow` was not injected. Cataas is still tried first.
   */
  meowUrls?: readonly string[];
  /**
   * JSON fetch for the default `!meow` client. Tests pass a fake.
   * Absent means global fetch. Not used when `meow` is injected.
   */
  meowFetch?: typeof fetch;
  /**
   * OpenSea lookup for `!fathom`. Absent means the engine builds the default
   * client on first use.
   * This command does not call Imagine or api.x.ai.
   */
  fathom?: FathomLookup;
  /** Optional `OPENSEA_API_KEY` for the default `!fathom` client. */
  openseaApiKey?: string;
  fetchImage?: (url: string) => Promise<AdultVisionImage | undefined>;
  /** Used only when `boobs.vision` is on. Text filtering still runs when this is absent. */
  adultVision?: AdultVisionJudge;
  /** Grok Imagine client for `!imagine` only. Adult commands do not call it. */
  imagine?: ImagineGenerator;
  /** Grok Imagine video client for `!video`. Same key as `imagine`. */
  video?: VideoGenerator;
  /** Download a temporary mp4 for Chat upload. Absent means post the URL. */
  fetchVideo?: (url: string) => Promise<{ bytes: Uint8Array; mimeType: string } | undefined>;
  /** xAI text-to-speech for `!voice`. Same key as `imagine`. */
  voice?: VoiceGenerator;
  /**
   * Saved imagine-public stills and mp4s for `!boobs` and `!ass`.
   * Tried first. An empty or exhausted bank falls through to search.
   * Absent means that step is off. Does not open grok.com.
   * `bootyUrls` is the `!ass` still bank; a single `bootyUrl` still works.
   * Video lists mix with that command's stills. `!imagine` and `!video` do not use this.
   */
  imaginePublic?: ImaginePublicUrls;
  /** Last posted image URLs and content hashes. Defaults to an in-memory window. */
  recentImages?: RecentImageMemory;
  random?: () => number;
  /** Chat poller and Activity notes. Absent when those loops are not running. */
  health?: RuntimeHealth;
  /** Cached public_keys state. Absent when Chat is not loaded. Never fetches. */
  publicKeys?: { publicKeyHealth(nowMs?: number): StatusKeyHealth };
  /** Provider and model only. Never an API key or base URL. */
  llmMode?: string;
  /**
   * `IMAGINE_BACKEND`. `browser` is grok.com/imagine in Chrome.
   * `api` is api.x.ai. Absent in tests that only pass a generator.
   */
  imagineBackend?: ImagineBackend;
  /**
   * Operator on/off file for `!imagine` and `!video`.
   * Default is `data/imagine-toggle.json` beside the database.
   * Reread at command time. Missing or invalid means both stay on.
   * Adult photo commands do not read it.
   */
  imagineTogglePath?: string;
  /** Package version and short git sha. Defaults to a one-time local read. */
  buildVersion?: { version?: string; sha?: string };
  /**
   * Self-update commands. Absent uses the process working directory and
   * `.xcombot-updater` beside it. Tests pass a temp directory.
   */
  update?: {
    stateDir?: string;
    repoRoot?: string;
    kick?: () => Promise<void>;
  };
  /**
   * How long a bang/slash command stays in chat before auto-delete.
   * The bot's reply is not deleted. Default is 15 minutes.
   * A restart drops timers that have not fired.
   */
  commandCleanupMs?: number;
  /**
   * `!request` filing. The pending folder is the notify Chief of Staff polls.
   * The webhook is optional. No URL still writes the file and DMs the owner.
   * `fetchImpl` and `pendingDir` are for tests.
   */
  featureRequest?: {
    webhookUrl?: string;
    webhookSecret?: string;
    fetchImpl?: FeatureRequestFetch;
    /** Defaults to `data/feature-requests/pending` beside the database file. */
    pendingDir?: string;
    /** Silence before the open request is filed. Default 10 minutes. */
    timeoutMs?: number;
    /** Clarifying questions before filing. Clamped to 1–3. Default 3. */
    maxQuestions?: number;
  };
  /**
   * Public X timeline cache shared by `!ask`, `!troll`, `!roast`, and `!linkroast`.
   * Absent means one cache for this process, backed by `client`.
   */
  timeline?: PublicTimelineLookup;
  /** Keyless web search for the chat model. Absent means DuckDuckGo HTML. */
  webSearch?: WebSearch;
  /**
   * In-process LLM worker slots for `!ask`. Absent means a pool of 5.
   * This does not call another assistant.
   */
  llmWorkers?: LlmWorkerPool;
  /**
   * Wait used for one bounded Chat history retry. Tests pass a fake.
   * Absent means `setTimeout`.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Recent MessageCreate ids for `!purge`. Production uses
   * `data/chat-recent-messages.json` beside the Chat identity file.
   * Absent in tests: the window stays in memory for this process.
   */
  recentMessagesPath?: string;
  /**
   * Debounce before that file is replaced. `0` writes inside `remember`.
   * Absent uses a one-second debounce.
   */
  recentMessagesWriteDelayMs?: number;
  /** Override process start for stale-event tests. */
  startedAtMs?: number;
  /**
   * Local decrypted history in SQLite. Absent uses the defaults
   * (on, no retention cap, deleted rows included in LLM context).
   */
  chatHistory?: ChatHistoryOptions;
  /**
   * Saves decrypted Chat attachments under `data/chat-media`.
   * Absent in tests. Downloads never run on the message path.
   */
  chatMediaBackup?: ChatMediaBackup;
  /**
   * Re-read older messages that have a media marker and no saved file.
   * Default on. Does nothing when chat media backup is off.
   * One events page per call. Never runs on the message path.
   */
  chatMediaBackfillEnabled?: boolean;
  /**
   * Undecrypted events pages before the catch-up marks the remaining files
   * unavailable and stops reading that chat. Default 5.
   */
  mediaBackfillDecryptAttempts?: number;
  /** Console, search, digest, and season switches. Absent uses safe defaults and does not track seasons. */
  opsConfig?: OpsConfig;
  /** Message and command counters for the status file. */
  activity?: OpsActivity;
  /** Replaces the external backup program in tests. */
  backupRunner?: (command: string, timeoutMs: number) => Promise<BackupResult>;
  /** Called after !backup with success or failure. Used for operator alerts. */
  onBackup?: (ok: boolean) => void;
  /** Access-token expiry only. No token bytes. */
  tokenExpiresAt?: () => number | undefined;
  /** Short stream label for !ops. Absent uses the health pipeline. */
  streamLabel?: () => string;
}

/**
 * The inbound event whose command (or other handled message) is in progress.
 * `reply` and command media posts read it so every command response tags the
 * sender and, in encrypted Chat, threads under that event. Background `!video`
 * work re-enters this store.
 */
const commandContext = new AsyncLocalStorage<DmEvent>();

/** The member's bang or slash command is removed after this delay. Bot replies stay. */
export const COMMAND_CLEANUP_MS = 15 * 60 * 1000;

/** `!mute` with no duration. An explicit minute count still wins. */
export const DEFAULT_MUTE_MINUTES = 6 * 60;

/** User-facing mute length. Whole hours stay hours; anything else stays minutes. */
export function formatMuteDuration(minutes: number): string {
  if (minutes > 0 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return `${minutes} min`;
}

interface CommandCleanupTarget {
  eventId: string;
  conversationId: string;
  sequenceId?: string;
}

interface FeatureRequestSession {
  conversationId: string;
  requester: FeatureRequester;
  replyEvent: DmEvent;
  idea: string;
  questionsAsked: number;
  transcript: ClarificationTurn[];
  lastActivityMs: number;
  closing: boolean;
  /** Set while a model call is in flight so a timeout does not file twice. */
  busy: boolean;
}

interface IncomingOptions {
  backgroundLlm?: boolean;
  /**
   * Set only by `runQueuedCommand`. Bypasses the bot's own-message skip.
   * Real inbound events must leave this unset.
   */
  queueRun?: boolean;
}

export class ModerationEngine {
  private readonly recentImages: RecentImageMemory;
  /**
   * Recent MessageCreate events, newest first, per conversation.
   * Activity, the poller, and this bot's own sends fill it. `!purge` reads
   * it before GET history. Text and ciphertext are not stored. When a path
   * is set, the same ids are reloaded after a restart.
   */
  private readonly purgeMemory: PurgeMemory;
  private readonly client: XClient;
  private readonly casino = new CasinoTable();
  /** Users we have already resolved to a handle or display name. */
  private readonly namedUsers = new Map<string, XUser>();
  /** Events this delivery claimed. A throw releases the claim so the next delivery can retry. */
  private readonly claimedEvents = new WeakSet<DmEvent>();
  /** People seen in each conversation, for !ship name matching. */
  private readonly chatMembers = new Map<string, Map<string, XUser>>();
  /**
   * `!video` and freeform LLM asks keep running after the handler returns so a
   * multi-minute render or agent call does not stall the Activity read loop.
   * Tests await this before reading the finished reply.
   */
  private readonly backgroundWork = new Set<Promise<void>>();
  /** One drain at a time. A poll tick and the timer can overlap. */
  private drainingLlmRetries = false;
  /** Tic-tac-toe, connect four, duel, hangman, and story. Memory only. */
  private readonly gameRoom: GameRoom;
  /** Used when no shared RuntimeHealth was passed in. */
  private readonly startedAtMs: number;
  /** Mute and command-cleanup deletes in the current process window. */
  private destructiveDeleteTimes: number[] = [];
  /** Same window, keyed by conversation, so one chat cannot fill every other chat's budget. */
  private readonly destructiveDeleteTimesByChat = new Map<string, number[]>();
  private destructiveDeleteCapLogged = false;
  /**
   * Chat groups this account has left. Command cleanup must not keep calling
   * delete there. A 400 "not a member" and a leave that names the bot both set this.
   */
  private readonly leftChatIds = new Set<string>();
  /** Sequence and event ids already removed for a muted sender. A poll replay does not delete twice. */
  private readonly muteDeletedKeys = new Set<string>();
  /**
   * In-process timers that delete the member's command message. `unref` so a
   * quiet process can exit. A restart before they fire leaves that bang in chat.
   * Bot replies are not on this list.
   */
  private readonly commandCleanupTimers = new Map<ReturnType<typeof setTimeout>, string>();
  /** Built on the first `!cheese` when `deps.cheeseSearch` was not injected. */
  private ownedCheeseSearch?: CheeseImageSearch;
  /** Built on the first `!milady` when `deps.milady` was not injected. */
  private ownedMilady?: MiladyLookup;
  /**
   * Last automatic Milady post per conversation, epoch ms.
   * Memory only: a restart clears the wait. Explicit `!milady` does not write here.
   */
  private readonly miladyAutoAt = new Map<string, number>();
  /**
   * Last yeag mirror per conversation, epoch ms.
   * Memory only: a restart clears the wait. The bot's own "yeag" does not write here.
   */
  private readonly yeagMirrorAt = new Map<string, number>();
  /** Recent link-roast openers per chat. The next prompt is told not to reuse them. */
  private readonly linkroastOpeners = new LinkroastOpeners();
  /** Message ids that already received a link roast in this process. */
  private readonly linkroastPosted = new Set<string>();
  private readonly linkroastPostedOrder: string[] = [];
  /** Built on the first `!meow` when `deps.meow` was not injected. */
  private ownedMeow?: MeowLookup;
  /** Built on the first `!fathom` when `deps.fathom` was not injected. */
  private ownedFathom?: FathomLookup;
  /** Open `!request` Q&A, keyed by conversation and requester. Memory only. */
  private readonly featureRequests = new Map<string, FeatureRequestSession>();
  private readonly featureRequestTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Built on first use when `deps.timeline` was not injected. */
  private ownedTimeline?: PublicTimelineLookup;
  /** Built on first use when `deps.webSearch` was not injected. */
  private ownedSearch?: WebSearch;
  /** Built on first use when `deps.llmWorkers` was not injected. Max 5 slots. */
  private ownedWorkers?: LlmWorkerPool;
  /** Plaintext group history in this process's SQLite file. */
  private readonly chatHistory: ChatHistory;
  /**
   * Message ids from sends that happen inside `runQueuedCommand`.
   * Real inbound events do not open this store.
   */
  private readonly outboundIds = new AsyncLocalStorage<string[]>();
  /** 429/402 on the Chat events list. Backfill will not run while this is open. */
  private readonly historyBackoff = new HistoryReadBackoff();
  /** Monthly XP and grow seasons. Absent when ops config did not turn them on. */
  private readonly seasons?: Seasons;
  /** Older-attachment catch-up. Default on. The poller calls it after live reads. */
  private readonly chatMediaBackfillEnabled: boolean;
  private readonly mediaBackfillDecryptAttempts: number;

  constructor(
    private readonly store: Store,
    client: XClient,
    private readonly config: BotRuntimeConfig,
    private readonly llmClient?: LlmClient,
    private readonly deps: EngineDeps = {},
  ) {
    this.client = trackBotOutbound(client, (conversationId, sent, detail) => {
      this.rememberBotOutbound(conversationId, sent, detail);
      const captured = this.outboundIds.getStore();
      const id = sent.dmEventId?.trim();
      if (captured && id) captured.push(id);
    });
    this.chatHistory = createChatHistory(store.db, deps.chatHistory ?? {});
    this.startedAtMs = deps.startedAtMs ?? Date.now();
    this.chatMediaBackfillEnabled = deps.chatMediaBackfillEnabled !== false;
    this.mediaBackfillDecryptAttempts =
      deps.mediaBackfillDecryptAttempts ?? loadMediaBackfillDecryptAttempts();
    this.deps.chatMediaBackup?.attach(this.chatHistory);
    if (this.chatHistory.enabled && this.chatHistory.hasRetentionLimit()) {
      this.chatHistory.prune();
    }
    this.purgeMemory = createPurgeMemory({
      ...(deps.recentMessagesPath ? { filePath: deps.recentMessagesPath } : {}),
      ...(deps.recentMessagesWriteDelayMs !== undefined
        ? { writeDelayMs: deps.recentMessagesWriteDelayMs }
        : {}),
    });
    this.recentImages = deps.recentImages ?? createRecentImageMemory();
    this.gameRoom = new GameRoom(() => this.nextRandom());
    if (deps.opsConfig?.seasonsEnabled) {
      this.seasons = attachSeasons(store, {
        timezone: deps.opsConfig.timezone,
        reset: deps.opsConfig.seasonReset,
      });
    }
  }

  async processEvent(
    event: DmEvent,
    nowMs = Date.now(),
    options?: IncomingOptions,
  ): Promise<EngineActions> {
    try {
      return await commandContext.run(event, () => this.handleIncoming(event, nowMs, options));
    } catch (error) {
      if (this.claimedEvents.delete(event)) this.releaseHandled(event);
      throw error;
    } finally {
      this.claimedEvents.delete(event);
    }
  }

  /**
   * Run one allowlisted command as if `userId` typed it in `conversationId`.
   * Notification-queue only. Real Activity and poll events use `processEvent`
   * without `queueRun`, so a message from this bot is still ignored.
   * The synthetic id is not stored as chat history and is not auto-deleted.
   */
  async runQueuedCommand(input: {
    conversationId: string;
    userId: string;
    handle: string;
    command: string;
    messageId: string;
  }): Promise<{ messageIds: string[] }> {
    const conversationId = input.conversationId.trim();
    if (!isChatGroupId(conversationId)) {
      throw new Error("conversationId must be an encrypted Chat group id.");
    }
    if (!this.store.isChatAuthorized(conversationId)) {
      throw new Error("Conversation is not authorized.");
    }
    const userId = input.userId.trim();
    const handle = input.handle.trim().replace(/^@+/, "");
    const command = input.command.trim();
    const messageId = input.messageId.trim();
    if (!userId || !handle || !command || !messageId) {
      throw new Error("Queue run is missing userId, handle, command, or messageId.");
    }
    const event: DmEvent = {
      id: messageId,
      eventType: "MessageCreate",
      conversationId,
      senderId: userId,
      sender: { id: userId, username: handle },
      participantIds: [],
      participants: [],
      mentions: [],
      text: command,
      createdAt: new Date().toISOString(),
    };
    const messageIds: string[] = [];
    await this.outboundIds.run(messageIds, () =>
      this.processEvent(event, Date.now(), { queueRun: true }),
    );
    return { messageIds };
  }

  /** Newest @handle stored for this sender in `chat_history_messages`. */
  lookupSenderLabel(userId: string): string | undefined {
    return this.chatHistory.latestSenderLabel(userId);
  }

  private async handleIncoming(
    event: DmEvent,
    nowMs: number,
    options?: IncomingOptions,
  ): Promise<EngineActions> {
    const actions: EngineActions = {
      replies: [],
      deletes: [],
      notifies: [],
      muted: false,
      warned: false,
      llm: false,
    };

    // A queue file is not a message anyone sent. Recording it would put a
    // command they did not type into !ask and !purge.
    if (!options?.queueRun) {
      this.purgeMemory.remember(event);
      if (!event.conversationId || this.chatMayAct(event.conversationId)) {
        this.recordChatHistory(event);
      }
    }
    this.noteOpsActivity(event, nowMs);

    const stale = !options?.queueRun && this.isStaleLiveEvent(event, nowMs);

    if (event.eventType === "MessageEdit" || event.eventType === "MessageDelete") {
      this.alreadyHandled(event);
      if (!stale && event.eventType === "MessageEdit") {
        await this.retryMutedDelete(event, actions, nowMs);
      }
      if (stale) actions.stale = true;
      return actions;
    }

    if (this.alreadyHandled(event)) {
      if (!stale && (await this.retryMutedDelete(event, actions, nowMs))) return actions;
      if (!event.conversationId || this.chatMayAct(event.conversationId)) {
        this.rememberInboundAliases(event);
      }
      return actions;
    }

    if (!event.conversationId || !isGroupConversation(event.conversationId)) {
      return actions;
    }

    if (stale) {
      this.rememberInboundAliases(event);
      this.rememberEventMembers(event);
      if (event.eventType === "ParticipantsLeave") {
        const listed =
          event.participants.length > 0
            ? event.participants
            : event.participantIds.map((id) => ({ id }));
        if (listed.some((user) => user.id === this.config.botUserId)) {
          this.noteBotLeft(event.conversationId);
        }
      }
      actions.stale = true;
      return actions;
    }

    if (!this.chatMayAct(event.conversationId)) {
      if (options?.queueRun) {
        throw new Error("Conversation is not authorized.");
      }
      if (
        event.eventType === "MessageCreate" &&
        event.senderId === this.config.ownerId &&
        isChatAuthMessage(event.text)
      ) {
        this.store.authorizeChat(event.conversationId);
        this.recordChatHistory(event);
        this.noteChatForHistory(event.conversationId);
        this.recordAudit({
          conversationId: event.conversationId,
          actorId: event.senderId,
          action: "auth",
          ok: true,
          detail: "authorized",
        });
        await this.runCommandCleanup(event, () =>
          this.reply(event.conversationId, CHAT_AUTH_OK, actions),
        );
      }
      return actions;
    }

    const settings = this.conversationConfig(event.conversationId);

    if (event.eventType === "ParticipantsLeave") {
      await this.handleLeave(event, settings, actions);
      return actions;
    }

    // This bot's own chat lines are not commands. A queue file may name the
    // bot's user id; that path is the only one that sets queueRun.
    if (!options?.queueRun && event.senderId && event.senderId === this.config.botUserId) {
      this.rememberMessageAuthors(event, event.senderId);
      return actions;
    }

    if (event.eventType === "ParticipantsJoin") {
      await this.handleJoin(event, settings, actions);
      return actions;
    }

    if (event.eventType === "ReactionAdd") {
      await this.handleReaction(event, settings, actions, nowMs);
      return actions;
    }

    if (event.eventType !== "MessageCreate") {
      return actions;
    }

    const senderId = event.senderId;
    if (!senderId) return actions;

    await this.expireFeatureRequests(event, nowMs, actions);

    const convoAdmins = this.store.listConversationAdmins(event.conversationId);
    const senderIsAdmin = isAdmin(
      senderId,
      this.config.ownerId,
      this.config.globalAdminIds,
      convoAdmins,
    );

    if (!options?.queueRun) {
      this.rememberInboundAliases(event);
      this.rememberEventMembers(event);
      // A queue file is a command, not a chat mention. `!milady` there stays
      // on the command path and must not also take the automatic post.
      // Each of these runs at most once for this message.
      await this.maybeAutoMilady(event, senderIsAdmin, actions, nowMs);
      await this.maybeYeagMirror(event, senderIsAdmin, actions, nowMs);
    }

    const vote = parseLevelVote(event.text);
    if (vote && event.replyTo && settings.xpEnabled && settings.xpLevelGrantEnabled) {
      if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
        await this.suppressMutedSender(event, actions, settings);
        return actions;
      }
      await this.handleLevelVote(event, vote, senderId, settings, actions, nowMs);
      return actions;
    }

    const command = parseCommand(event.text);
    const llmFromCmd =
      command && isLlmCommandName(command.name)
        ? llmRequestFromCommand(command)
        : undefined;
    const llmWake =
      llmFromCmd ??
      parseLlmWake(event.text, {
        botUsername: this.config.botUsername,
        botUserId: this.config.botUserId,
        wakePrefixes: settings.llmWakePrefixes,
        mentions: event.mentions,
      }) ??
      this.replyToBotWake(event, settings);

    if (command && !llmFromCmd) {
      if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
        await this.suppressMutedSender(event, actions, settings);
        return actions;
      }
      const runCommand = () =>
        this.handleCommand(event, command, senderIsAdmin, settings, actions, nowMs);
      // There is no Chat message to delete. Scheduling cleanup would call
      // delete with the synthetic id.
      if (options?.queueRun) await runCommand();
      else await this.runCommandCleanup(event, runCommand);
      let trolled = false;
      if (command.name !== "troll" && command.name !== "untroll") {
        trolled = await this.trollIfTarget(event, senderId, actions, nowMs);
      }
      if (command.name !== "linkroast") {
        await this.linkroastIfSpam(event, senderId, actions, nowMs, trolled);
      }
      return actions;
    }

    if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
      await this.suppressMutedSender(event, actions, settings);
      return actions;
    }

    if (await this.tryLooseGamePlay(event, senderIsAdmin, settings, actions, nowMs)) {
      const trolled = await this.trollIfTarget(event, senderId, actions, nowMs);
      await this.linkroastIfSpam(event, senderId, actions, nowMs, trolled);
      return actions;
    }

    if (await this.continueFeatureRequest(event, actions, nowMs)) {
      await this.linkroastIfSpam(event, senderId, actions, nowMs);
      return actions;
    }

    if (llmWake) {
      if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
        await this.suppressMutedSender(event, actions, settings);
        return actions;
      }
      const run = () =>
        this.finishLlmWake(
          event,
          llmWake,
          Boolean(llmFromCmd),
          senderIsAdmin,
          settings,
          actions,
          nowMs,
        );
      if (options?.backgroundLlm) {
        this.enqueueBackground(run, "llm");
        return actions;
      }
      await run();
      return actions;
    }

    const unknownBang = parseUnknownBang(event.text);
    if (unknownBang) {
      if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
        await this.suppressMutedSender(event, actions, settings);
        return actions;
      }
      await this.runCommandCleanup(event, () =>
        this.handleUnknownCommand(
          event,
          unknownBang,
          senderIsAdmin,
          settings,
          actions,
          nowMs,
        ),
      );
      const trolled = await this.trollIfTarget(event, senderId, actions, nowMs);
      await this.linkroastIfSpam(event, senderId, actions, nowMs, trolled);
      return actions;
    }

    if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
      await this.suppressMutedSender(event, actions, settings);
      return actions;
    }

    if (!senderIsAdmin) {
      const filterHit = matchFilters(event.text, settings.filters);
      if (filterHit) {
        if (settings.attemptDeleteOnFilter) {
          await this.tryDelete(event.id, actions, event);
        }
        await this.reply(
          event.conversationId,
          `Filtered a message from ${await this.chatLabel(event.sender, senderId, event.conversationId)} (matched: ${filterHit.matched}).`,
          actions,
        );
        if (filterHit.rule.warn) {
          await this.applyWarn(
            event,
            senderId,
            this.config.botUserId,
            `filter:${filterHit.matched}`,
            settings,
            actions,
          );
        }
        await this.notifyAdmins(
          event.conversationId,
          `Filter hit in ${event.conversationId}: ${await this.chatLabel(event.sender, senderId, event.conversationId)} / ${filterHit.matched}`,
          actions,
        );
        return actions;
      }

      // 0 or a negative max, or a non-positive window, disables flood.
      // Skip the record: `count > 0` would mute every message.
      if (floodDetectionEnabled(settings.floodMaxMessages, settings.floodWindowMs)) {
        const count = this.store.recordFloodEvent(
          event.conversationId,
          senderId,
          event.id,
          nowMs,
          settings.floodWindowMs,
        );
        if (count > settings.floodMaxMessages) {
          if (settings.attemptDeleteOnFlood) {
            await this.tryDelete(event.id, actions, event);
          }
          if (!this.mutationApplied(event, "flood")) {
            this.store.mute(
              event.conversationId,
              senderId,
              nowMs + settings.floodMuteMs,
              "flood",
            );
            this.markMutation(event, "flood");
          }
          this.noteMute(
            event.conversationId,
            this.config.botUserId,
            senderId,
            nowMs + settings.floodMuteMs,
            "flood",
          );
          actions.muted = true;
          await this.reply(
            event.conversationId,
            `${await this.chatLabel(event.sender, senderId, event.conversationId)} is flooding and has been soft-muted for ${Math.round(settings.floodMuteMs / 60000)} min. (X cannot kick users from group DMs.)`,
            actions,
          );
          if (settings.warnOnFlood) {
            await this.applyWarn(
              event,
              senderId,
              this.config.botUserId,
              "flood",
              settings,
              actions,
            );
          }
          return actions;
        }
      }
    }

    if (settings.xpEnabled && !skipsPassiveXp(event.text)) {
      await this.awardActivityXp(event, senderId, settings, actions, nowMs, "message");
    }

    const trolled = await this.trollIfTarget(event, senderId, actions, nowMs);
    await this.linkroastIfSpam(event, senderId, actions, nowMs, trolled);

    if (!command) {
      this.store.setLastUserMessage(
        event.conversationId,
        event.id,
        senderId,
        event.createdAt,
      );
    }

    return actions;
  }

  private async handleReaction(
    event: DmEvent,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    if (!settings.xpEnabled || !settings.xpReactionsEnabled) return;
    const senderId = event.senderId;
    if (!senderId) return;
    const senderIsAdmin = isAdmin(
      senderId,
      this.config.ownerId,
      this.config.globalAdminIds,
      this.store.listConversationAdmins(event.conversationId),
    );
    if (!senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
      await this.suppressMutedSender(event, actions, settings);
      return;
    }
    await this.awardActivityXp(event, senderId, settings, actions, nowMs, "reaction");
  }

  private async awardActivityXp(
    event: DmEvent,
    senderId: string,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
    kind: "message" | "reaction",
  ): Promise<void> {
    const gain = kind === "message" ? settings.xpPerMessage : settings.xpPerReaction;
    if (gain <= 0) return;
    const last = this.store.getXpActionAt(event.conversationId, senderId, kind);
    if (
      settings.xpCooldownMs > 0 &&
      last !== undefined &&
      nowMs - last < settings.xpCooldownMs
    ) {
      return;
    }
    const named = await this.resolveNamedUser(event.sender, senderId, event.conversationId);
    const current = this.store.getUserXp(event.conversationId, senderId);
    const next = applyXp(current.xp, gain);
    this.store.setXpActionAt(event.conversationId, senderId, kind, nowMs);
    this.store.setUserXp(
      event.conversationId,
      senderId,
      next.xp,
      named.username,
    );
    if (!next.leveledUp) return;
    await this.reply(
      event.conversationId,
      levelUpAnnouncement(displayName(named), next.level),
      actions,
    );
  }

  private async handleLevelVote(
    event: DmEvent,
    vote: "+" | "-",
    senderId: string,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    if (!event.replyTo) return;
    const targetId = this.resolveReplyUserId(event);
    if (!targetId) {
      await this.reply(event.conversationId, unresolvedReplyMessage(), actions);
      return;
    }
    if (targetId === senderId) {
      await this.reply(event.conversationId, selfLevelMessage(), actions);
      return;
    }
    const targetUser = await this.resolveNamedUser(undefined, targetId, event.conversationId);
    const giverUser = await this.resolveNamedUser(event.sender, senderId, event.conversationId);
    const targetLabel = displayName(targetUser);
    const giverLabel = displayName(giverUser);
    const last = this.store.getLevelGrantAt(event.conversationId, senderId, targetId);
    if (
      last !== undefined &&
      settings.xpLevelGrantCooldownMs > 0 &&
      nowMs - last < settings.xpLevelGrantCooldownMs
    ) {
      await this.reply(
        event.conversationId,
        formatGrantCooldown(targetLabel, settings.xpLevelGrantCooldownMs - (nowMs - last)),
        actions,
      );
      return;
    }
    const current = this.store.getUserXp(event.conversationId, targetId);
    const next = setLevel(current.xp, vote === "+" ? 1 : -1);
    if (!next.changed) {
      await this.reply(
        event.conversationId,
        vote === "+"
          ? alreadyMaxLevelMessage(targetLabel)
          : alreadyMinLevelMessage(targetLabel),
        actions,
      );
      return;
    }
    this.store.setUserXp(
      event.conversationId,
      targetId,
      next.xp,
      targetUser.username,
    );
    this.store.setLevelGrantAt(event.conversationId, senderId, targetId, nowMs);
    await this.reply(
      event.conversationId,
      vote === "+"
        ? grantAnnouncement(giverLabel, targetLabel, next.level)
        : revokeAnnouncement(giverLabel, targetLabel, next.level),
      actions,
    );
  }

  private resolveReplyUserId(event: DmEvent): string | undefined {
    const reply = event.replyTo;
    if (!reply) return undefined;
    const keys = [reply.sequenceId, reply.eventId].filter(
      (key): key is string => Boolean(key),
    );
    for (const key of keys) {
      const senderId = this.store.lookupMessageAuthor(event.conversationId, key);
      if (senderId) return senderId;
    }
    const historySender = this.chatHistory.senderIdByKeys(event.conversationId, keys);
    if (historySender) return historySender;
    if (reply.verified && reply.senderId) return reply.senderId;
    return undefined;
  }

  /**
   * Command cleanup, the model call, then troll and link roast.
   * Activity passes `backgroundLlm` so this does not block the stream reader.
   * A recoverable Chat error is queued instead of thrown.
   */
  private async finishLlmWake(
    event: DmEvent,
    request: LlmWakeMatch,
    llmFromCmd: boolean,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const senderId = event.senderId!;
    const work = async () => {
      const outcome = await this.handleLlm(
        event,
        request,
        senderIsAdmin,
        settings,
        actions,
        nowMs,
      );
      if (outcome.status === "blocked") {
        await this.deferBlockedLlm(event, request, actions, nowMs, outcome);
      }
    };
    try {
      if (llmFromCmd) await this.runCommandCleanup(event, work);
      else await work();
    } catch (error) {
      if (!isRecoverableChatError(error)) throw error;
      log.warn(
        `LLM ${request.kind} hit a recoverable Chat error conversation=${event.conversationId}`,
        error,
      );
      await this.deferBlockedLlm(event, request, actions, nowMs, {
        status: "blocked",
        retryAfterMs: readRetryAfterMs(error),
      });
    }
    const trolled = await this.trollIfTarget(event, senderId, actions, nowMs);
    await this.linkroastIfSpam(event, senderId, actions, nowMs, trolled);
  }

  private async handleLlm(
    event: DmEvent,
    request: LlmWakeMatch,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
    options?: { fromRetry?: boolean; inlineHistoryRetry?: boolean; cachedAnswer?: string },
  ): Promise<LlmHandleOutcome> {
    const conversationId = event.conversationId;
    const senderId = event.senderId!;
    const fromRetry = options?.fromRetry === true;

    if (!settings.llmEnabled) {
      if (fromRetry) return { status: "done" };
      await this.reply(
        conversationId,
        "LLM replies are disabled in this group. An admin can `!set llm_enabled on`.",
        actions,
      );
      return { status: "done" };
    }

    if (settings.llmAllow === "admins" && !senderIsAdmin) {
      if (fromRetry) return { status: "done" };
      await this.reply(
        conversationId,
        "LLM commands are limited to configured admins in this group.",
        actions,
      );
      return { status: "done" };
    }

    if (!request.prompt && request.kind === "ask") {
      if (fromRetry) return { status: "done" };
      await this.reply(
        conversationId,
        "Ask me with `!ask your question`, or address me with `@bot …`. `!summarize` and `!analyze` load group history (X API reads + LLM tokens).",
        actions,
      );
      return { status: "done" };
    }

    if (!this.llmClient) {
      if (fromRetry) return { status: "done" };
      await this.reply(
        conversationId,
        "LLM replies are not configured. Set LLM_PROVIDER (openai, grok, or local) and the matching key/URL: OPENAI_API_KEY, XAI_API_KEY, or LLM_BASE_URL for a local server.",
        actions,
      );
      return { status: "done" };
    }

    if (!fromRetry) {
      const uses = this.store.recordLlmUse(
        conversationId,
        senderId,
        nowMs,
        settings.llmRateLimitWindowMs,
      );
      if (uses > settings.llmRateLimitPerUser) {
        await this.reply(
          conversationId,
          `Slow down — LLM rate limit is ${settings.llmRateLimitPerUser} requests / ${Math.round(settings.llmRateLimitWindowMs / 1000)}s per user.`,
          actions,
        );
        return { status: "done" };
      }
    }

    if (options?.cachedAnswer) {
      return this.sendLlmAnswer(conversationId, options.cachedAnswer, settings, actions);
    }

    const loaded = await this.loadLlmHistory(
      event,
      request,
      settings,
      options?.inlineHistoryRetry ?? !fromRetry,
    );
    if (!loaded.ok) {
      return { status: "blocked", retryAfterMs: loaded.retryAfterMs };
    }

    const mode: LlmContextMode = request.kind === "ask" ? settings.llmContextMode : "full";
    const assembled = selectContextTurns(loaded.turns, mode, {
      noneRecentMessages: settings.llmNoneRecentMessages,
      recentMessages: loaded.recentCap ?? settings.llmRecentMessages,
      fullMaxMessages: settings.llmFullMaxMessages,
      fullMaxChars: settings.llmFullMaxChars,
      truncate: settings.llmTruncate,
    });

    const question =
      request.kind === "summarize"
        ? request.prompt || "Summarize this group conversation."
        : request.kind === "analyze"
          ? request.prompt || "What are the main topics, decisions, and unanswered questions?"
          : request.prompt;

    const timelines = await this.timelinesForQuestion(event, question);
    log.info(
      `LLM ${request.kind} conversation=${conversationId} user=${senderId} mode=${assembled.mode} turns=${assembled.turns.length} truncated=${assembled.truncated} degraded=${loaded.degraded} x_pages=${loaded.pages} timelines=${timelines.length}`,
    );

    let answer: string | undefined;
    try {
      const messages = buildLlmMessages({
        systemPrompt: settings.llmSystemPrompt,
        context: assembled,
        question,
        askerLabel: await this.chatLabel(event.sender, senderId, conversationId),
        kind: request.kind,
        extraContext: [formatTimelineContext(timelines), loaded.searchContext]
          .filter((part) => part && part.trim())
          .join("\n\n") || undefined,
        toolNote: USER_CONTEXT_TOOL_NOTE,
      });
      answer = await runAgent({
        llm: this.llmClient,
        pool: this.llmPool(),
        messages,
        tools: this.contextTools(),
        parallelQuestion: request.kind === "ask" ? question : undefined,
      });
      return await this.sendLlmAnswer(conversationId, answer, settings, actions);
    } catch (error) {
      if (isRecoverableChatError(error)) {
        return {
          status: "blocked",
          retryAfterMs: readRetryAfterMs(error),
          ...(answer ? { cachedAnswer: answer } : {}),
        };
      }
      log.warn(`LLM completion failed for conversation=${conversationId}`, error);
      try {
        await this.reply(
          conversationId,
          "The language model failed to reply. Try again later.",
          actions,
        );
      } catch (sendError) {
        if (isRecoverableChatError(sendError)) {
          return {
            status: "blocked",
            retryAfterMs: readRetryAfterMs(sendError),
            ...(answer ? { cachedAnswer: answer } : {}),
          };
        }
        log.warn(`LLM failure reply was not sent conversation=${conversationId}`, sendError);
      }
      return { status: "done" };
    }
  }

  private async sendLlmAnswer(
    conversationId: string,
    answer: string,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
  ): Promise<LlmHandleOutcome> {
    try {
      const chunks = splitReply(answer, settings.llmMaxReplyChars);
      for (const chunk of chunks) {
        await this.reply(conversationId, chunk, actions);
      }
      actions.llm = true;
      return { status: "done" };
    } catch (error) {
      if (isRecoverableChatError(error)) {
        return { status: "blocked", retryAfterMs: readRetryAfterMs(error), cachedAnswer: answer };
      }
      throw error;
    }
  }

  /**
   * One bounded sleep, then a second history read. `!ask` continues with empty
   * context when that still fails. Summarize and analyze need the history, so
   * they come back blocked and the caller queues a retry.
   */
  private async loadLlmHistory(
    event: DmEvent,
    request: LlmWakeMatch,
    settings: ResolvedConversationConfig,
    inlineRetry: boolean,
  ): Promise<
    | {
        ok: true;
        turns: Awaited<ReturnType<typeof fetchConversationTurns>>["turns"];
        pages: number;
        degraded: boolean;
        recentCap?: number;
        searchContext?: string;
      }
    | { ok: false; retryAfterMs?: number }
  > {
    const mode: LlmContextMode = request.kind === "ask" ? settings.llmContextMode : "full";
    const perConversation = this.store.getSettings(event.conversationId)?.llm_recent_messages;
    const localRecent =
      request.kind === "ask" && mode === "recent"
        ? (perConversation ?? LOCAL_ASK_RECENT_MESSAGES)
        : settings.llmRecentMessages;
    const fetchCap = isFullContextMode(mode)
      ? settings.llmFullMaxMessages
      : mode === "recent"
        ? this.chatHistory.enabled && isChatGroupId(event.conversationId)
          ? localRecent
          : settings.llmRecentMessages
        : settings.llmNoneRecentMessages;
    if (
      this.chatHistory.enabled &&
      isChatGroupId(event.conversationId) &&
      fetchCap > 0
    ) {
      const turns = this.chatHistory.recentTurns(event.conversationId, fetchCap, {
        excludeEventId: event.id,
        includeDeleted: this.chatHistory.includeDeleted,
      });
      const searchContext = this.chatHistory.searchContext(
        event.conversationId,
        request.prompt,
        Date.now(),
        { excludeEventId: event.id, includeDeleted: this.chatHistory.includeDeleted },
      );
      return {
        ok: true,
        turns,
        pages: 0,
        degraded: turns.length === 0,
        recentCap: mode === "recent" ? fetchCap : undefined,
        ...(searchContext ? { searchContext } : {}),
      };
    }
    if (fetchCap <= 0) return { ok: true, turns: [], pages: 0, degraded: false };

    const attempt = () =>
      fetchConversationTurns(this.client, event.conversationId, {
        maxMessages: fetchCap,
        maxPages: settings.llmMaxPages,
        excludeEventId: event.id,
      });

    try {
      const fetched = await attempt();
      return { ok: true, turns: fetched.turns, pages: fetched.pages, degraded: false };
    } catch (error) {
      if (isChatGroupId(event.conversationId)) this.historyBackoff.note(error);
      if (!isRecoverableChatError(error)) throw error;
      if (!inlineRetry) return this.historyAfterRetry(event, request, error);
      const waitMs = boundedHistoryRetryMs(readRetryAfterMs(error));
      log.warn(
        waitMs > 0
          ? `LLM history rate-limited conversation=${event.conversationId}; retrying once after ${waitMs}ms`
          : `LLM history rate-limited conversation=${event.conversationId}; retrying once`,
      );
      if (waitMs > 0) await this.sleep(waitMs);
      try {
        const fetched = await attempt();
        return { ok: true, turns: fetched.turns, pages: fetched.pages, degraded: false };
      } catch (retryError) {
        if (isChatGroupId(event.conversationId)) this.historyBackoff.note(retryError);
        if (!isRecoverableChatError(retryError)) throw retryError;
        return this.historyAfterRetry(event, request, retryError);
      }
    }
  }

  private historyAfterRetry(
    event: DmEvent,
    request: LlmWakeMatch,
    error: unknown,
  ):
    | {
        ok: true;
        turns: Awaited<ReturnType<typeof fetchConversationTurns>>["turns"];
        pages: number;
        degraded: boolean;
      }
    | { ok: false; retryAfterMs?: number } {
    if (request.kind === "ask") {
      log.warn(
        `LLM history unavailable conversation=${event.conversationId}; answering without chat context`,
      );
      return { ok: true, turns: [], pages: 0, degraded: true };
    }
    log.warn(
      `LLM history unavailable conversation=${event.conversationId}; will retry ${request.kind}`,
    );
    return { ok: false, retryAfterMs: readRetryAfterMs(error) };
  }

  private async deferBlockedLlm(
    event: DmEvent,
    request: LlmWakeMatch,
    actions: EngineActions,
    nowMs: number,
    outcome: Extract<LlmHandleOutcome, { status: "blocked" }>,
  ): Promise<void> {
    const existing = this.store.getLlmRetry(event.conversationId, event.id);
    const previous = existing ? parseLlmRetryPayload(existing.payload) : undefined;
    const payload = snapshotLlmRetry({
      request,
      event,
      acked: previous?.acked ?? false,
      cachedAnswer: outcome.cachedAnswer ?? previous?.cachedAnswer,
    });
    const attempts = existing?.attempts ?? 0;
    const createdAtMs = existing?.createdAtMs ?? nowMs;
    const nextAttemptMs = nowMs + llmRetryDelayMs(outcome.retryAfterMs, attempts);
    const save = (next = payload) => {
      this.store.upsertLlmRetry({
        conversationId: event.conversationId,
        eventId: event.id,
        payload: JSON.stringify(next),
        attempts,
        nextAttemptMs,
        createdAtMs,
      });
    };
    save();
    log.warn(
      `LLM ${request.kind} held for retry conversation=${event.conversationId} event=${event.id} in ${nextAttemptMs - nowMs}ms`,
    );
    if (payload.acked) return;
    try {
      await this.reply(event.conversationId, LLM_RATE_LIMIT_ACK, actions);
      payload.acked = true;
      save();
    } catch (error) {
      log.warn(`LLM rate-limit ack failed conversation=${event.conversationId}`, error);
    }
  }

  /**
   * Activity's catch path. Returns true when this event is a freeform LLM ask
   * and the error is a Chat rate limit, so the stream does not treat it as a drop.
   */
  async holdLlmForChatLimit(event: DmEvent, error: unknown, nowMs = Date.now()): Promise<boolean> {
    if (!event.conversationId || !event.senderId) return false;
    if (!isRecoverableChatError(error)) return false;
    const settings = this.conversationConfig(event.conversationId);
    const request = this.llmRequestForEvent(event, settings);
    if (!request) return false;
    const actions = emptyActions();
    await commandContext.run(event, () =>
      this.deferBlockedLlm(event, request, actions, nowMs, {
        status: "blocked",
        retryAfterMs: readRetryAfterMs(error),
      }),
    );
    return true;
  }

  /**
   * Run due `llm_retry_jobs`. A still-limited Chat API stops the batch.
   * Returns how many jobs finished (answered or given up).
   */
  async drainLlmRetries(nowMs = Date.now()): Promise<number> {
    if (this.drainingLlmRetries) return 0;
    this.drainingLlmRetries = true;
    let finished = 0;
    try {
      const due = this.store.listDueLlmRetries(nowMs, LLM_RETRY_DRAIN_BATCH);
      for (const job of due) {
        try {
          const outcome = await this.settleLlmRetry(job, nowMs);
          if (outcome === "done") finished += 1;
          if (outcome === "stop") break;
        } catch (error) {
          log.warn(`LLM retry job ${job.id} failed conversation=${job.conversationId}`, error);
          if (!isRecoverableChatError(error)) this.store.deleteLlmRetry(job.id);
          break;
        }
      }
    } finally {
      this.drainingLlmRetries = false;
    }
    return finished;
  }

  private async settleLlmRetry(
    job: {
      id: number;
      conversationId: string;
      eventId: string;
      payload: string;
      attempts: number;
      nextAttemptMs: number;
      createdAtMs: number;
    },
    nowMs: number,
  ): Promise<"done" | "stop" | "continue"> {
    const payload = parseLlmRetryPayload(job.payload);
    if (!payload) {
      log.warn(`Dropping malformed LLM retry job ${job.id}`);
      this.store.deleteLlmRetry(job.id);
      return "done";
    }
    const event = dmEventFromLlmRetry(payload);
    if (llmRetryExhausted(job, nowMs)) {
      await this.giveUpLlmRetry(job.id, event);
      return "done";
    }
    const settings = this.conversationConfig(event.conversationId);
    const senderId = event.senderId ?? "";
    const senderIsAdmin = isAdmin(
      senderId,
      this.config.ownerId,
      this.config.globalAdminIds,
      this.store.listConversationAdmins(event.conversationId),
    );
    if (senderId && !senderIsAdmin && this.store.isMuted(event.conversationId, senderId, nowMs)) {
      this.store.deleteLlmRetry(job.id);
      return "done";
    }
    const actions = emptyActions();
    const outcome = await commandContext.run(event, () =>
      this.handleLlm(
        event,
        { kind: payload.kind, prompt: payload.prompt },
        senderIsAdmin,
        settings,
        actions,
        nowMs,
        {
          fromRetry: true,
          inlineHistoryRetry: false,
          cachedAnswer: payload.cachedAnswer,
        },
      ),
    );
    if (outcome.status === "done") {
      this.store.deleteLlmRetry(job.id);
      return "done";
    }
    const attempts = job.attempts + 1;
    if (llmRetryExhausted({ attempts, createdAtMs: job.createdAtMs }, nowMs)) {
      await this.giveUpLlmRetry(job.id, event);
      return "stop";
    }
    const nextPayload = snapshotLlmRetry({
      request: { kind: payload.kind, prompt: payload.prompt },
      event,
      acked: payload.acked,
      cachedAnswer: outcome.cachedAnswer ?? payload.cachedAnswer,
    });
    this.store.upsertLlmRetry({
      conversationId: job.conversationId,
      eventId: job.eventId,
      payload: JSON.stringify(nextPayload),
      attempts,
      nextAttemptMs: nowMs + llmRetryDelayMs(outcome.retryAfterMs, attempts),
      createdAtMs: job.createdAtMs,
    });
    log.warn(
      `LLM retry still rate-limited conversation=${job.conversationId} event=${job.eventId} attempt=${attempts}`,
    );
    return "stop";
  }

  private async giveUpLlmRetry(id: number, event: DmEvent): Promise<void> {
    const actions = emptyActions();
    try {
      await commandContext.run(event, () =>
        this.reply(event.conversationId, LLM_RATE_LIMIT_GAVE_UP, actions),
      );
    } catch (error) {
      log.warn(`LLM retry give-up was not sent conversation=${event.conversationId}`, error);
    }
    this.store.deleteLlmRetry(id);
  }

  private llmRequestForEvent(
    event: DmEvent,
    settings: ResolvedConversationConfig,
  ): LlmWakeMatch | undefined {
    const command = parseCommand(event.text);
    const fromCmd =
      command && isLlmCommandName(command.name) ? llmRequestFromCommand(command) : undefined;
    return (
      fromCmd ??
      parseLlmWake(event.text, {
        botUsername: this.config.botUsername,
        botUserId: this.config.botUserId,
        wakePrefixes: settings.llmWakePrefixes,
        mentions: event.mentions,
      }) ??
      this.replyToBotWake(event, settings)
    );
  }

  /**
   * A reply to this bot's own message is the same ask as `@botname …`.
   * Bang lines stay on the command path. LLM off, or `llm_reply_wake` off,
   * leaves the line as ordinary chat.
   */
  private replyToBotWake(
    event: DmEvent,
    settings: ResolvedConversationConfig,
  ): LlmWakeMatch | undefined {
    if (!settings.llmEnabled || !settings.llmReplyWake) return undefined;
    if (isCommandMessage(event.text)) return undefined;
    if (!this.repliesToBot(event)) return undefined;
    const prompt = event.text?.trim() ?? "";
    if (!prompt) return undefined;
    return { kind: "ask", prompt };
  }

  private sleep(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  /**
   * Witty reply for a bang command this bot does not implement.
   * Stays quiet when the LLM cannot run or the shared per-user limit is spent,
   * so invented commands do not spam the group.
   */
  private async handleUnknownCommand(
    event: DmEvent,
    unknown: UnknownBangCommand,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const conversationId = event.conversationId;
    const senderId = event.senderId!;
    const skip = this.unknownCommandSkipReason(settings, senderIsAdmin);
    if (skip) {
      log.debug(
        `Unknown command skipped (${skip}) conversation=${conversationId} token=${unknown.token}`,
      );
      return;
    }

    const uses = this.store.recordLlmUse(
      conversationId,
      senderId,
      nowMs,
      settings.llmRateLimitWindowMs,
    );
    if (uses > settings.llmRateLimitPerUser) {
      log.debug(
        `Unknown command skipped (rate-limit) conversation=${conversationId} token=${unknown.token}`,
      );
      return;
    }

    log.info(
      `LLM unknown conversation=${conversationId} user=${senderId} token=${unknown.token}`,
    );

    try {
      const messages = buildUnknownCommandMessages({
        token: unknown.token,
        args: unknown.args,
        maxChars: settings.llmMaxReplyChars,
      });
      const answer = await this.llmClient!.complete(messages);
      const reply = splitReply(answer, settings.llmMaxReplyChars)[0]?.trim();
      if (!reply) return;
      await this.reply(conversationId, reply, actions);
      actions.llm = true;
    } catch (error) {
      log.warn(
        `Unknown-command LLM reply failed for conversation=${conversationId}`,
        error,
      );
    }
  }

  private unknownCommandSkipReason(
    settings: ResolvedConversationConfig,
    senderIsAdmin: boolean,
  ): string | undefined {
    if (!settings.llmEnabled) return "llm-disabled";
    if (settings.llmAllow === "admins" && !senderIsAdmin) return "llm-admins-only";
    if (!this.llmClient) return "llm-unconfigured";
    return undefined;
  }

  /**
   * Classic group DMs are always moderated. An encrypted Chat group stays
   * quiet until `BOT_OWNER_ID` sends `!auth`, unless it was grandfathered
   * from a watermark that existed before that gate.
   */
  private chatMayAct(conversationId: string): boolean {
    if (!isChatGroupId(conversationId)) return true;
    return this.store.isChatAuthorized(conversationId);
  }

  private conversationConfig(conversationId: string): ResolvedConversationConfig {
    return resolveConversationConfig(
      this.config.defaults,
      this.store.getSettings(conversationId),
    );
  }

  /**
   * Claim this event before any reply, delete, XP write, or image send.
   * Returns true when a previous delivery of the same Chat message already
   * ran (or was claimed). Activity push and the catch-up poll decrypt one
   * ciphertext under different raw ids. Leaves were the only path that
   * noticed, so commands, XP errors, LLM replies, and image posts ran again
   * on the later poll.
   */
  private alreadyHandled(event: DmEvent): boolean {
    const keys = eventReplayKeys(event);
    const leaveKey =
      event.eventType === "ParticipantsLeave" ? leaveReplayKey(event) : undefined;
    const seen =
      keys.some((key) => this.store.hasProcessed(key)) ||
      (leaveKey ? this.store.hasProcessed(leaveKey) : false) ||
      (event.sequenceId
        ? this.store.hasProcessedChatSequence(
            event.conversationId,
            event.sequenceId,
            event.id,
          )
        : false);
    for (const key of keys) this.store.markProcessed(key, event.createdAt);
    if (!seen) this.claimedEvents.add(event);
    return seen;
  }

  private releaseHandled(event: DmEvent): void {
    for (const key of eventReplayKeys(event)) this.store.clearProcessed(key);
    const leaveKey = event.eventType === "ParticipantsLeave" ? leaveReplayKey(event) : undefined;
    if (leaveKey) this.store.clearProcessed(leaveKey);
  }

  private mutationKey(event: DmEvent, kind: string): string {
    return `applied:${kind}:${event.id}`;
  }

  private mutationApplied(event: DmEvent, kind: string): boolean {
    return this.store.hasProcessed(this.mutationKey(event, kind));
  }

  private markMutation(event: DmEvent, kind: string): void {
    this.store.markProcessed(this.mutationKey(event, kind), event.createdAt);
  }

  /** Index every id this message is known by, so a later +/− can find the author. */
  private rememberInboundAliases(event: DmEvent): void {
    if (event.eventType !== "MessageCreate" || !event.conversationId) return;
    if (!isGroupConversation(event.conversationId)) return;
    const senderId = event.senderId;
    if (!senderId || senderId === this.config.botUserId) return;
    this.rememberMessageAuthors(event, senderId);
  }

  /** Persist author ids for this message, including the bot's own sends. */
  private rememberMessageAuthors(event: DmEvent, senderId: string): void {
    if (event.eventType !== "MessageCreate" || !event.conversationId || !senderId) return;
    if (!isGroupConversation(event.conversationId)) return;
    const keys = [event.id, event.sequenceId];
    for (const alias of event.aliasIds ?? []) {
      if (!alias.startsWith("cipher:")) keys.push(alias);
    }
    for (const key of keys) {
      if (!key) continue;
      if (this.store.lookupMessageAuthor(event.conversationId, key)) continue;
      this.store.rememberMessageAuthor(event.conversationId, key, senderId);
    }
  }

  private async handleLeave(
    event: DmEvent,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
  ): Promise<void> {
    const replayKey = leaveReplayKey(event);
    const listed =
      event.participants.length > 0
        ? event.participants
        : event.participantIds.map((id) => ({ id }));
    if (listed.some((user) => user.id === this.config.botUserId)) {
      this.noteBotLeft(event.conversationId);
    }
    if (replayKey) {
      if (this.store.hasProcessed(replayKey)) return;
      this.store.markProcessed(replayKey, event.createdAt);
    }
    if (!settings.leaveEnabled) return;

    const seen = new Set<string>();
    for (const user of listed) {
      if (!user.id || seen.has(user.id)) continue;
      seen.add(user.id);
      if (user.id === this.config.botUserId) continue;
      const resolved = await this.resolveLeaver(user);
      const text = leaveAnnouncementText(resolved, settings.leaveText);
      if (text) await this.reply(event.conversationId, text, actions);
    }
  }

  /**
   * Same resolution as a leave announcement: use the profile on the event
   * when it already has a username, otherwise `GET /2/users/:id`.
   * Encrypted Chat messages usually arrive with only the numeric sender id.
   * Dice, minesweeper, and the word/solo games share this label.
   */
  private async diceRoller(event: DmEvent): Promise<string> {
    return resolveDiceRoller(event, (userId) => this.lookupDiceUser(userId));
  }

  /**
   * Challenge target for a multiplayer game.
   * `@user` wins. A bare command uses a trusted reply sender (encrypted Chat
   * sets `replyToSenderId` only when the preview validates). A move ignores
   * the reply so `!tictactoe 5` while quoting someone is still a move.
   */
  private async multiplayerOpponent(
    event: DmEvent,
    args: string,
  ): Promise<{ challenged?: GamePlayer; rest: string; error?: string }> {
    const split = splitLeadingMention(args);
    if (split.username) {
      const user = await this.resolveTarget(
        { raw: `@${split.username}`, username: split.username },
        event,
      );
      if (!user?.id) return { rest: split.rest, error: "Could not resolve that user." };
      if (user.id === this.config.botUserId || user.id === event.senderId) {
        return { rest: split.rest, error: "Pick someone else." };
      }
      return { challenged: await this.gamePlayer(user), rest: split.rest };
    }
    if (split.rest) return { rest: split.rest };
    const replyId = event.replyToSenderId ?? this.resolveReplyUserId(event);
    if (!replyId) return { rest: "" };
    if (replyId === event.senderId) {
      return { rest: "", error: "Reply to someone else, or pass @user." };
    }
    if (replyId === this.config.botUserId) return { rest: "", error: "Pick someone else." };
    const label = await resolveDiceRoller({ senderId: replyId }, (id) => this.lookupDiceUser(id));
    return { challenged: namedPlayer(replyId, label), rest: "" };
  }

  private async gamePlayer(user: XUser): Promise<GamePlayer> {
    const label = await resolveDiceRoller(
      { sender: user, senderId: user.id },
      (id) => this.lookupDiceUser(id),
    );
    return namedPlayer(user.id, label);
  }

  private async handleMultiplayer(
    event: DmEvent,
    command: Extract<ParsedCommand, { name: MultiplayerKind }>,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const actor = namedPlayer(event.senderId!, await this.diceRoller(event));
    let challenged: GamePlayer | undefined;
    let args = command.args ?? "";
    if (command.name !== "story") {
      const target = await this.multiplayerOpponent(event, args);
      if (target.error) {
        await this.reply(event.conversationId, target.error, actions);
        return;
      }
      challenged = target.challenged;
      args = target.rest;
    }
    await this.reply(
      event.conversationId,
      this.gameRoom.play(command.name, {
        conversationId: event.conversationId,
        actor,
        challenged,
        args,
        nowMs,
      }),
      actions,
    );
  }

  /**
   * Casino games share the dice name lookup. Fun chips stay in memory.
   * An XP wager debits the wallet only when the balance covers it.
   */
  private async handleCasino(
    event: DmEvent,
    game: CasinoGame,
    args: string,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const conversationId = event.conversationId;
    const userId = event.senderId!;
    const label = await this.diceRoller(event);
    const bare = event.sender?.username?.replace(/^@/, "");
    const username = bare && !isNumericUserId(bare) ? bare : undefined;
    const text = playCasino(this.casino, {
      game,
      args,
      conversationId,
      userId,
      label,
      nowMs,
      rng: () => this.nextRandom(),
      xp: {
        enabled: settings.xpEnabled,
        get: () => this.store.getUserXp(conversationId, userId).xp,
        set: (xp) => this.store.setUserXp(conversationId, userId, xp, username),
      },
    });
    try {
      await this.reply(conversationId, text, actions);
    } catch {
      // The hand is already settled. The send path has already retried a
      // shorter quote and a plain message. This line names the command only.
      log.warn(
        `Casino result was not delivered conversation=${conversationId} command=${casinoCommandName(game, args)}`,
      );
    }
  }

  private async lookupDiceUser(userId: string): Promise<XUser | undefined> {
    const cached = this.namedUsers.get(userId);
    if (cached) return cached;
    try {
      const fetched = await this.client.getUserById(userId);
      if (fetched) this.namedUsers.set(userId, fetched);
      return fetched;
    } catch (error) {
      log.warn(`Could not look up user ${userId} for a game`, error);
      return undefined;
    }
  }

  private async resolveLeaver(user: XUser): Promise<XUser> {
    return this.resolveNamedUser(user, user.id);
  }

  /**
   * @handle or display name for a chat line. Looks the account up when the
   * event only carried a numeric id (encrypted Chat does not expand users).
   */
  private async chatLabel(
    user: XUser | undefined,
    userId: string,
    conversationId?: string,
  ): Promise<string> {
    const resolved = await this.resolveNamedUser(user, userId, conversationId);
    return displayName(resolved);
  }

  private async resolveNamedUser(
    user: XUser | undefined,
    userId: string,
    conversationId?: string,
  ): Promise<XUser> {
    const direct = namedUser(user, userId);
    if (direct) {
      this.namedUsers.set(userId, direct);
      this.chatHistory.noteSender(userId, displayName(direct));
      return direct;
    }
    const cached = userId ? this.namedUsers.get(userId) : undefined;
    if (cached) return cached;

    if (userId) {
      try {
        const fetched = namedUser(await this.client.getUserById(userId), userId);
        if (fetched) {
          this.namedUsers.set(userId, fetched);
          this.chatHistory.noteSender(userId, displayName(fetched));
          return fetched;
        }
      } catch (error) {
        log.warn(`Could not look up user ${userId} for a chat label`, error);
      }
    }

    if (conversationId && userId) {
      const stored = this.store.getUserXp(conversationId, userId).username;
      const fromStore = namedUser(
        stored ? { id: userId, username: stored.replace(/^@/, "") } : undefined,
        userId,
      );
      if (fromStore) {
        this.namedUsers.set(userId, fromStore);
        return fromStore;
      }
    }

    return user?.id ? user : { id: userId };
  }

  private async handleJoin(
    event: DmEvent,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
  ): Promise<void> {
    this.rememberEventMembers(event);
    if (!settings.welcomeEnabled) return;
    const joiners: XUser[] =
      event.participants.length > 0
        ? event.participants
        : event.participantIds.map((id) => ({ id }));
    for (const user of joiners) {
      if (user.id === this.config.botUserId) continue;
      const resolved = await this.resolveNamedUser(user, user.id, event.conversationId);
      const text = membershipText(settings.welcomeText, resolved);
      if (text) {
        await this.reply(event.conversationId, text, actions);
      }
    }
  }

  /**
   * Reply in this chat when someone on the troll list speaks, or when
   * troll-all is on and anyone who is not the bot speaks. Each person has
   * their own cooldown. Replays never reach here: `alreadyHandled` claims
   * the event first. Muted, filtered, and flood-stopped messages return
   * before this runs. `!troll` and `!untroll` skip this call. A reply to
   * the bot, a line aimed at the bot, and an open `!request` answer do too.
   */
  private async trollIfTarget(
    event: DmEvent,
    senderId: string,
    actions: EngineActions,
    nowMs: number,
  ): Promise<boolean> {
    const latest = event.text?.trim() ?? "";
    if (!latest || !senderId || senderId === this.config.botUserId) return false;
    if (this.trollMessageIsForBot(event)) return false;
    const listed = this.store.getTrollTarget(event.conversationId, senderId);
    if (listed) {
      return this.postTroll(event, listed, latest, actions, nowMs, true);
    }
    if (!this.store.isTrollAllEnabled(event.conversationId)) return false;
    const covered = this.store.getTrollAllState(event.conversationId, senderId) ?? {
      userId: senderId,
      username: trollHandleFromUser(event.sender),
      lastMs: 0,
      roastNext: 0 as const,
    };
    return this.postTroll(event, covered, latest, actions, nowMs, false);
  }

  private async postTroll(
    event: DmEvent,
    target: { userId: string; username?: string; lastMs: number; roastNext: 0 | 1 },
    latest: string,
    actions: EngineActions,
    nowMs: number,
    listed: boolean,
  ): Promise<boolean> {
    if (target.lastMs > 0 && nowMs - target.lastMs < TROLL_COOLDOWN_MS) return false;
    const wantRoast = target.roastNext === 1;
    const label = await this.trollLabel(
      target,
      event.conversationId,
      listed ? undefined : event.sender,
    );
    let reply: string;
    try {
      reply = await this.composeTroll(event, target.userId, label, latest, wantRoast);
    } catch (error) {
      log.warn(`Troll reply failed conversation=${event.conversationId}`, error);
      reply = momJoke(label, () => this.nextRandom());
    }
    reply = sanitizeTrollReply(reply, label, [target.userId], () => this.nextRandom());
    const next = wantRoast ? 0 : 1;
    if (listed) {
      this.store.markTrollSent(event.conversationId, target.userId, nowMs, next);
      if (this.store.isTrollAllEnabled(event.conversationId)) {
        this.store.markTrollAllSent(
          event.conversationId,
          target.userId,
          target.username,
          nowMs,
          next,
        );
      }
    } else {
      this.store.markTrollAllSent(
        event.conversationId,
        target.userId,
        target.username ?? trollHandleFromUser(event.sender),
        nowMs,
        next,
      );
    }
    await this.reply(event.conversationId, reply, actions);
    return true;
  }

  /**
   * Continuous troll stays quiet when the line is for the bot.
   * A trusted reply to the bot counts. So does the same wake `!ask` uses
   * (`@botname`, a configured prefix, or an @mention of the bot).
   * An open `!request` answer is handled before this runs.
   */
  private trollMessageIsForBot(event: DmEvent): boolean {
    if (this.repliesToBot(event)) return true;
    return this.directedAtBot(event);
  }

  private repliesToBot(event: DmEvent): boolean {
    const botId = this.config.botUserId;
    if (!botId) return false;
    if (event.replyToSenderId === botId) return true;
    return this.resolveReplyUserId(event) === botId;
  }

  private directedAtBot(event: DmEvent): boolean {
    const settings = this.conversationConfig(event.conversationId);
    if (
      parseLlmWake(event.text, {
        botUsername: this.config.botUsername,
        botUserId: this.config.botUserId,
        wakePrefixes: settings.llmWakePrefixes,
        mentions: event.mentions,
      })
    ) {
      return true;
    }
    const command = parseCommand(event.text);
    if (command && isLlmCommandName(command.name)) return true;
    const handle = this.config.botUsername?.replace(/^@/, "").toLowerCase();
    const botId = this.config.botUserId;
    for (const mention of event.mentions) {
      if (botId && mention.id === botId) return true;
      const name = mention.username.replace(/^@/, "").toLowerCase();
      if (handle && name === handle) return true;
    }
    if (!handle || !event.text) return false;
    const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`@${escaped}\\b`, "i").test(event.text);
  }

  /**
   * Roast an unsolicited link while `!linkroast` is on in this conversation.
   * One short roast per message, even when the text has several links.
   * A troll reply for this same message suppresses the roast so the chat
   * does not get two of them. The bot's own messages never reach here.
   * A `!` or `/` command line is left to the command, even when it contains a URL.
   * A reply to the bot, or a message aimed at the bot, is context and is not roasted.
   */
  private async linkroastIfSpam(
    event: DmEvent,
    senderId: string,
    actions: EngineActions,
    nowMs: number,
    alreadyRoasted = false,
  ): Promise<void> {
    if (!senderId || senderId === this.config.botUserId) return;
    if (isCommandMessage(event.text)) return;
    const text = event.text ?? "";
    if (!messageHasRoastableLink(event)) return;
    if (!this.store.isLinkroastEnabled(event.conversationId)) return;
    if (
      skipsLinkroastForBotContext({
        text,
        botUserId: this.config.botUserId,
        botUsername: this.config.botUsername,
        replySenderId: event.replyToSenderId ?? this.resolveReplyUserId(event),
        mentions: event.mentions,
        wakePrefixes: this.conversationConfig(event.conversationId).llmWakePrefixes,
      })
    ) {
      return;
    }
    if (alreadyRoasted) return;
    const last = this.store.getLinkroastLastMs(event.conversationId, senderId);
    if (last !== undefined && nowMs - last < LINKROAST_COOLDOWN_MS) return;
    if (!this.claimLinkroast(event)) return;

    const label = await this.linkroastLabel(event, senderId);
    let reply: string;
    try {
      reply = await this.composeLinkroast(event, label, text);
    } catch (error) {
      log.warn(`Link roast failed conversation=${event.conversationId}`, error);
      reply = linkroastFallback(label, () => this.nextRandom());
    }
    reply = sanitizeLinkroastReply(reply, label, [senderId], () => this.nextRandom());
    this.linkroastOpeners.remember(event.conversationId, reply);
    this.store.markLinkroastSent(event.conversationId, senderId, nowMs);
    await this.reply(event.conversationId, reply, actions);
  }

  /** One link roast per inbound message id, including a second call in the same turn. */
  private claimLinkroast(event: DmEvent): boolean {
    const key = `${event.conversationId}\0${event.id}`;
    if (this.linkroastPosted.has(key)) return false;
    this.linkroastPosted.add(key);
    this.linkroastPostedOrder.push(key);
    if (this.linkroastPostedOrder.length > 200) {
      const old = this.linkroastPostedOrder.shift();
      if (old) this.linkroastPosted.delete(old);
    }
    return true;
  }

  private async composeLinkroast(
    event: DmEvent,
    label: string,
    latest: string,
  ): Promise<string> {
    const rng = () => this.nextRandom();
    if (containsBannedAgeTerm(latest)) {
      log.info(
        `Link roast used a template because the message tripped the age filter conversation=${event.conversationId}`,
      );
      return linkroastFallback(label, rng);
    }
    const settings = this.conversationConfig(event.conversationId);
    if (!this.llmClient || !settings.llmEnabled) {
      log.info(
        `Link roast fell back to a template conversation=${event.conversationId} (llm unavailable)`,
      );
      return linkroastFallback(label, rng);
    }
    const linked = statusAuthorHandles(latest, event.linkSignals?.urls ?? [])[0];
    let posts: string[] = [];
    if (linked) {
      try {
        const row = await this.publicTimelines().lookup({ username: linked });
        posts = row.posts;
      } catch (error) {
        log.warn(`Link roast timeline fetch failed conversation=${event.conversationId}`, error);
      }
    }
    try {
      const answer = await this.llmClient.complete(
        buildLinkroastMessages({
          label,
          latest,
          posts,
          recentOpeners: this.linkroastOpeners.recent(event.conversationId),
          angle: pickLinkroastAngle(rng),
          openerStyle: pickLinkroastOpenerStyle(rng),
        }),
        { temperature: LINKROAST_TEMPERATURE, maxTokens: LINKROAST_MAX_TOKENS },
      );
      return sanitizeLinkroastReply(answer, label, [event.senderId ?? ""], rng);
    } catch (error) {
      log.warn(`Link roast completion failed conversation=${event.conversationId}`, error);
      return linkroastFallback(label, rng);
    }
  }

  private async linkroastLabel(event: DmEvent, senderId: string): Promise<string> {
    const label = await this.chatLabel(event.sender, senderId, event.conversationId);
    if (!isNumericUserId(label.replace(/^@/, ""))) return label;
    return "someone";
  }

  private async handleLinkroast(
    event: DmEvent,
    command: { name: "linkroast"; action?: "on" | "off" },
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (command.action === "on") {
      if (this.store.isLinkroastEnabled(conversationId)) {
        await this.reply(conversationId, "Link roast is already on.", actions);
        return;
      }
      this.store.setLinkroastEnabled(conversationId, true);
      await this.reply(
        conversationId,
        LINKROAST_ON_ACK,
        actions,
      );
      return;
    }
    if (command.action === "off") {
      if (!this.store.isLinkroastEnabled(conversationId)) {
        await this.reply(conversationId, "Link roast is already off.", actions);
        return;
      }
      this.store.setLinkroastEnabled(conversationId, false);
      await this.reply(conversationId, "Link roast off.", actions);
      return;
    }
    await this.reply(conversationId, "Use !linkroast on or !linkroast off.", actions);
  }

  private async composeTroll(
    event: DmEvent,
    userId: string,
    label: string,
    latest: string,
    wantRoast: boolean,
  ): Promise<string> {
    const rng = () => this.nextRandom();
    if (!wantRoast || containsBannedAgeTerm(latest)) {
      if (wantRoast) {
        log.info(
          `Troll used a mom joke because the message tripped the age filter conversation=${event.conversationId}`,
        );
      }
      return momJoke(label, rng);
    }
    const settings = this.conversationConfig(event.conversationId);
    if (!this.llmClient || !settings.llmEnabled) {
      log.info(
        `Troll roast fell back to a mom joke conversation=${event.conversationId} (llm unavailable)`,
      );
      return momJoke(label, rng);
    }

    const recent = await this.trollRecentLines(event, userId);
    const posts = await this.trollPosts(event.conversationId, userId);
    try {
      const answer = await this.llmClient.complete(
        buildTrollMessages({ label, latest, recent, posts }),
      );
      return sanitizeTrollReply(answer, label, [userId], rng);
    } catch (error) {
      log.warn(`Troll roast failed conversation=${event.conversationId}`, error);
      return momJoke(label, rng);
    }
  }

  private async trollRecentLines(event: DmEvent, userId: string): Promise<string[]> {
    try {
      const fetched = await fetchConversationTurns(this.client, event.conversationId, {
        maxMessages: 30,
        maxPages: 1,
        excludeEventId: event.id,
      });
      const lines: string[] = [];
      for (const turn of fetched.turns) {
        if (turn.senderId !== userId) continue;
        const text = stripApiIds(turn.text).replace(/\s+/g, " ").trim();
        if (!text || containsBannedAgeTerm(text)) continue;
        lines.push(text.length > 240 ? `${text.slice(0, 237)}...` : text);
      }
      return lines.slice(-6);
    } catch (error) {
      log.warn(`Troll chat context failed conversation=${event.conversationId}`, error);
      return [];
    }
  }

  private async trollPosts(conversationId: string, userId: string): Promise<string[]> {
    try {
      const row = await this.publicTimelines().lookup({ userId, resolveProfile: false });
      if (row.error) {
        log.warn(
          `Troll timeline fetch failed conversation=${conversationId}; roasting from chat only`,
        );
      }
      return row.posts;
    } catch (error) {
      log.warn(
        `Troll timeline fetch failed conversation=${conversationId}; roasting from chat only`,
        error,
      );
      return [];
    }
  }

  /**
   * Public posts for people the question names. Cached. A failure is a short
   * note in the prompt, not a thrown error.
   */
  private async timelinesForQuestion(event: DmEvent, question: string): Promise<PublicTimeline[]> {
    const subjects = subjectsForQuestion({
      text: question,
      mentions: event.mentions,
      replyUserId: event.replyToSenderId ?? this.resolveReplyUserId(event),
      members: this.membersFor(event.conversationId),
      botUsername: this.config.botUsername,
      botUserId: this.config.botUserId,
    });
    if (subjects.length === 0) return [];
    try {
      return await prefetchTimelines(this.publicTimelines(), subjects);
    } catch (error) {
      log.warn(`Timeline prefetch failed conversation=${event.conversationId}`, error);
      return [];
    }
  }

  private contextTools(): AgentTool[] {
    return [
      {
        name: "lookup_user_timeline",
        description: "Read one X account's recent public posts.",
        parameters: {
          type: "object",
          properties: { username: { type: "string" } },
          required: ["username"],
        },
        run: async (args) => {
          const username = toolArg(args, "username");
          if (!username) return "Pass an @handle.";
          const row = await this.publicTimelines().lookup({ username });
          return formatTimelineResult(row);
        },
      },
      {
        name: "web_search",
        description: "Search the public web for newer information.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        run: async (args) => {
          const query = toolArg(args, "query");
          if (!query) return "Pass a search query.";
          const result = await this.publicWebSearch().search(query);
          return formatWebSearchResult(result);
        },
      },
    ];
  }

  private publicTimelines(): PublicTimelineLookup {
    if (this.deps.timeline) return this.deps.timeline;
    return (this.ownedTimeline ??= new PublicTimelineLookup(this.client));
  }

  private publicWebSearch(): WebSearch {
    if (this.deps.webSearch) return this.deps.webSearch;
    return (this.ownedSearch ??= createWebSearch());
  }

  private llmPool(): LlmWorkerPool {
    if (this.deps.llmWorkers) return this.deps.llmWorkers;
    return (this.ownedWorkers ??= new LlmWorkerPool(MAX_IN_PROCESS_LLM_WORKERS));
  }

  /**
   * `!darwin` names the requester. Extra words are ignored. The line is a
   * canned cartoon bit, not an LLM completion and not an XP spend.
   */
  private async handleDarwin(event: DmEvent, actions: EngineActions): Promise<void> {
    const who = await this.epitaphRequester(event);
    await this.reply(event.conversationId, darwinReply(who, () => this.nextRandom()), actions);
  }

  /** `!lastwords` is one canned line. It does not name a target. */
  private async handleLastWords(event: DmEvent, actions: EngineActions): Promise<void> {
    await this.reply(event.conversationId, lastWordsReply(() => this.nextRandom()), actions);
  }

  /**
   * `!finalboss` names the requester as the boss. Extra words are ignored.
   * Same canned path as `!darwin`.
   */
  private async handleFinalBoss(event: DmEvent, actions: EngineActions): Promise<void> {
    const who = await this.epitaphRequester(event);
    await this.reply(event.conversationId, finalBossReply(who, () => this.nextRandom()), actions);
  }

  /**
   * One fake roast obituary. `@user` or a display name wins. A bare command
   * uses the replied-to sender, unless that sender is the bot, then the
   * requester. With nobody to name, the subject is "this chat".
   */
  private async handleObituary(
    event: DmEvent,
    command: { name: "obituary"; target?: UserRef },
    actions: EngineActions,
  ): Promise<void> {
    const who = await this.obituaryWho(event, command.target, actions);
    if (!who) return;
    await this.reply(event.conversationId, obituaryReply(who, () => this.nextRandom()), actions);
  }

  private async epitaphRequester(event: DmEvent): Promise<string> {
    if (!event.senderId) return "";
    return (await this.diceRoller(event)).trim();
  }

  private async epitaphUserLabel(user: XUser, conversationId: string): Promise<string> {
    const storedHandle =
      user.username && !isNumericUserId(user.username)
        ? user.username.replace(/^@/, "")
        : undefined;
    return this.trollLabel({ userId: user.id, username: storedHandle }, conversationId, user);
  }

  private async obituaryWho(
    event: DmEvent,
    target: UserRef | undefined,
    actions: EngineActions,
  ): Promise<string | undefined> {
    let named: string | undefined;
    if (target) {
      const user = await this.resolveTrollUser(target, event, actions, "obituary");
      if (!user?.id) return undefined;
      if (user.id === this.config.botUserId) {
        await this.reply(event.conversationId, "Pick someone else.", actions);
        return undefined;
      }
      named = await this.epitaphUserLabel(user, event.conversationId);
    }
    let reply: string | undefined;
    if (!named) {
      const replyId = event.replyToSenderId ?? this.resolveReplyUserId(event);
      if (replyId && replyId !== this.config.botUserId) {
        let user: XUser = { id: replyId };
        try {
          user = (await this.client.getUserById(replyId)) ?? user;
        } catch (error) {
          log.warn(`Could not resolve obituary reply target conversation=${event.conversationId}`, error);
        }
        reply = await this.epitaphUserLabel(user, event.conversationId);
      }
    }
    const requester = event.senderId ? await this.epitaphRequester(event) : undefined;
    return chooseObituarySubject({ named, reply, requester });
  }

  private async handleRoast(
    event: DmEvent,
    command: { name: "roast"; target?: UserRef },
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    const user = await this.resolveTrollUser(command.target, event, actions, "roast");
    if (!user?.id) return;
    if (user.id === this.config.botUserId) {
      await this.reply(conversationId, "Pick someone else.", actions);
      return;
    }
    const storedHandle =
      user.username && !isNumericUserId(user.username)
        ? user.username.replace(/^@/, "")
        : undefined;
    const label = await this.trollLabel(
      { userId: user.id, username: storedHandle },
      conversationId,
      user,
    );
    const text = await this.composeRoast(event, user.id, label);
    await this.reply(conversationId, text, actions);
  }

  /**
   * One dunk. Same chat-history fetch and timeline call as troll mode.
   * Does not write `troll_targets`.
   */
  private async composeRoast(event: DmEvent, userId: string, label: string): Promise<string> {
    const rng = () => this.nextRandom();
    const recent = await this.trollRecentLines(event, userId);
    const posts = await this.trollPosts(event.conversationId, userId);
    const settings = this.conversationConfig(event.conversationId);
    if (!this.llmClient || !settings.llmEnabled) {
      log.info(
        `Roast fell back to a mom joke conversation=${event.conversationId} (llm unavailable)`,
      );
      return noteThinChatHistory(recent.length, momJoke(label, rng));
    }
    try {
      const answer = await this.llmClient.complete(buildRoastMessages({ label, recent, posts }));
      return noteThinChatHistory(recent.length, sanitizeTrollReply(answer, label, [userId], rng));
    } catch (error) {
      log.warn(`Roast failed conversation=${event.conversationId}`, error);
      return noteThinChatHistory(recent.length, momJoke(label, rng));
    }
  }

  private async handleTrollCommand(
    event: DmEvent,
    command: { name: "troll"; off?: boolean; target?: UserRef; all?: boolean },
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (command.off) {
      await this.replyTrollHeld(conversationId, actions);
      return;
    }
    if (command.all) {
      const already = this.store.isTrollAllEnabled(conversationId);
      if (!already) this.store.setTrollAllEnabled(conversationId, true);
      const list = await this.trollListSentence(conversationId);
      const lead = already
        ? "Troll all: on. Already enabled."
        : "Troll all: on. I'll reply when anyone talks in this chat.";
      await this.reply(conversationId, `${lead} ${list.text}`, actions);
      return;
    }
    if (!command.target && !this.trollReplySenderId(event)) {
      const list = await this.trollListSentence(conversationId);
      await this.reply(conversationId, `Troll all: ${list.all ? "on" : "off"}. ${list.text}`, actions);
      return;
    }
    const user = await this.resolveTrollUser(command.target, event, actions);
    if (!user?.id) return;
    if (user.id === this.config.botUserId) {
      await this.reply(conversationId, "Pick someone else.", actions);
      return;
    }
    const storedHandle =
      user.username && !isNumericUserId(user.username)
        ? user.username.replace(/^@/, "")
        : undefined;
    const label = await this.trollLabel(
      { userId: user.id, username: storedHandle },
      conversationId,
      user,
    );
    const existing = this.store.getTrollTarget(conversationId, user.id);
    if (existing) {
      const list = await this.trollListSentence(conversationId);
      await this.reply(conversationId, `Already trolling ${label}. ${list.text}`, actions);
      return;
    }
    this.store.addTrollTarget(conversationId, user.id, storedHandle);
    const list = await this.trollListSentence(conversationId);
    await this.reply(
      conversationId,
      `Troll mode on for ${label}. I'll reply when they talk in this chat. ${list.text}`,
      actions,
    );
  }

  /**
   * Bare `!troll off` does not clear anyone and does not turn troll-all off.
   * `!troll off @user` and `!untroll @user` remove that person.
   * `!troll off all` and `!untroll all` (or `clear`) clear that list and
   * turn troll-all off.
   */
  private async replyTrollHeld(conversationId: string, actions: EngineActions): Promise<void> {
    const list = await this.trollListSentence(conversationId);
    if (list.all) {
      await this.reply(
        conversationId,
        `Troll all stays on. ${list.text} !untroll all or !troll off all turns it off.`,
        actions,
      );
      return;
    }
    if (list.empty) {
      await this.reply(conversationId, list.text, actions);
      return;
    }
    await this.reply(
      conversationId,
      `Troll mode stays on. ${list.text} !untroll @user or !troll off @user removes someone.`,
      actions,
    );
  }

  private async handleUntroll(
    event: DmEvent,
    command: { name: "untroll"; target?: UserRef; all?: boolean },
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (command.all) {
      const hadTargets = this.store.listTrollTargets(conversationId).length > 0;
      const hadAll = this.store.isTrollAllEnabled(conversationId);
      if (!hadTargets && !hadAll) {
        await this.reply(conversationId, "Troll all: off. Troll list is empty.", actions);
        return;
      }
      this.store.clearTrollTargets(conversationId);
      this.store.setTrollAllEnabled(conversationId, false);
      const list = await this.trollListSentence(conversationId);
      const lead = hadTargets ? "Troll list cleared. " : "";
      await this.reply(conversationId, `${lead}Troll all: off. ${list.text}`, actions);
      return;
    }
    if (!command.target && !this.trollReplySenderId(event)) {
      const list = await this.trollListSentence(conversationId);
      if (list.empty) {
        await this.reply(
          conversationId,
          list.all ? `Troll all: on. ${list.text}` : list.text,
          actions,
        );
        return;
      }
      const allNote = list.all ? " Troll all: on." : "";
      await this.reply(
        conversationId,
        `Still trolling.${allNote} ${list.text} !untroll @user or !troll off @user removes someone.`,
        actions,
      );
      return;
    }
    const resolved = await this.resolveTrollUser(
      command.target,
      event,
      actions,
      "untroll",
      false,
    );
    const existing =
      (resolved?.id ? this.store.getTrollTarget(conversationId, resolved.id) : undefined) ??
      this.storedTrollTargetForHandle(conversationId, command.target, resolved);
    if (!existing) {
      if (!resolved?.id) {
        if (!command.target) {
          await this.reply(
            conversationId,
            "Who? `!untroll @user` or `!troll off @user` removes that person. Bare `!untroll` lists who is enabled.",
            actions,
          );
          return;
        }
        await this.reply(conversationId, "Could not resolve that user.", actions);
        return;
      }
      const storedHandle =
        resolved.username && !isNumericUserId(resolved.username)
          ? resolved.username.replace(/^@/, "")
          : undefined;
      const label = await this.trollLabel(
        { userId: resolved.id, username: storedHandle },
        conversationId,
        resolved,
      );
      const named = await this.trollListSentence(conversationId);
      const lead = named.all
        ? `${label} is not on the named list. Troll all: on.`
        : `${label} is not on the troll list.`;
      await this.reply(conversationId, `${lead} ${named.text}`, actions);
      return;
    }
    const user =
      resolved?.id === existing.userId
        ? resolved
        : {
            id: existing.userId,
            ...(existing.username ? { username: existing.username } : {}),
          };
    const storedHandle =
      existing.username ??
      (user.username && !isNumericUserId(user.username)
        ? user.username.replace(/^@/, "")
        : undefined);
    const label = await this.trollLabel(
      { userId: existing.userId, username: storedHandle },
      conversationId,
      user,
    );
    this.store.removeTrollTarget(conversationId, existing.userId);
    const list = await this.trollListSentence(conversationId);
    if (list.all) {
      await this.reply(
        conversationId,
        `${label} is off the named list. Troll all: on, so they still get replies. ${list.text}`,
        actions,
      );
      return;
    }
    await this.reply(conversationId, `Troll mode off for ${label}. ${list.text}`, actions);
  }

  /** "Enabled: @a, @b." or "Troll list is empty." `all` is the troll-all flag. */
  private async trollListSentence(
    conversationId: string,
  ): Promise<{ empty: boolean; all: boolean; text: string }> {
    const all = this.store.isTrollAllEnabled(conversationId);
    const targets = this.store.listTrollTargets(conversationId);
    if (targets.length === 0) return { empty: true, all, text: "Troll list is empty." };
    const labels: string[] = [];
    for (const target of targets) {
      labels.push(await this.trollLabel(target, conversationId));
    }
    return { empty: false, all, text: `Enabled: ${labels.join(", ")}.` };
  }

  /** Reply sender for a bare `!troll` / `!untroll`, when this message is a reply. */
  private trollReplySenderId(event: DmEvent): string | undefined {
    return event.replyToSenderId ?? this.resolveReplyUserId(event);
  }

  /** Operator switch. Missing or invalid file means both commands stay on. */
  private imagineToggle(nowMs: number) {
    return readImagineToggle(this.deps.imagineTogglePath ?? defaultImagineTogglePath(), nowMs);
  }

  private statusReport(
    conversationId: string,
    settings: ResolvedConversationConfig,
    nowMs: number,
  ): string {
    const troll = this.store.listTrollTargets(conversationId);
    const build = this.deps.buildVersion ?? readBuildVersion();
    const imagine = imagineModeLabel(this.deps);
    const toggle = this.imagineToggle(nowMs);
    return formatStatusReport({
      username: this.config.botUsername,
      userId: this.config.botUserId,
      startedAtMs: this.deps.health?.startedAtMs ?? this.startedAtMs,
      nowMs,
      pipeline: this.deps.health?.view(),
      keys: this.deps.publicKeys?.publicKeyHealth(nowMs),
      llm: this.deps.llmMode ?? (this.llmClient ? "on" : "off"),
      imagine,
      imagineImage: toggle.image,
      imagineVideo: toggle.video,
      ...(toggle.until ? { imagineUntil: toggle.until } : {}),
      welcome: settings.welcomeEnabled,
      troll: trollStatusLabel(troll, this.store.isTrollAllEnabled(conversationId)),
      linkroast: this.store.isLinkroastEnabled(conversationId),
      version: build.version,
      sha: build.sha,
    });
  }

  private async trollLabel(
    target: { userId: string; username?: string },
    conversationId: string,
    user?: XUser,
  ): Promise<string> {
    const seeded =
      user ??
      (target.username && !isNumericUserId(target.username)
        ? { id: target.userId, username: target.username.replace(/^@/, "") }
        : { id: target.userId });
    const label = await this.chatLabel(seeded, target.userId, conversationId);
    if (!isNumericUserId(label.replace(/^@/, ""))) return label;
    const stored = target.username?.replace(/^@/, "");
    if (stored && !isNumericUserId(stored)) return `@${stored}`;
    return "someone";
  }

  /**
   * When an untroll handle does not resolve, or X returns a different id,
   * match the stored `troll_targets.username` for this conversation.
   */
  private storedTrollTargetForHandle(
    conversationId: string,
    target: UserRef | undefined,
    resolved: XUser | undefined,
  ) {
    const needles = [target?.username, resolved?.username, target?.raw];
    for (const needle of needles) {
      const handle = trollUsernameNeedle(needle);
      if (!handle) continue;
      const stored = this.store.getTrollTargetByUsername(conversationId, handle);
      if (stored) return stored;
    }
    return undefined;
  }

  /**
   * `@handle` and numeric ids use the same lookup as moderation.
   * Anything else is matched against a display name already on the event
   * or a name this process has resolved.
   * A bare `!troll` or `!untroll` can target the sender of a reply.
   * With no reply, those commands list who is enabled instead.
   * `replyOnMiss` is false when the caller will try a stored-handle fallback.
   */
  private async resolveTrollUser(
    target: UserRef | undefined,
    event: DmEvent,
    actions: EngineActions,
    purpose: "troll" | "untroll" | "roast" | "obituary" = "troll",
    replyOnMiss = true,
  ): Promise<XUser | undefined> {
    if (target?.id || target?.username) {
      try {
        const resolved = await this.resolveTarget(target, event);
        if (resolved) return resolved;
      } catch (error) {
        log.warn(`Could not resolve troll target conversation=${event.conversationId}`, error);
      }
    }
    const raw = target?.raw?.trim();
    if (raw) {
      const named = this.matchTrollDisplayName(raw, event);
      if (named) return named;
    }
    if (!target) {
      const replyId = event.replyToSenderId ?? this.resolveReplyUserId(event);
      if (
        replyId &&
        (purpose === "troll" || purpose === "roast" || purpose === "untroll" || purpose === "obituary")
      ) {
        try {
          return (await this.client.getUserById(replyId)) ?? { id: replyId };
        } catch (error) {
          log.warn(`Could not resolve troll reply target conversation=${event.conversationId}`, error);
          return { id: replyId };
        }
      }
      if (replyOnMiss) {
        await this.reply(
          event.conversationId,
          purpose === "untroll"
            ? "Who? `!untroll @user` or `!troll off @user` removes that person. Bare `!untroll` lists who is enabled."
            : purpose === "roast"
              ? "Who? `!roast @user` dunks that person once. Reply to their message or name them."
              : purpose === "obituary"
                ? "Who? `!obituary @user` roasts that person. A bare !obituary uses a reply, or you."
                : "Who? `!troll @user` adds someone. Bare `!troll` lists who is enabled.",
          actions,
        );
      }
      return undefined;
    }
    if (replyOnMiss) {
      await this.reply(event.conversationId, "Could not resolve that user.", actions);
    }
    return undefined;
  }

  private matchTrollDisplayName(raw: string, event: DmEvent): XUser | undefined {
    const needle = raw.trim().replace(/^@/, "").toLowerCase();
    if (!needle || isNumericUserId(needle)) return undefined;
    const candidates: XUser[] = [
      ...event.participants,
      ...(event.sender ? [event.sender] : []),
      ...this.namedUsers.values(),
    ];
    return candidates.find((user) => {
      const name = user.name?.trim().toLowerCase();
      const username = user.username?.replace(/^@/, "").trim().toLowerCase();
      if (name && !isNumericUserId(name) && name === needle) return true;
      return Boolean(username && !isNumericUserId(username) && username === needle);
    });
  }

  /**
   * While a game is open, a loose line can be a move. Known bangs are already
   * handled. This runs before the unknown-command joke and before generic chat.
   * The chat model is used only for a short trivia answer that is not already
   * a letter, a bang letter, or a glued `!triviac`. A pending difficulty
   * prompt is read the same way, without the model.
   */
  private async tryLooseGamePlay(
    event: DmEvent,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<boolean> {
    const text = event.text?.trim() ?? "";
    const senderId = event.senderId;
    if (!text || !senderId) return false;
    const conversationId = event.conversationId;

    const trivia = this.casino.trivia.peek(conversationId, nowMs);
    if (trivia) {
      const choice = deterministicTriviaChoice(text);
      if (choice !== undefined) {
        await this.finishLoose(event, text, () =>
          this.handleCasino(event, "trivia", triviaChoiceArg(choice), settings, actions, nowMs),
        );
        return true;
      }
    }
    if (this.casino.triviaBook.awaitingDifficulty(conversationId)) {
      const difficulty = deterministicTriviaDifficulty(text);
      if (difficulty) {
        await this.finishLoose(event, text, () =>
          this.handleCasino(event, "trivia", difficulty, settings, actions, nowMs),
        );
        return true;
      }
    }
    if (trivia) {
      if (looksLikeTriviaAttempt(text)) {
        const interpreted = await this.interpretTriviaChoice(
          event,
          trivia.index,
          text,
          senderIsAdmin,
          settings,
          nowMs,
        );
        if (interpreted !== undefined) {
          await this.finishLoose(event, text, () =>
            this.handleCasino(
              event,
              "trivia",
              triviaChoiceArg(interpreted),
              settings,
              actions,
              nowMs,
            ),
          );
          actions.llm = true;
          return true;
        }
      }
    }

    const vote = looseWouldChoice(text);
    if (vote && wouldYouRatherOpen(conversationId, nowMs)) {
      await this.finishLoose(event, text, async () => {
        await this.reply(
          conversationId,
          wouldYouRatherReply({
            conversationId,
            choice: vote,
            player: await this.diceRoller(event),
            voterKey: senderId,
            nowMs,
          }),
          actions,
        );
      });
      return true;
    }

    const call = looseHigherLowerCall(text);
    if (call && higherLowerOpen(conversationId, nowMs)) {
      await this.finishLoose(event, text, async () => {
        await this.reply(
          conversationId,
          higherLowerReply({
            conversationId,
            call,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
      });
      return true;
    }

    const verb = looseCasinoVerb(text);
    if (verb) {
      const key = `${conversationId}\u0000${senderId}`;
      const blackjack = this.casino.blackjack.peek(key, nowMs);
      const poker = this.casino.poker.peek(key, nowMs);
      if (verb === "hit" && blackjack) {
        await this.finishLoose(event, text, () =>
          this.handleCasino(event, "hit", "", settings, actions, nowMs),
        );
        return true;
      }
      if (verb === "stand" && (blackjack || poker)) {
        await this.finishLoose(event, text, () =>
          this.handleCasino(event, "stand", "", settings, actions, nowMs),
        );
        return true;
      }
    }

    const move = this.gameRoom.looseCommand(conversationId, senderId, text, nowMs);
    if (move) {
      await this.finishLoose(event, text, () =>
        this.handleMultiplayer(event, { name: move.kind, args: move.args }, actions, nowMs),
      );
      return true;
    }
    return false;
  }

  private async finishLoose(
    event: DmEvent,
    text: string,
    work: () => Promise<void>,
  ): Promise<void> {
    if (/^[!/]/.test(text.trim())) {
      await this.runCommandCleanup(event, work);
      return;
    }
    await work();
  }

  /**
   * Ask the chat model which choice a short line means.
   * Undefined means "not an answer" (or the model cannot run), so the
   * message continues as ordinary chat or an unknown bang.
   */
  private async interpretTriviaChoice(
    event: DmEvent,
    index: number,
    text: string,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    nowMs: number,
  ): Promise<number | undefined> {
    const senderId = event.senderId;
    if (!senderId) return undefined;
    if (this.unknownCommandSkipReason(settings, senderIsAdmin)) return undefined;
    const uses = this.store.recordLlmUse(
      event.conversationId,
      senderId,
      nowMs,
      settings.llmRateLimitWindowMs,
    );
    if (uses > settings.llmRateLimitPerUser) return undefined;
    const question = TRIVIA_QUESTIONS[index] ?? TRIVIA_QUESTIONS[0];
    if (!question) return undefined;
    try {
      const messages = buildTriviaInterpretMessages({
        utterance: text,
        prompt: question.prompt,
        choices: question.choices,
      });
      const reply = await this.llmClient!.complete(messages);
      const parsed = parseTriviaInterpret(reply);
      if (parsed === "none" || parsed === undefined) return undefined;
      return parsed;
    } catch (error) {
      log.warn(
        `Trivia answer interpret failed for conversation=${event.conversationId}`,
        error,
      );
      return undefined;
    }
  }

  private rememberEventMembers(event: DmEvent): void {
    const conversationId = event.conversationId;
    if (!conversationId) return;
    this.rememberMember(conversationId, event.sender);
    for (const user of event.participants) this.rememberMember(conversationId, user);
    for (const mention of event.mentions) {
      if (!mention.id) continue;
      this.rememberMember(conversationId, { id: mention.id, username: mention.username });
    }
  }

  private rememberMember(conversationId: string, user: XUser | undefined): void {
    if (!user?.id) return;
    const username = user.username?.trim().replace(/^@+/, "");
    const name = user.name?.trim();
    const handle = username && !isNumericUserId(username) ? username : undefined;
    const display = name && !isNumericUserId(name) ? name : undefined;
    if (!handle && !display) return;
    let bucket = this.chatMembers.get(conversationId);
    if (!bucket) {
      bucket = new Map();
      this.chatMembers.set(conversationId, bucket);
    }
    const prev = bucket.get(user.id);
    bucket.set(user.id, {
      id: user.id,
      username: handle ?? prev?.username,
      name: display ?? prev?.name,
    });
  }

  private membersFor(conversationId: string): XUser[] {
    const rows = this.chatMembers.get(conversationId);
    return mergeMembers([rows ? [...rows.values()] : []]);
  }

  private noteOpsActivity(event: DmEvent, nowMs: number): void {
    const activity = this.deps.activity;
    if (!activity || !event.conversationId) return;
    activity.noteEvent(nowMs);
    if (event.eventType === "MessageCreate") activity.noteMessage(event.conversationId, nowMs);
  }

  private async replyOps(
    event: DmEvent,
    command: ParsedCommand,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    if (
      command.name !== "ops" &&
      command.name !== "backup" &&
      command.name !== "search" &&
      command.name !== "whosaid" &&
      command.name !== "quote" &&
      command.name !== "quotes" &&
      command.name !== "catchup" &&
      command.name !== "leaderboard" &&
      command.name !== "halloffame" &&
      command.name !== "digest"
    ) {
      return;
    }
    const config = this.deps.opsConfig ?? defaultOpsConfig();
    const text = await opsCommandText({
      name: command.name,
      query: "query" in command ? command.query : "phrase" in command ? command.phrase : undefined,
      hours: command.name === "catchup" ? command.hours : undefined,
      scope:
        command.name === "leaderboard" || command.name === "halloffame" ? command.scope : undefined,
      args: command.name === "digest" ? command.args : undefined,
      replyKeys: [event.replyTo?.sequenceId, event.replyTo?.eventId].filter(
        (key): key is string => Boolean(key),
      ),
      nowMs,
      conversationId: event.conversationId,
      senderId: event.senderId ?? "",
      ownerId: this.config.ownerId,
      isOwner: event.senderId === this.config.ownerId,
      isAdmin: senderIsAdmin,
      llmAllow: settings.llmAllow,
      config,
      store: this.store,
      history: this.chatHistory,
      seasons: this.seasons,
      llm: this.llmClient,
      llmEnabled: settings.llmEnabled,
      llmPerUser: settings.llmRateLimitPerUser,
      llmWindowMs: settings.llmRateLimitWindowMs,
      excludeMessageId: event.id,
      board: command.name === "ops" ? this.opsBoard(nowMs) : undefined,
      backupRunner: this.deps.backupRunner,
      onBackup: this.deps.onBackup,
    });
    if (!text) return;
    await this.reply(event.conversationId, text, actions);
  }

  private opsBoard(nowMs: number): StatusBoard {
    const config = this.deps.opsConfig ?? defaultOpsConfig();
    const activity = this.deps.activity;
    const pipeline = this.deps.health?.view();
    const stream =
      this.deps.streamLabel?.() ??
      (pipeline?.activity.phase === "ok"
        ? "connected"
        : pipeline?.activity.phase === "off"
          ? "off"
          : (pipeline?.activity.phase ?? "n/a"));
    const diskTarget = this.store.filename === ":memory:" ? process.cwd() : this.store.filename;
    return {
      nowMs,
      timezone: config.timezone,
      startedAtMs: this.deps.health?.startedAtMs ?? this.startedAtMs,
      version: this.deps.buildVersion?.version,
      sha: this.deps.buildVersion?.sha,
      stream,
      lastEventAtMs: activity?.lastEventAt(),
      tokenExpiresAtMs: this.deps.tokenExpiresAt?.(),
      groups: activity?.groups() ?? [],
      commands: activity?.topCommands() ?? [],
      recentErrors: activity?.errorCount(nowMs) ?? 0,
      disk: diskUsage(diskTarget),
      hall:
        this.seasons?.hall(undefined, 5).map((row) => `${row.season}  ${row.username ?? "member"}  ${row.xp} xp`) ??
        [],
      logTail: activity?.logTail() ?? [],
    };
  }

  private async handleCommand(
    event: DmEvent,
    command: ParsedCommand,
    senderIsAdmin: boolean,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const conversationId = event.conversationId;
    const senderId = event.senderId!;
    this.deps.activity?.noteCommand(command.name);

    switch (command.name) {
      case "help": {
        const body = command.all
          ? settings.help
          : settings.helpShort?.trim() || settings.help;
        await this.reply(
          conversationId,
          annotateImagineHelp(body.trim(), this.imagineToggle(nowMs)),
          actions,
        );
        return;
      }
      case "auth": {
        if (senderId !== this.config.ownerId) return;
        if (!isChatGroupId(conversationId)) {
          await this.reply(conversationId, CHAT_AUTH_CLASSIC, actions);
          return;
        }
        this.store.authorizeChat(conversationId);
        this.recordAudit({
          conversationId,
          actorId: senderId,
          action: "auth",
          ok: true,
          detail: "already authorized",
        });
        await this.reply(conversationId, CHAT_AUTH_ALREADY, actions);
        return;
      }
      case "status":
        // Same owner gate as !auth. Admins and everyone else are ignored.
        if (senderId !== this.config.ownerId) return;
        await this.reply(conversationId, this.statusReport(conversationId, settings, nowMs), actions);
        return;
      case "version":
      case "update":
      case "rollback":
      case "updates":
      case "announce": {
        if (senderId !== this.config.ownerId) return;
        const outcome = await executeOwnerUpdateCommand({
          command,
          repoRoot: this.deps.update?.repoRoot ?? process.cwd(),
          stateDir: this.deps.update?.stateDir,
          kick: this.deps.update?.kick,
        });
        await this.reply(conversationId, outcome.reply, actions);
        if (outcome.ownerDm) {
          try {
            await this.client.sendDirectMessage(senderId, outcome.ownerDm);
          } catch (error) {
            log.warn("Could not deliver the owner update note", error);
          }
        }
        return;
      }
      case "rules":
        await this.reply(conversationId, settings.rules.trim(), actions);
        return;
      case "request":
        await this.handleFeatureRequest(event, command.idea, actions, nowMs);
        return;
      case "xp":
        await this.handleXpLookup(event, command.target, settings, actions);
        return;
      case "top":
        await this.handleXpLeaderboard(event, settings, actions);
        return;
      case "boobs":
      case "ass":
        await this.handleAdultImage(event, command.name, command.extra, settings, actions, nowMs);
        return;
      case "cheese":
        await this.handleCheese(event, command.extra, actions);
        return;
      case "milady":
        await this.handleMilady(event, command, actions);
        return;
      case "meow":
        await this.handleMeow(event, command, actions);
        return;
      case "fathom":
        await this.handleFathom(event, command.extra, actions);
        return;
      case "imagine":
        await this.handleImagine(event, command.prompt, actions, nowMs);
        return;
      case "video":
        await this.handleVideo(event, command.prompt, actions, nowMs);
        return;
      case "voice":
        await this.handleVoice(event, command.prompt, actions);
        return;
      case "troll":
        await this.handleTrollCommand(event, command, actions);
        return;
      case "untroll":
        await this.handleUntroll(event, command, actions);
        return;
      case "roast":
        await this.handleRoast(event, command, actions);
        return;
      case "darwin":
        await this.handleDarwin(event, actions);
        return;
      case "lastwords":
        await this.handleLastWords(event, actions);
        return;
      case "obituary":
        await this.handleObituary(event, command, actions);
        return;
      case "finalboss":
        await this.handleFinalBoss(event, actions);
        return;
      case "linkroast":
        await this.handleLinkroast(event, command, actions);
        return;
      case "dice":
        await this.reply(
          conversationId,
          diceReply(command.notation, await this.diceRoller(event)),
          actions,
        );
        return;
      case "rps":
        await this.reply(
          conversationId,
          rpsReply(command.choice, await this.diceRoller(event)),
          actions,
        );
        return;
      case "coinflip":
        await this.reply(
          conversationId,
          coinflipReply(command.call, await this.diceRoller(event)),
          actions,
        );
        return;
      case "eightball":
        await this.reply(
          conversationId,
          eightBallReply(command.question, await this.diceRoller(event)),
          actions,
        );
        return;
      case "games":
        await this.reply(conversationId, gamesMenu(), actions);
        return;
      case "grow":
        await this.handleGrowCommand(event, actions, nowMs);
        return;
      case "dtop":
        await this.reply(
          conversationId,
          playDtop(this.store, { conversationId, nowMs, settings: loadGrowSettings() }).text,
          actions,
        );
        return;
      case "size":
        await this.reply(
          conversationId,
          playSize(this.store, {
            conversationId,
            userId: senderId,
            label: await this.diceRoller(event),
            settings: loadGrowSettings(),
          }).text,
          actions,
        );
        return;
      case "dod":
        await this.reply(
          conversationId,
          playDod(this.store, {
            conversationId,
            nowMs,
            rng: () => this.nextRandom(),
            settings: loadGrowSettings(),
          }).text,
          actions,
        );
        return;
      case "pvp":
        await this.handlePvpCommand(event, command.args, actions, nowMs);
        return;
      case "loan":
        await this.reply(
          conversationId,
          playLoan(this.store, {
            conversationId,
            userId: senderId,
            label: await this.diceRoller(event),
            confirm: command.confirm,
            settings: loadGrowSettings(),
          }).text,
          actions,
        );
        return;
      case "ship":
        this.rememberEventMembers(event);
        await this.reply(
          conversationId,
          shipReply(command.args, this.membersFor(event.conversationId), senderId),
          actions,
        );
        return;
      case "minesweeper":
        await this.reply(
          conversationId,
          minesweeperReply(conversationId, command.args, await this.diceRoller(event), {
            now: nowMs,
          }),
          actions,
        );
        return;
      case "wordle":
        await this.reply(
          conversationId,
          wordleReply({
            conversationId,
            guess: command.guess,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
        return;
      case "anagram":
        await this.reply(
          conversationId,
          anagramReply({
            conversationId,
            guess: command.guess,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
        return;
      case "scramble":
        await this.reply(
          conversationId,
          scrambleReply({
            conversationId,
            guess: command.guess,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
        return;
      case "guess":
        await this.reply(
          conversationId,
          guessReply({
            conversationId,
            guess: command.guess,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
        return;
      case "higherlower":
        await this.reply(
          conversationId,
          higherLowerReply({
            conversationId,
            call: command.call,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
        return;
      case "wouldyourather":
        await this.reply(
          conversationId,
          wouldYouRatherReply({
            conversationId,
            choice: command.choice,
            player: await this.diceRoller(event),
            voterKey: senderId,
            nowMs,
          }),
          actions,
        );
        return;
      case "truthordare":
        await this.reply(
          conversationId,
          truthOrDareReply({
            conversationId,
            mode: command.mode,
            player: await this.diceRoller(event),
            nowMs,
          }),
          actions,
        );
        return;
      case "tictactoe":
      case "connect4":
      case "duel":
      case "hangman":
      case "story":
        await this.handleMultiplayer(event, command, actions, nowMs);
        return;
      case "slots":
      case "blackjack":
      case "poker":
      case "roulette":
      case "crash":
      case "trivia":
      case "hit":
      case "stand":
        await this.handleCasino(event, command.name, command.args, settings, actions, nowMs);
        return;
      case "search":
      case "whosaid":
      case "quote":
      case "quotes":
      case "catchup":
      case "leaderboard":
      case "halloffame":
      case "ops":
      case "backup":
        await this.replyOps(event, command, senderIsAdmin, settings, actions, nowMs);
        return;
      default:
        break;
    }

    if (!senderIsAdmin) {
      await this.reply(conversationId, "That command is limited to configured admins.", actions);
      return;
    }

    switch (command.name) {
      case "digest":
        await this.replyOps(event, command, senderIsAdmin, settings, actions, nowMs);
        return;
      case "warn": {
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        await this.applyWarn(
          event,
          target.id,
          senderId,
          command.reason,
          settings,
          actions,
          target,
        );
        return;
      }
      case "warns": {
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        const count = this.store.getWarnCount(conversationId, target.id);
        await this.reply(
          conversationId,
          `${await this.chatLabel(target, target.id, conversationId)} has ${count}/${settings.warnLimit} warnings.`,
          actions,
        );
        return;
      }
      case "unwarn": {
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        const count = this.store.removeWarn(conversationId, target.id);
        await this.reply(
          conversationId,
          `Removed one warning from ${await this.chatLabel(target, target.id, conversationId)}. Now ${count}/${settings.warnLimit}.`,
          actions,
        );
        return;
      }
      case "kick": {
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        const count = await this.applyWarn(
          event,
          target.id,
          senderId,
          command.reason ?? "kick requested",
          settings,
          actions,
          target,
        );
        const kickUntil = Date.now() + settings.autoMuteMs;
        if (!this.mutationApplied(event, "kick")) {
          this.store.mute(conversationId, target.id, kickUntil, "kick-unavailable");
          this.noteMute(conversationId, senderId, target.id, kickUntil, "kick");
          this.markMutation(event, "kick");
        }
        this.recordAudit({
          conversationId,
          actorId: senderId,
          targetId: target.id,
          action: "kick",
          ok: true,
          detail: command.reason ?? "kick requested",
        });
        actions.muted = true;
        await this.reply(
          conversationId,
          `X has no documented remove-participant API, so ${await this.chatLabel(target, target.id, conversationId)} was warned (${count}/${settings.warnLimit}) and soft-muted instead. Admins: remove them in the X app if needed.`,
          actions,
        );
        await this.notifyAdmins(
          conversationId,
          `Kick requested for ${await this.chatLabel(target, target.id, conversationId)} in ${conversationId} by ${await this.chatLabel(event.sender, senderId, conversationId)}. Soft-muted; no API kick.`,
          actions,
        );
        return;
      }
      case "mute": {
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        const minutes = command.minutes && command.minutes > 0 ? command.minutes : DEFAULT_MUTE_MINUTES;
        const until = Date.now() + minutes * 60_000;
        if (!this.mutationApplied(event, "mute")) {
          this.store.mute(conversationId, target.id, until, "manual");
          this.noteMute(conversationId, senderId, target.id, until, "manual");
          this.markMutation(event, "mute");
        }
        actions.muted = true;
        await this.reply(
          conversationId,
          `${await this.chatLabel(target, target.id, conversationId)} is soft-muted for ${formatMuteDuration(minutes)}. New messages and commands are deleted as they arrive. Messages already in the chat stay.`,
          actions,
        );
        return;
      }
      case "unmute": {
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        this.store.unmute(conversationId, target.id);
        this.recordAudit({
          conversationId,
          actorId: senderId,
          targetId: target.id,
          action: "unmute",
          ok: true,
        });
        await this.reply(
          conversationId,
          `${await this.chatLabel(target, target.id, conversationId)} is no longer soft-muted.`,
          actions,
        );
        return;
      }
      case "del": {
        const targetId =
          command.eventId ?? this.store.getLastUserMessage(conversationId)?.eventId;
        if (!targetId) {
          await this.reply(
            conversationId,
            "Nothing to delete. Pass a dm_event id (`!del 123…`) or use it after a user message.",
            actions,
          );
          return;
        }
        const result = await this.tryDelete(targetId, actions, { conversationId });
        if (result.deleted) {
          await this.reply(conversationId, `Deleted event ${targetId}.`, actions);
        } else if (isChatGroupId(conversationId)) {
          await this.reply(
            conversationId,
            `Could not delete event ${targetId}. X Chat delete-for-all (POST /2/chat/conversations/:id/messages/delete) works for messages this account sent, and for other people's messages only when this account is a group admin. The bot also needs the message sequence id from a poll it decrypted.`,
            actions,
          );
        } else {
          await this.reply(
            conversationId,
            `Could not delete event ${targetId}. Official DELETE /2/dm_events/:event_id only works for messages sent by the bot account. Delete others' messages in the X app.`,
            actions,
          );
        }
        return;
      }
      case "purge": {
        if (!command.count) {
          await this.reply(conversationId, purgeUsage(), actions);
          return;
        }
        const purgeCount = command.count;
        await this.runPurge(
          conversationId,
          event,
          { count: purgeCount, capped: command.capped === true },
          senderId,
          actions,
        );
        return;
      }
      case "note": {
        if (!command.key) {
          const notes = this.store.listNotes(conversationId);
          const body =
            notes.length === 0
              ? "No notes stored for this group."
              : notes.map((note) => `• ${note.key}`).join("\n");
          await this.reply(conversationId, body, actions);
          return;
        }
        if (!command.value) {
          const value = this.store.getNote(conversationId, command.key);
          await this.reply(
            conversationId,
            value ? `${command.key}: ${value}` : `No note named "${command.key}".`,
            actions,
          );
          return;
        }
        this.store.setNote(conversationId, command.key, command.value, senderId);
        await this.reply(conversationId, `Saved note "${command.key}".`, actions);
        return;
      }
      case "get": {
        const value = this.store.getNote(conversationId, command.key);
        await this.reply(
          conversationId,
          value ? `${command.key}: ${value}` : `No note named "${command.key}".`,
          actions,
        );
        return;
      }
      case "set": {
        const patch = parseSetting(command.key, command.value);
        if (!patch) {
          const known = SETTING_KEYS.has(command.key.toLowerCase());
          await this.reply(
            conversationId,
            known
              ? `Invalid value for "${command.key}".`
              : `Unknown setting "${command.key}". Try: ${[...SETTING_KEYS].join(", ")}`,
            actions,
          );
          return;
        }
        if (!this.mutationApplied(event, "set")) {
          this.store.patchSettings(conversationId, patch);
          this.markMutation(event, "set");
        }
        await this.reply(conversationId, `Updated ${command.key}.`, actions);
        return;
      }
      case "settings": {
        const flags = this.store.getSettings(conversationId);
        const digest = `digest_daily: ${flags?.digest_daily === true}\ndigest_weekly: ${flags?.digest_weekly === true}`;
        await this.reply(conversationId, `${formatSettings(settings)}\n${digest}`, actions);
        return;
      }
      case "admin": {
        if (!command.action) {
          await this.reply(conversationId, settings.adminHelp.trim(), actions);
          return;
        }
        const target = await this.resolveModerationUser(command.target, event, actions);
        if (!target) return;
        if (command.action === "add") {
          this.store.addConversationAdmin(conversationId, target.id);
          this.recordAudit({
            conversationId,
            actorId: senderId,
            targetId: target.id,
            action: "admin-add",
            ok: true,
          });
          await this.reply(
            conversationId,
            `${await this.chatLabel(target, target.id, conversationId)} can now run mod commands in this group.`,
            actions,
          );
        } else {
          this.store.removeConversationAdmin(conversationId, target.id);
          this.recordAudit({
            conversationId,
            actorId: senderId,
            targetId: target.id,
            action: "admin-remove",
            ok: true,
          });
          await this.reply(
            conversationId,
            `${await this.chatLabel(target, target.id, conversationId)} was removed from this group's admin allowlist.`,
            actions,
          );
        }
        return;
      }
      case "audit": {
        const requested = command.count && command.count > 0 ? command.count : 10;
        const limit = Math.min(requested, 30);
        const rows = this.store.listAudit(conversationId, limit);
        if (rows.length === 0) {
          await this.reply(conversationId, "No moderation actions recorded in this group.", actions);
          return;
        }
        const lines = rows.map((row) => {
          const target = row.targetId ? ` target ${row.targetId}` : "";
          const detail = row.detail ? ` — ${row.detail}` : "";
          return `${row.createdAt} ${row.action} ${row.ok ? "ok" : "failed"} by ${row.actorId}${target}${detail}`;
        });
        await this.reply(
          conversationId,
          `Last ${rows.length} moderation action${rows.length === 1 ? "" : "s"}:\n${lines.join("\n")}`,
          actions,
        );
        return;
      }
      case "admins": {
        const extra = this.store.listConversationAdmins(conversationId);
        const lines = [
          `Owner: ${this.config.ownerId}`,
          `Global: ${this.config.globalAdminIds.join(", ") || "(none)"}`,
          `This group: ${extra.join(", ") || "(none)"}`,
        ];
        await this.reply(conversationId, lines.join("\n"), actions);
        return;
      }
      default:
        return;
    }
  }

  private async handleXpLookup(
    event: DmEvent,
    target: UserRef | undefined,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (!settings.xpEnabled) {
      await this.reply(conversationId, xpDisabledMessage(), actions);
      return;
    }
    let user: XUser | undefined;
    let userId: string;
    if (target) {
      user = await this.resolveTarget(target, event);
      if (!user) {
        await this.reply(conversationId, "Could not resolve that user.", actions);
        return;
      }
      userId = user.id;
    } else {
      userId = event.senderId!;
      user = event.sender ?? { id: userId };
    }
    const row = this.store.getUserXp(conversationId, userId);
    const rank = this.store.xpRank(conversationId, userId);
    await this.reply(
      conversationId,
      formatXpStatus({
        label: await this.chatLabel(user, userId, conversationId),
        xp: row.xp,
        rank,
      }),
      actions,
    );
  }

  private async handleXpLeaderboard(
    event: DmEvent,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
  ): Promise<void> {
    if (!settings.xpEnabled) {
      await this.reply(event.conversationId, xpDisabledMessage(), actions);
      return;
    }
    const rows = this.store.listXpLeaders(event.conversationId, settings.xpLeaderboardSize);
    const labeled: { label: string; xp: number }[] = [];
    for (const row of rows) {
      labeled.push({
        label: await this.chatLabel(
          row.username ? { id: row.userId, username: row.username } : undefined,
          row.userId,
          event.conversationId,
        ),
        xp: row.xp,
      });
    }
    await this.reply(event.conversationId, formatLeaderboard(labeled), actions);
  }

  /**
   * `!cheese` posts several separate photos: kittens and cheese, not one
   * combined picture. Extra words are ignored except a banned age term, which
   * is refused. Search queries are fixed. This does not call Imagine or api.x.ai.
   */
  private async handleCheese(
    event: DmEvent,
    extra: string | undefined,
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (extra && containsBannedAgeTerm(extra)) {
      log.warn(`Refused !cheese with unsafe extra text conversation=${conversationId}`);
      await this.reply(conversationId, "Refused. !cheese does not search custom text.", actions);
      return;
    }

    const search = this.cheeseSearchClient();
    const [kittens, cheeses] = await Promise.all([
      this.loadCheeseSubject(conversationId, "kitten", () => search.searchKittens()),
      this.loadCheeseSubject(conversationId, "cheese", () => search.searchCheese()),
    ]);
    const photos = selectCheesePhotos(kittens, cheeses, () => this.nextRandom());
    if (photos.length === 0) {
      await this.reply(conversationId, "Image search is unavailable right now.", actions);
      return;
    }

    const caption = await this.commandCaption(event);
    for (const photo of photos) {
      await this.postCheesePhoto(conversationId, photo.url, actions, caption);
    }
  }

  private cheeseSearchClient(): CheeseImageSearch {
    if (this.deps.cheeseSearch) return this.deps.cheeseSearch;
    this.ownedCheeseSearch ??= createCheeseImageSearch({ random: () => this.nextRandom() });
    return this.ownedCheeseSearch;
  }

  private async loadCheeseSubject(
    conversationId: string,
    subject: "kitten" | "cheese",
    load: () => Promise<string[]>,
  ): Promise<string[]> {
    try {
      return await load();
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : "search failed");
      log.warn(`!cheese ${subject} search failed conversation=${conversationId}: ${detail}`);
      return [];
    }
  }

  private async postCheesePhoto(
    conversationId: string,
    url: string,
    actions: EngineActions,
    caption?: MediaCaption,
  ): Promise<void> {
    const host = imageHost(url);
    let fetched: AdultVisionImage | undefined;
    if (this.deps.fetchImage) {
      try {
        fetched = await this.deps.fetchImage(url);
      } catch {
        log.warn(`!cheese image download failed conversation=${conversationId} host=${host}`);
      }
    }
    if (fetched && fetched.bytes.byteLength > 0) {
      try {
        await this.client.sendImage(conversationId, {
          url,
          bytes: fetched.bytes,
          mimeType: fetched.mimeType,
          ...(caption ? { caption } : {}),
        });
        log.info(`!cheese posted native image conversation=${conversationId} host=${host}`);
        return;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log.warn(
          `!cheese native attach failed; posting the image link as text. conversation=${conversationId} host=${host} (${detail})`,
        );
      }
    }
    await this.reply(conversationId, url, actions);
    log.info(`!cheese posted image link conversation=${conversationId} host=${host}`);
  }

  /**
   * One still, same as bare `!milady`, when the message contains "milady"
   * and is not itself that command. Soft-muted members are skipped here so
   * the mute path can delete the message without also posting a meme.
   * The match does not call a model.
   */
  private async maybeAutoMilady(
    event: DmEvent,
    senderIsAdmin: boolean,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const senderId = event.senderId;
    if (
      senderId &&
      !senderIsAdmin &&
      this.store.isMuted(event.conversationId, senderId, nowMs)
    ) {
      return;
    }
    const decision = decideMiladyAuto({
      text: event.text,
      senderId,
      botUserId: this.config.botUserId,
      enabled: this.miladyAutoEnabled(),
      cooldownSec: this.miladyAutoCooldownSec(),
      lastTriggerMs: this.miladyAutoAt.get(event.conversationId),
      nowMs,
    });
    if (!decision.trigger) return;
    this.miladyAutoAt.set(event.conversationId, nowMs);
    await this.handleMilady(event, { name: "milady" }, actions);
  }

  private miladyAutoEnabled(): boolean {
    return this.deps.miladyAuto?.enabled !== false;
  }

  private miladyAutoCooldownSec(): number {
    const configured = this.deps.miladyAuto?.cooldownSec;
    if (configured === undefined || !Number.isFinite(configured) || configured < 0) {
      return DEFAULT_MILADY_AUTO_COOLDOWN_SEC;
    }
    return configured;
  }

  /**
   * Yeag mirror. One plain "yeag" when the message contains that word.
   * The bot's own messages are skipped so the reply cannot mirror again.
   * Soft-muted members are skipped so the mute path can delete the message
   * without also posting. The match does not call a model.
   * One message posts at most once.
   */
  private async maybeYeagMirror(
    event: DmEvent,
    senderIsAdmin: boolean,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    try {
      const senderId = event.senderId;
      if (
        senderId &&
        !senderIsAdmin &&
        this.store.isMuted(event.conversationId, senderId, nowMs)
      ) {
        return;
      }
      const decision = decideYeagMirror({
        text: event.text,
        senderId,
        botUserId: this.config.botUserId,
        enabled: this.yeagMirrorEnabled(),
        cooldownSec: this.yeagMirrorCooldownSec(),
        lastTriggerMs: this.yeagMirrorAt.get(event.conversationId),
        nowMs,
      });
      if (!decision.trigger) return;
      this.yeagMirrorAt.set(event.conversationId, nowMs);
      await this.client.sendMessage(event.conversationId, YEAG_MIRROR_TEXT);
      actions.replies.push(YEAG_MIRROR_TEXT);
      log.info(`yeag mirror posted conversation=${event.conversationId}`);
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error));
      log.warn(`yeag mirror failed conversation=${event.conversationId}: ${detail}`);
    }
  }

  private yeagMirrorEnabled(): boolean {
    return this.deps.yeagMirror?.enabled !== false;
  }

  private yeagMirrorCooldownSec(): number {
    const configured = this.deps.yeagMirror?.cooldownSec;
    if (configured === undefined || !Number.isFinite(configured) || configured < 0) {
      return DEFAULT_YEAG_MIRROR_COOLDOWN_SEC;
    }
    return configured;
  }

  /**
   * `!milady` posts one still from the memedepot meme bank. `!milady N` gathers
   * that many and posts them on one message when the conversation allows it.
   * N above 100 is clamped and the chat gets a one-line note.
   * A non-integer, zero, or negative count gets a usage hint. A banned age
   * term is refused. This does not call OpenSea, Imagine, or api.x.ai, and a
   * failure does not post a link.
   * A chat mention of milady calls this with `{ name: "milady" }` so the post
   * stays this function. Do not copy the body for that path.
   */
  private async handleMilady(
    event: DmEvent,
    command: Extract<ParsedCommand, { name: "milady" }>,
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (command.extra && containsBannedAgeTerm(command.extra)) {
      log.warn(`Refused !milady with unsafe extra text conversation=${conversationId}`);
      await this.reply(conversationId, "Refused. !milady does not search custom text.", actions);
      return;
    }
    if (command.extra) {
      await this.reply(conversationId, MILADY_USAGE, actions);
      return;
    }

    const count = command.count ?? 1;
    const lookup = this.miladyClient();
    let images: MiladyImage[];
    try {
      images = await this.loadMiladyImages(lookup, count);
    } catch (error) {
      const userMessage = error instanceof MiladyLookupError ? error.userMessage : MILADY_UNAVAILABLE;
      const detail = redactSecrets(error instanceof Error ? error.message : "lookup failed");
      log.warn(`!milady lookup failed conversation=${conversationId}: ${detail}`);
      await this.reply(conversationId, userMessage, actions);
      return;
    }

    if (command.capped) {
      await this.reply(conversationId, MILADY_CAPPED, actions);
    }

    const caption = await this.commandCaption(event);
    if (count === 1) {
      const image = images[0];
      if (!image || !(await this.postMiladyStill(conversationId, image, caption))) {
        await this.reply(conversationId, MILADY_UNAVAILABLE, actions);
      }
      return;
    }

    const prepared: OutboundImage[] = [];
    for (const image of images) {
      if (!isSafeMiladyImageUrl(image.url)) {
        log.warn(`!milady skipped an unsafe image url conversation=${conversationId}`);
        continue;
      }
      const fetched = await this.downloadedStill("!milady", conversationId, image.url);
      if (!fetched) continue;
      prepared.push({
        url: image.url,
        bytes: fetched.bytes,
        mimeType: fetched.mimeType,
        ...(caption ? { caption } : {}),
      });
    }
    await this.postImageAlbum(conversationId, prepared, MILADY_UNAVAILABLE, actions, "!milady");
  }

  private async loadMiladyImages(lookup: MiladyLookup, count: number): Promise<MiladyImage[]> {
    if (lookup.randomImages) return lookup.randomImages(count);
    const images: MiladyImage[] = [];
    for (let i = 0; i < count; i += 1) images.push(await lookup.randomImage());
    return images;
  }

  /** One still. Returns false when the URL, download, or upload fails. Does not post a link. */
  private async postMiladyStill(
    conversationId: string,
    image: MiladyImage,
    caption?: MediaCaption,
  ): Promise<boolean> {
    if (!isSafeMiladyImageUrl(image.url)) {
      log.warn(`!milady skipped an unsafe image url conversation=${conversationId}`);
      return false;
    }

    const host = imageHost(image.url);
    let fetched: AdultVisionImage | undefined;
    if (this.deps.fetchImage) {
      try {
        fetched = await this.deps.fetchImage(image.url);
      } catch {
        fetched = undefined;
      }
    }
    if (!fetched || fetched.bytes.byteLength === 0) {
      log.warn(`!milady image download failed conversation=${conversationId} host=${host}`);
      return false;
    }
    try {
      await this.client.sendImage(conversationId, {
        url: image.url,
        bytes: fetched.bytes,
        mimeType: fetched.mimeType,
        ...(caption ? { caption } : {}),
      });
      log.info(`!milady posted native image conversation=${conversationId} host=${host}`);
      return true;
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error));
      log.warn(`!milady native attach failed conversation=${conversationId} host=${host} (${detail})`);
      return false;
    }
  }

  private miladyClient(): MiladyLookup {
    if (this.deps.milady) return this.deps.milady;
    this.ownedMilady ??= createMiladyLookup({
      ...(this.deps.miladyUrls !== undefined ? { urls: this.deps.miladyUrls } : {}),
      random: () => this.nextRandom(),
    });
    return this.ownedMilady;
  }

  /**
   * `!meow` posts one cute kitten photo. `!meow N` gathers that many and posts
   * them on one message when the conversation allows it. N above 100 is
   * clamped and the chat gets a one-line note. A non-integer, zero, or
   * negative count gets a usage hint. Cataas is tried first. A miss, a gif,
   * or a meme tag falls through to the Wikimedia bank, and a failed download
   * or upload tries that photo's fallback once. A banned age term is refused.
   * This does not call Imagine or api.x.ai, and a failure does not post a link.
   */
  private async handleMeow(
    event: DmEvent,
    command: Extract<ParsedCommand, { name: "meow" }>,
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (command.extra && containsBannedAgeTerm(command.extra)) {
      log.warn(`Refused !meow with unsafe extra text conversation=${conversationId}`);
      await this.reply(conversationId, "Refused. !meow does not search custom text.", actions);
      return;
    }
    if (command.extra) {
      await this.reply(conversationId, MEOW_USAGE, actions);
      return;
    }

    const count = command.count ?? 1;
    const lookup = this.meowClient();
    let images: MeowImage[];
    try {
      images = await this.loadMeowImages(lookup, count);
    } catch (error) {
      const userMessage = error instanceof MeowLookupError ? error.userMessage : MEOW_UNAVAILABLE;
      const detail = redactSecrets(error instanceof Error ? error.message : "lookup failed");
      log.warn(`!meow lookup failed conversation=${conversationId}: ${detail}`);
      await this.reply(conversationId, userMessage, actions);
      return;
    }

    if (command.capped) {
      await this.reply(conversationId, MEOW_CAPPED, actions);
    }

    const caption = await this.commandCaption(event);
    if (count === 1) {
      const image = images[0];
      if (!image || !(await this.postMeowPhoto(conversationId, image, caption))) {
        await this.reply(conversationId, MEOW_UNAVAILABLE, actions);
      }
      return;
    }

    const fallbackByUrl = new Map<string, string>();
    const prepared: OutboundImage[] = [];
    for (const image of images) {
      const slot = await this.prepareMeowSlot(conversationId, image, caption);
      if (!slot) continue;
      prepared.push(slot.image);
      if (slot.fallbackUrl) fallbackByUrl.set(slot.image.url, slot.fallbackUrl);
    }
    await this.postImageAlbum(conversationId, prepared, MEOW_UNAVAILABLE, actions, "!meow", {
      substitute: async (failed) => {
        const next = fallbackByUrl.get(failed.url);
        if (!next || !isSafeMeowImageUrl(next)) return undefined;
        const fetched = await this.downloadedStill("!meow", conversationId, next);
        if (!fetched) return undefined;
        return {
          url: next,
          bytes: fetched.bytes,
          mimeType: fetched.mimeType,
          ...(caption ? { caption } : {}),
        };
      },
    });
  }

  /**
   * Download the primary still. The fallback URL is kept for an upload miss
   * and is downloaded now only when the primary will not download.
   */
  private async prepareMeowSlot(
    conversationId: string,
    image: MeowImage,
    caption?: MediaCaption,
  ): Promise<{ image: OutboundImage; fallbackUrl?: string } | undefined> {
    const primary = isSafeMeowImageUrl(image.url)
      ? await this.downloadedStill("!meow", conversationId, image.url)
      : undefined;
    if (!isSafeMeowImageUrl(image.url)) {
      log.warn(`!meow skipped an unsafe image url conversation=${conversationId}`);
    }
    const fallbackUrl =
      image.fallbackUrl && image.fallbackUrl !== image.url && isSafeMeowImageUrl(image.fallbackUrl)
        ? image.fallbackUrl
        : undefined;
    if (primary) {
      return {
        image: {
          url: image.url,
          bytes: primary.bytes,
          mimeType: primary.mimeType,
          ...(caption ? { caption } : {}),
        },
        ...(fallbackUrl ? { fallbackUrl } : {}),
      };
    }
    if (!fallbackUrl) return undefined;
    const fallback = await this.downloadedStill("!meow", conversationId, fallbackUrl);
    if (!fallback) return undefined;
    return {
      image: {
        url: fallbackUrl,
        bytes: fallback.bytes,
        mimeType: fallback.mimeType,
        ...(caption ? { caption } : {}),
      },
    };
  }

  /**
   * One multi-image send. Nothing attached becomes the short unavailable line.
   * A 429 after some messages already went out does not add that line.
   */
  private async postImageAlbum(
    conversationId: string,
    images: OutboundImage[],
    unavailable: string,
    actions: EngineActions,
    label: "!milady" | "!meow",
    options?: SendImagesOptions,
  ): Promise<void> {
    if (images.length === 0) {
      await this.reply(conversationId, unavailable, actions);
      return;
    }
    try {
      const sent = await this.client.sendImages(conversationId, images, options);
      if (sent.rateLimited) {
        log.warn(
          `${label} stopped after a rate limit conversation=${conversationId} attached=${sent.attached} messages=${sent.messages.length} retryAfterMs=${sent.rateLimited.retryAfterMs}`,
        );
      }
      if (sent.messages.length === 0) {
        await this.reply(conversationId, unavailable, actions);
        return;
      }
      const messageCount = sent.messages.length;
      log.info(
        `${label} posted ${sent.attached} ${sent.attached === 1 ? "image" : "images"} in ${messageCount} ${messageCount === 1 ? "message" : "messages"} conversation=${conversationId}`,
      );
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error));
      log.warn(`${label} image send failed conversation=${conversationId} (${detail})`);
      await this.reply(conversationId, unavailable, actions);
    }
  }

  private async downloadedStill(
    label: string,
    conversationId: string,
    url: string,
  ): Promise<{ bytes: Uint8Array; mimeType?: string } | undefined> {
    let fetched: AdultVisionImage | undefined;
    if (this.deps.fetchImage) {
      try {
        fetched = await this.deps.fetchImage(url);
      } catch {
        fetched = undefined;
      }
    }
    if (!fetched || fetched.bytes.byteLength === 0) {
      log.warn(`${label} image download failed conversation=${conversationId} host=${imageHost(url)}`);
      return undefined;
    }
    return { bytes: fetched.bytes, mimeType: fetched.mimeType };
  }

  private async loadMeowImages(lookup: MeowLookup, count: number): Promise<MeowImage[]> {
    if (lookup.randomImages) return lookup.randomImages(count);
    const images: MeowImage[] = [];
    for (let i = 0; i < count; i += 1) images.push(await lookup.randomImage());
    return images;
  }

  /** One photo, then its fallback. Returns false when every candidate fails. Does not post a link. */
  private async postMeowPhoto(
    conversationId: string,
    image: MeowImage,
    caption?: MediaCaption,
  ): Promise<boolean> {
    const candidates: string[] = [];
    for (const url of [image.url, image.fallbackUrl]) {
      if (!url || candidates.includes(url)) continue;
      candidates.push(url);
    }
    for (const url of candidates) {
      if (!isSafeMeowImageUrl(url)) {
        log.warn(`!meow skipped an unsafe image url conversation=${conversationId}`);
        continue;
      }
      if (await this.postMeowImage(conversationId, url, caption)) return true;
    }
    return false;
  }

  private async postMeowImage(
    conversationId: string,
    url: string,
    caption?: MediaCaption,
  ): Promise<boolean> {
    const host = imageHost(url);
    let fetched: AdultVisionImage | undefined;
    if (this.deps.fetchImage) {
      try {
        fetched = await this.deps.fetchImage(url);
      } catch {
        fetched = undefined;
      }
    }
    if (!fetched || fetched.bytes.byteLength === 0) {
      log.warn(`!meow image download failed conversation=${conversationId} host=${host}`);
      return false;
    }
    try {
      await this.client.sendImage(conversationId, {
        url,
        bytes: fetched.bytes,
        mimeType: fetched.mimeType,
        ...(caption ? { caption } : {}),
      });
      log.info(`!meow posted native image conversation=${conversationId} host=${host}`);
      return true;
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error));
      log.warn(`!meow native attach failed conversation=${conversationId} host=${host} (${detail})`);
      return false;
    }
  }

  private meowClient(): MeowLookup {
    if (this.deps.meow) return this.deps.meow;
    this.ownedMeow ??= createMeowLookup({
      ...(this.deps.meowUrls !== undefined ? { urls: this.deps.meowUrls } : {}),
      ...(this.deps.meowFetch ? { fetchImpl: this.deps.meowFetch } : {}),
      random: () => this.nextRandom(),
    });
    return this.ownedMeow;
  }

  /**
   * `!fathom` posts one Fathom Lines image. Extra words are ignored except a
   * banned age term, which is refused. The lookup is OpenSea only. SVG art is
   * rasterized to PNG before upload. This does not call Imagine or api.x.ai,
   * and a failure does not post a link.
   */
  private async handleFathom(
    event: DmEvent,
    extra: string | undefined,
    actions: EngineActions,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (extra && containsBannedAgeTerm(extra)) {
      log.warn(`Refused !fathom with unsafe extra text conversation=${conversationId}`);
      await this.reply(conversationId, "Refused. !fathom does not search custom text.", actions);
      return;
    }

    const lookup = this.fathomClient();
    let image: FathomImage;
    try {
      image = await lookup.randomImage();
    } catch (error) {
      const userMessage = error instanceof FathomLookupError ? error.userMessage : FATHOM_UNAVAILABLE;
      const detail = redactSecrets(error instanceof Error ? error.message : "lookup failed");
      log.warn(`!fathom lookup failed conversation=${conversationId}: ${detail}`);
      await this.reply(conversationId, userMessage, actions);
      return;
    }

    if (!isSafeFathomImageUrl(image.url)) {
      log.warn(`!fathom skipped an unsafe image url conversation=${conversationId}`);
      await this.reply(conversationId, FATHOM_UNAVAILABLE, actions);
      return;
    }

    const host = imageHost(image.url);
    const caption = await this.commandCaption(event);
    const fetched = await this.fathomBytes(image.url);
    if (!fetched || fetched.bytes.byteLength === 0) {
      log.warn(`!fathom image download failed conversation=${conversationId} host=${host}`);
      await this.reply(conversationId, FATHOM_UNAVAILABLE, actions);
      return;
    }
    try {
      await this.client.sendImage(conversationId, {
        url: image.url,
        bytes: fetched.bytes,
        mimeType: fetched.mimeType,
        ...(caption ? { caption } : {}),
      });
      log.info(`!fathom posted native image conversation=${conversationId} host=${host}`);
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error));
      log.warn(`!fathom native attach failed conversation=${conversationId} host=${host} (${detail})`);
      await this.reply(conversationId, FATHOM_UNAVAILABLE, actions);
    }
  }

  /**
   * Raster URLs use the shared image download. SVG (the Fathom Lines file
   * OpenSea returns, including a render URL with no `.svg` suffix) is
   * rasterized here, because that shared download only keeps JPEG, PNG, GIF,
   * and WebP.
   */
  private async fathomBytes(url: string): Promise<AdultVisionImage | undefined> {
    if (!isFathomSvgUrl(url) && this.deps.fetchImage) {
      try {
        const fetched = await this.deps.fetchImage(url);
        if (fetched && fetched.bytes.byteLength > 0) return fetched;
      } catch {
        // Shared download keeps JPEG, PNG, GIF, and WebP only.
      }
    }
    if (!isFathomSvgUrl(url) && !this.deps.fetchImage) return undefined;
    try {
      return await downloadFathomImage(url);
    } catch {
      return undefined;
    }
  }

  private fathomClient(): FathomLookup {
    if (this.deps.fathom) return this.deps.fathom;
    this.ownedFathom ??= createFathomLookup({
      apiKey: this.deps.openseaApiKey,
      random: () => this.nextRandom(),
    });
    return this.ownedFathom;
  }

  private async handleAdultImage(
    event: DmEvent,
    command: "boobs" | "ass",
    extra: string | undefined,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const conversationId = event.conversationId;
    const senderId = event.senderId!;
    const label = `!${command}`;

    if (!settings.boobsEnabled) {
      await this.reply(conversationId, `${label} is disabled on this bot.`, actions);
      return;
    }
    if (extra) {
      if (containsBannedAgeTerm(extra)) {
        log.warn(`Refused ${label} with unsafe extra text conversation=${conversationId}`);
        await this.reply(conversationId, `Refused. ${label} does not search custom text.`, actions);
        return;
      }
      await this.reply(conversationId, `${label} does not take extra text.`, actions);
      return;
    }

    if (boobsRateLimitActive(settings)) {
      const { userUses, conversationUses } = this.store.recordBoobsUse(
        conversationId,
        senderId,
        nowMs,
        settings.boobsRateLimitWindowMs,
      );
      const overUser =
        settings.boobsRateLimitPerUser > 0 && userUses > settings.boobsRateLimitPerUser;
      const overConversation =
        settings.boobsRateLimitPerConversation > 0 &&
        conversationUses > settings.boobsRateLimitPerConversation;
      if (overUser || overConversation) {
        await this.reply(conversationId, boobsRateLimitMessage(settings, label), actions);
        return;
      }
    }

    // Saved bank only. These commands do not open grok.com/imagine and do not
    // call the Imagine generate client (browser or api.x.ai). An empty or
    // exhausted bank falls through to search. The post mentions the requester
    // and, in encrypted Chat, replies to their command.
    const caption = await this.commandCaption(event);
    if (await this.tryImaginePublic(conversationId, command, actions, label, caption)) return;

    const search = this.deps.imageSearch;
    if (!search) {
      await this.reply(conversationId, "Image search is not configured.", actions);
      return;
    }

    const booty = command !== "boobs";
    let candidates: AdultImageCandidate[];
    try {
      candidates = booty
        ? await search.searchAdultBootyImages()
        : await search.searchAdultChestImages();
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : "search failed");
      log.warn(`${label} search failed conversation=${conversationId}: ${detail}`);
      const userMessage =
        error instanceof ImageSearchError
          ? error.userMessage
          : "Image search failed. Try again later.";
      await this.reply(conversationId, userMessage, actions);
      return;
    }

    const selection = await selectAdultImage({
      candidates,
      topic: booty ? "booty" : "chest",
      vision: settings.boobsVision,
      judge: this.deps.adultVision,
      fetchImage: this.deps.fetchImage,
      random: () => this.nextRandom(),
      excludeUrls: this.recentImages.urls(conversationId),
      excludeHashes: this.recentImages.hashes(conversationId),
    });
    if (!selection.image) {
      if (selection.unavailable) {
        log.warn(`${label} vision is on but no vision model is configured conversation=${conversationId}`);
      }
      await this.reply(
        conversationId,
        selection.unavailable ? ADULT_VISION_UNAVAILABLE_MESSAGE : ADULT_IMAGE_RETRY_MESSAGE,
        actions,
      );
      return;
    }
    const delivery = await this.deliverAdultImage(
      conversationId,
      selection.image,
      actions,
      label,
      caption,
      selection.fetched,
    );
    if (delivery.posted) {
      this.recentImages.remember(conversationId, {
        url: selection.image.url,
        hash: delivery.hash ?? selection.contentHash,
      });
    }
  }

  private async handleImagine(
    event: DmEvent,
    prompt: string,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (!this.imagineToggle(nowMs).image) {
      await this.reply(conversationId, IMAGINE_OFF_MESSAGE, actions);
      return;
    }
    const normalized = normalizeImaginePrompt(prompt);
    if (!normalized.ok) {
      await this.reply(conversationId, imaginePromptRejection(normalized.reason), actions);
      return;
    }
    const imagine = this.deps.imagine;
    if (!imagine) {
      await this.reply(conversationId, IMAGINE_UNAVAILABLE_MESSAGE, actions);
      return;
    }

    let sawRecent = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let generated: ImagineImage;
      try {
        generated = await imagine.generate(normalized.prompt);
      } catch (error) {
        const detail = redactSecrets(error instanceof Error ? error.message : "imagine failed");
        log.warn(`!imagine failed conversation=${conversationId}: ${detail}`);
        await this.replyImagineFailure(conversationId, normalized.prompt, error, actions);
        return;
      }
      const outcome = await this.postGeneratedImage(conversationId, generated, actions, "!imagine");
      if (outcome === "posted") return;
      if (outcome === "recent") {
        sawRecent = true;
        continue;
      }
      await this.reply(conversationId, IMAGINE_FAILED_MESSAGE, actions);
      return;
    }
    if (sawRecent) {
      log.warn(`!imagine repeated a recent image conversation=${conversationId}`);
    }
    await this.reply(conversationId, IMAGINE_FAILED_MESSAGE, actions);
  }

  /**
   * Ack immediately, then generate in the background. The poller must keep
   * moving while Imagine renders a clip. `waitForBackgroundWork` joins that work.
   */
  private async handleVideo(
    event: DmEvent,
    prompt: string,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const conversationId = event.conversationId;
    if (!this.imagineToggle(nowMs).video) {
      await this.reply(conversationId, VIDEO_OFF_MESSAGE, actions);
      return;
    }
    const normalized = normalizeVideoPrompt(prompt);
    if (!normalized.ok) {
      await this.reply(conversationId, videoPromptRejection(normalized.reason), actions);
      return;
    }
    const video = this.deps.video;
    if (!video) {
      await this.reply(conversationId, VIDEO_UNAVAILABLE_MESSAGE, actions);
      return;
    }
    await this.reply(conversationId, VIDEO_STARTED_MESSAGE, actions);
    this.enqueueBackground(() => this.finishVideo(conversationId, normalized.prompt, video, actions));
  }

  /** Wait until in-flight `!video` jobs have posted a clip or an error. */
  async waitForBackgroundWork(): Promise<void> {
    while (this.backgroundWork.size > 0) {
      await Promise.allSettled([...this.backgroundWork]);
    }
  }

  private enqueueBackground(work: () => Promise<void>, label = "!video"): void {
    const event = commandContext.getStore();
    const job = Promise.resolve()
      .then(() => (event ? commandContext.run(event, work) : work()))
      .catch((error: unknown) => {
        const detail = redactSecrets(error instanceof Error ? error.message : `${label} failed`);
        log.warn(`${label} background failed: ${detail}`);
      });
    this.backgroundWork.add(job);
    void job.finally(() => {
      this.backgroundWork.delete(job);
    });
  }

  private async finishVideo(
    conversationId: string,
    prompt: string,
    video: VideoGenerator,
    actions: EngineActions,
  ): Promise<void> {
    let generated: GeneratedVideo;
    try {
      generated = await video.generate(prompt);
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : "video failed");
      log.warn(`!video failed conversation=${conversationId}: ${detail}`);
      await this.replyVideoFailure(conversationId, prompt, error, actions);
      return;
    }
    await this.postGeneratedVideo(conversationId, generated, actions);
  }

  private async postGeneratedVideo(
    conversationId: string,
    video: GeneratedVideo,
    actions: EngineActions,
  ): Promise<void> {
    const inline = inlineVideo(video);
    const shareable = isShareableVideoUrl(video.url);
    if (isChatGroupId(conversationId) && (inline || (this.deps.fetchVideo && shareable))) {
      let fetched = inline;
      if (!fetched && this.deps.fetchVideo) {
        try {
          fetched = await this.deps.fetchVideo(video.url);
        } catch {
          log.warn(`!video download failed conversation=${conversationId} host=${imageHost(video.url)}`);
        }
      }
      if (fetched && fetched.bytes.byteLength > 0) {
        try {
          await this.client.sendVideo(
            conversationId,
            await this.withCommandCaption({
              url: shareable ? video.url : GROK_IMAGINE_PAGE,
              bytes: fetched.bytes,
              mimeType: fetched.mimeType,
              width: video.width,
              height: video.height,
            }),
          );
          log.info(
            `!video posted native video conversation=${conversationId} host=${imageHost(shareable ? video.url : GROK_IMAGINE_PAGE)}`,
          );
          return;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log.warn(
            `!video native attach failed conversation=${conversationId} host=${imageHost(shareable ? video.url : GROK_IMAGINE_PAGE)} (${detail})`,
          );
        }
      }
    }
    if (shareable) {
      await this.reply(conversationId, formatVideoReadyMessage(video.url), actions);
      log.info(`!video posted video link conversation=${conversationId} host=${imageHost(video.url)}`);
      return;
    }
    await this.reply(conversationId, VIDEO_ATTACH_FAILED_MESSAGE, actions);
    log.warn(`!video had no shareable link conversation=${conversationId}`);
  }

  /**
   * Synthesize, then post one audio attachment. TTS is usually a few seconds,
   * so there is no separate "Speaking…" ack. Classic group DMs cannot attach
   * audio and the API returns bytes, not a URL, so they get one short line
   * and the API is not called.
   */
  private async handleVoice(event: DmEvent, prompt: string, actions: EngineActions): Promise<void> {
    const conversationId = event.conversationId;
    const voice = this.deps.voice;
    const normalized = parseVoiceRequest(prompt);
    if (!normalized.ok) {
      await this.reply(conversationId, voicePromptRejection(normalized.reason), actions);
      return;
    }
    if (!voice) {
      await this.reply(conversationId, VOICE_UNAVAILABLE_MESSAGE, actions);
      return;
    }
    if (!isChatGroupId(conversationId)) {
      await this.reply(conversationId, VOICE_CHAT_REQUIRED_MESSAGE, actions);
      log.info(`!voice needs encrypted Chat conversation=${conversationId}`);
      return;
    }
    let spoken: SpokenAudio;
    try {
      spoken = await voice.synthesize(normalized.spoken, normalized.voiceId);
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : "voice failed");
      log.warn(
        `!voice failed conversation=${conversationId} persona=${normalized.personaId} voice=${normalized.voiceId}: ${detail}`,
      );
      const userMessage = error instanceof VoiceError ? error.userMessage : VOICE_FAILED_MESSAGE;
      await this.reply(conversationId, userMessage, actions);
      return;
    }
    try {
      await this.client.sendAudio(
        conversationId,
        await this.withCommandCaption({
          bytes: spoken.bytes,
          mimeType: spoken.mimeType,
          durationMillis: spoken.durationMillis,
          voiceId: spoken.voiceId,
        }),
      );
      log.info(
        `!voice posted audio conversation=${conversationId} persona=${normalized.personaId} voice=${spoken.voiceId} bytes=${spoken.bytes.byteLength}`,
      );
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : "audio attach failed");
      log.warn(
        `!voice attach failed conversation=${conversationId} persona=${normalized.personaId} voice=${spoken.voiceId}: ${detail}`,
      );
      await this.reply(conversationId, VOICE_ATTACH_FAILED_MESSAGE, actions);
    }
  }

  private async replyVideoFailure(
    conversationId: string,
    prompt: string,
    error: unknown,
    actions: EngineActions,
  ): Promise<void> {
    if (isVideoModerationError(error)) {
      const suggestions = await suggestSofterImaginePrompts(prompt, this.suggestionComplete(conversationId));
      await this.reply(
        conversationId,
        formatImagineModerationReply(suggestions, VIDEO_MODERATED_INTRO),
        actions,
      );
      return;
    }
    const userMessage = error instanceof VideoError ? error.userMessage : VIDEO_FAILED_MESSAGE;
    await this.reply(conversationId, userMessage, actions);
  }

  private async postGeneratedImage(
    conversationId: string,
    image: ImagineImage,
    actions: EngineActions,
    label: string,
  ): Promise<"posted" | "recent" | "failed"> {
    const materialized = await this.materializeImagine(image);
    const hash = materialized.fetched ? imageContentHash(materialized.fetched.bytes) : undefined;
    const url = materialized.url;
    if (
      (url && this.recentImages.hasUrl(conversationId, url)) ||
      (hash && this.recentImages.hasHash(conversationId, hash))
    ) {
      return "recent";
    }
    if (!url && !materialized.fetched) return "failed";

    if (!url && materialized.fetched) {
      try {
        await this.client.sendImage(
          conversationId,
          await this.withCommandCaption({
            url: GROK_IMAGINE_PAGE,
            bytes: materialized.fetched.bytes,
            mimeType: materialized.fetched.mimeType,
          }),
        );
        this.recentImages.remember(conversationId, { hash });
        log.info(
          `${label} posted native image conversation=${conversationId} host=${imageHost(GROK_IMAGINE_PAGE)}`,
        );
        return "posted";
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log.warn(
          `${label} native attach failed conversation=${conversationId} host=${imageHost(GROK_IMAGINE_PAGE)} (${detail})`,
        );
        return "failed";
      }
    }

    const delivery = await this.deliverAdultImage(
      conversationId,
      { url: url!, adult: true },
      actions,
      label,
      await this.commandCaption(),
      materialized.fetched,
    );
    if (!delivery.posted) return "failed";
    this.recentImages.remember(conversationId, { url, hash: delivery.hash ?? hash });
    return "posted";
  }

  private async materializeImagine(
    image: ImagineImage,
  ): Promise<{ url?: string; fetched?: AdultVisionImage }> {
    const url = image.url && !isImagineGenerationApiUrl(image.url) ? image.url : undefined;
    if (image.bytes && image.bytes.byteLength > 0 && image.mimeType) {
      return {
        url,
        fetched: { bytes: image.bytes, mimeType: image.mimeType },
      };
    }
    if (url && this.deps.fetchImage) {
      try {
        const fetched = await this.deps.fetchImage(url);
        if (fetched && fetched.bytes.byteLength > 0) {
          return { url, fetched };
        }
      } catch {
        log.warn(`Imagine image download failed host=${imageHost(url)}`);
      }
    }
    return { url };
  }

  /**
   * First step for `!boobs` and `!ass`. Attach one item from the
   * operator's still bank mixed with that command's mp4 bank. A JPEG uses the
   * existing photo path. An mp4 is downloaded and sent with `sendVideo` in
   * encrypted Chat. Classic DMs cannot attach mp4, so a video draw is skipped.
   * A recent URL, a repeated byte hash, a bad download, or a failed upload
   * tries another candidate. The source URL is not posted as text. A miss
   * returns false so search can run. This does not call grok.com or api.x.ai.
   */
  private async tryImaginePublic(
    conversationId: string,
    command: AdultImageCommand,
    _actions: EngineActions,
    label: string,
    caption?: MediaCaption,
  ): Promise<boolean> {
    const pending = imaginePublicPoolFor(this.deps.imaginePublic, command);
    let notedVideoSkip = false;
    while (pending.length > 0) {
      const item = pickImaginePublicMedia(pending, () => this.nextRandom());
      if (!item) return false;
      const index = pending.indexOf(item);
      if (index >= 0) pending.splice(index, 1);
      if (item.kind === "video") {
        if (!isChatGroupId(conversationId) || !this.deps.fetchVideo) {
          if (!notedVideoSkip) {
            log.warn(
              `${label} Imagine public video skipped; encrypted Chat upload is unavailable conversation=${conversationId}`,
            );
            notedVideoSkip = true;
          }
          continue;
        }
        if (await this.postImaginePublicVideo(conversationId, item.url, label, caption)) return true;
        continue;
      }
      if (await this.postImaginePublicImage(conversationId, item.url, label, caption)) return true;
    }
    return false;
  }

  private async postImaginePublicImage(
    conversationId: string,
    url: string,
    label: string,
    caption?: MediaCaption,
  ): Promise<boolean> {
    if (this.recentImages.hasUrl(conversationId, url)) {
      log.warn(`${label} Imagine public image was already posted conversation=${conversationId}`);
      return false;
    }
    const fetched = await this.loadImaginePublic(url, conversationId, label);
    if (!fetched) return false;
    const hash = imageContentHash(fetched.bytes);
    if (this.recentImages.hasHash(conversationId, hash)) {
      log.warn(`${label} Imagine public image repeated a recent hash conversation=${conversationId}`);
      return false;
    }
    try {
      await this.client.sendImage(conversationId, {
        url,
        bytes: fetched.bytes,
        mimeType: fetched.mimeType,
        caption,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(
        `${label} Imagine public attach failed conversation=${conversationId} host=${imageHost(url)} (${detail})`,
      );
      return false;
    }
    this.recentImages.remember(conversationId, { url, hash });
    log.info(`${label} posted native image conversation=${conversationId} host=${imageHost(url)}`);
    return true;
  }

  private async postImaginePublicVideo(
    conversationId: string,
    url: string,
    label: string,
    caption?: MediaCaption,
  ): Promise<boolean> {
    if (this.recentImages.hasUrl(conversationId, url)) {
      log.warn(`${label} Imagine public video was already posted conversation=${conversationId}`);
      return false;
    }
    const fetchVideo = this.deps.fetchVideo;
    if (!fetchVideo) return false;
    let fetched: { bytes: Uint8Array; mimeType: string } | undefined;
    try {
      fetched = await fetchVideo(url);
    } catch {
      log.warn(
        `${label} Imagine public video download failed conversation=${conversationId} host=${imageHost(url)}`,
      );
      return false;
    }
    const mime = fetched?.mimeType?.split(";")[0]?.trim().toLowerCase();
    if (
      !fetched ||
      fetched.bytes.byteLength === 0 ||
      (mime !== "video/mp4" && mime !== "application/mp4")
    ) {
      log.warn(
        `${label} Imagine public video unavailable conversation=${conversationId} host=${imageHost(url)}`,
      );
      return false;
    }
    const hash = imageContentHash(fetched.bytes);
    if (this.recentImages.hasHash(conversationId, hash)) {
      log.warn(`${label} Imagine public video repeated a recent hash conversation=${conversationId}`);
      return false;
    }
    try {
      await this.client.sendVideo(conversationId, {
        url,
        bytes: fetched.bytes,
        mimeType: "video/mp4",
        caption,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(
        `${label} Imagine public video attach failed conversation=${conversationId} host=${imageHost(url)} (${detail})`,
      );
      return false;
    }
    this.recentImages.remember(conversationId, { url, hash });
    log.info(`${label} posted native video conversation=${conversationId} host=${imageHost(url)}`);
    return true;
  }

  private async loadImaginePublic(
    url: string,
    conversationId: string,
    label: string,
  ): Promise<AdultVisionImage | undefined> {
    if (!this.deps.fetchImage) {
      log.warn(`${label} Imagine public JPEG skipped; no image fetch conversation=${conversationId}`);
      return undefined;
    }
    try {
      const fetched = await this.deps.fetchImage(url);
      if (!fetched || fetched.bytes.byteLength === 0 || fetched.mimeType !== "image/jpeg") {
        log.warn(
          `${label} Imagine public JPEG unavailable conversation=${conversationId} host=${imageHost(url)}`,
        );
        return undefined;
      }
      return fetched;
    } catch {
      log.warn(
        `${label} Imagine public download failed conversation=${conversationId} host=${imageHost(url)}`,
      );
      return undefined;
    }
  }

  private nextRandom(): number {
    return this.deps.random?.() ?? Math.random();
  }

  private async deliverAdultImage(
    conversationId: string,
    image: AdultImageCandidate,
    actions: EngineActions,
    label: string,
    caption?: MediaCaption,
    alreadyFetched?: AdultVisionImage,
  ): Promise<{ posted: boolean; hash?: string }> {
    const host = imageHost(image.url);
    let fetched = alreadyFetched;
    if (!fetched && this.deps.fetchImage) {
      try {
        fetched = await this.deps.fetchImage(image.url);
      } catch {
        log.warn(`${label} image download failed conversation=${conversationId} host=${host}`);
      }
    }
    const hash = fetched && fetched.bytes.byteLength > 0 ? imageContentHash(fetched.bytes) : undefined;

    if (fetched && fetched.bytes.byteLength > 0) {
      try {
        await this.client.sendImage(conversationId, {
          url: image.url,
          bytes: fetched.bytes,
          mimeType: fetched.mimeType,
          ...(caption ? { caption } : {}),
        });
        log.info(`${label} posted native image conversation=${conversationId} host=${host}`);
        return { posted: true, hash };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log.warn(
          `${label} native attach failed; posting the image link as text. conversation=${conversationId} host=${host} (${detail})`,
        );
      }
    }

    await this.reply(conversationId, image.url, actions);
    log.info(`${label} posted image link conversation=${conversationId} host=${host}`);
    return { posted: true, hash };
  }

  /**
   * `@handle` when we know one, otherwise the same chat label other commands use.
   * Encrypted Chat threads the post under the triggering event via `encryptReply`.
   * No sender (a leave with only a participant list) means no mention.
   */
  private async commandCaption(event?: DmEvent): Promise<MediaCaption | undefined> {
    const source = event ?? commandContext.getStore();
    if (!source?.senderId && !source?.sender) return undefined;
    const senderId = source.senderId ?? "";
    const text = await this.chatLabel(source.sender, senderId, source.conversationId);
    const mention = handleMention(text);
    const canReply = Boolean(source.sequenceId || source.encodedEvent);
    return {
      text,
      ...(mention ? { mention } : {}),
      ...(canReply
        ? {
            replyTo: {
              ...(source.sequenceId ? { sequenceId: source.sequenceId } : {}),
              ...(source.senderId ? { senderId: source.senderId } : {}),
              ...(source.text ? { previewText: source.text } : {}),
              ...(source.encodedEvent ? { rawEvent: source.encodedEvent } : {}),
            },
          }
        : {}),
    };
  }

  /** Attach the command mention when this send is handling an inbound event. */
  private async withCommandCaption<T extends object>(
    media: T,
  ): Promise<T & { caption?: MediaCaption }> {
    if ("caption" in media && media.caption) return media as T & { caption?: MediaCaption };
    const caption = await this.commandCaption();
    if (!caption) return media;
    return { ...media, caption };
  }

  /**
   * Prefix the sender label and pass a Chat mention + reply target.
   * A body that already starts with that label is not prefixed again.
   * Outside a handled event the text is unchanged.
   */
  private async addressText(body: string): Promise<{ text: string; caption?: MediaCaption }> {
    const event = commandContext.getStore();
    // Welcome and leave lines already name the member. They are not replies to a command.
    if (
      !event ||
      event.eventType === "ParticipantsJoin" ||
      event.eventType === "ParticipantsLeave"
    ) {
      return { text: body };
    }
    const caption = await this.commandCaption(event);
    if (!caption) return { text: body };
    const label = caption.text;
    const prefixed = alreadyAddresses(body, label) ? body : `${label} ${body}`;
    return { text: prefixed, caption };
  }

  private async applyWarn(
    event: DmEvent,
    userId: string,
    adminId: string,
    reason: string | undefined,
    settings: ResolvedConversationConfig,
    actions: EngineActions,
    user?: XUser,
  ): Promise<number> {
    const count = this.mutationApplied(event, "warn")
      ? this.store.getWarnCount(event.conversationId, userId)
      : this.store.addWarn(event.conversationId, userId, adminId, reason);
    if (!this.mutationApplied(event, "warn")) this.markMutation(event, "warn");
    actions.warned = true;
    this.recordAudit({
      conversationId: event.conversationId,
      actorId: adminId,
      targetId: userId,
      action: "warn",
      ok: true,
      detail: `${reason ? `${reason}; ` : ""}${count}/${settings.warnLimit}`,
    });
    const label = await this.chatLabel(user ?? event.sender, userId, event.conversationId);
    const reasonText = reason ? ` (${reason})` : "";
    await this.reply(
      event.conversationId,
      `Warned ${label}${reasonText}. Warnings: ${count}/${settings.warnLimit}.`,
      actions,
    );
    if (count >= settings.warnLimit) {
      const until = Date.now() + settings.autoMuteMs;
      if (!this.mutationApplied(event, "warn-mute")) {
        this.store.mute(event.conversationId, userId, until, "warn-limit");
        this.noteMute(event.conversationId, adminId, userId, until, "warn-limit");
        this.markMutation(event, "warn-mute");
      }
      actions.muted = true;
      await this.reply(
        event.conversationId,
        `${label} reached the warn limit and is soft-muted. X cannot remove participants via API — an admin should remove them in the X app if needed.`,
        actions,
      );
      if (settings.notifyAdmins) {
        await this.notifyAdmins(
          event.conversationId,
          `${label} hit warn limit (${count}) in conversation ${event.conversationId}. Soft-muted; no API kick.`,
          actions,
        );
      }
    }
    return count;
  }

  /**
   * User for a mod command.
   *
   * An explicit @user, username, or id wins. Otherwise a validated reply
   * sender is the target. With neither, the bot asks who.
   *
   * Replying to your own message targets you. `!warn @yourself` already
   * does that, so a self-reply is not a separate block.
   */
  private async resolveModerationUser(
    target: UserRef | undefined,
    event: DmEvent,
    actions: EngineActions,
  ): Promise<XUser | undefined> {
    if (target) {
      const resolved = await this.resolveTarget(target, event);
      if (!resolved) {
        await this.reply(event.conversationId, "Could not resolve that user.", actions);
      }
      return resolved;
    }
    const replySenderId = event.replyToSenderId;
    if (replySenderId) {
      return (await this.client.getUserById(replySenderId)) ?? { id: replySenderId };
    }
    await this.reply(
      event.conversationId,
      "Who? Reply to their message, or pass @user.",
      actions,
    );
    return undefined;
  }

  private async resolveTarget(ref: UserRef, event: DmEvent): Promise<XUser | undefined> {
    if (ref.id) {
      return (await this.client.getUserById(ref.id)) ?? { id: ref.id };
    }
    if (ref.username) {
      const fromMention = event.mentions.find(
        (mention) => mention.username.toLowerCase() === ref.username!.toLowerCase(),
      );
      if (fromMention?.id) {
        return (
          (await this.client.getUserById(fromMention.id)) ?? {
            id: fromMention.id,
            username: fromMention.username,
          }
        );
      }
      return this.client.getUserByUsername(ref.username);
    }
    return undefined;
  }

  /**
   * Delete `count` live messages, newest first, then the `!purge` line and any
   * bot reply posted while this command was running. The result line stays.
   * Ids already stamped `deleted_in_x_at` are not sent again. A 400 on one of
   * those ids is "already gone" and does not fill the count. History pages
   * continue until `count` live deletes succeed or history runs out.
   */
  private async runPurge(
    conversationId: string,
    event: DmEvent,
    command: { count: number; capped?: boolean },
    senderId: string,
    actions: EngineActions,
  ): Promise<void> {
    const startedAt = Date.now();
    const skip = new Set<string>();
    const deletedTargets: DmEvent[] = [];
    const failures: { status?: number; message: string; sequenceId: string }[] = [];
    let alreadyGone = 0;
    let missingSequence = 0;
    let rejected = 0;
    let permissionDenied = false;
    let fromMemoryOnly = false;
    let attempted = 0;
    let rateLimit: { retryAfterMs?: number; blocked: boolean } | undefined;
    let stop = false;
    const notifyWaiting = async (text: string) => {
      await this.reply(conversationId, text, actions);
    };
    const exclude = { id: event.id, sequenceId: event.sequenceId, skip };

    for (let pass = 0; pass < PURGE_MAX_PAGES && deletedTargets.length < command.count && !stop; pass += 1) {
      let listed: PurgeTargetList;
      try {
        listed = await this.listPurgeTargets(
          conversationId,
          command.count - deletedTargets.length,
          exclude,
          notifyWaiting,
        );
      } catch (error) {
        log.warn(`Could not list messages to purge in ${conversationId}`, error);
        if (attempted === 0 && deletedTargets.length === 0) {
          await this.reply(
            conversationId,
            "Could not load recent messages, so nothing was deleted.",
            actions,
          );
          return;
        }
        break;
      }
      if (listed.rateLimited && listed.targets.length === 0) {
        log.warn(
          `History reads are rate-limited in ${conversationId}; retry after ${listed.retryAfterMs ?? "unknown"}ms`,
        );
        if (attempted === 0 && deletedTargets.length === 0) {
          await this.reply(conversationId, formatHistoryRateLimitReply(listed.retryAfterMs), actions);
          return;
        }
        break;
      }
      if (listed.targets.length === 0) break;
      if (listed.fromMemoryOnly) {
        fromMemoryOnly = true;
        stop = true;
      }
      if (listed.exhausted) stop = true;
      for (const target of listed.targets) {
        for (const key of eventReplayKeys(target)) skip.add(key);
      }
      const batch = await this.deleteListedPurgeTargets(conversationId, listed.targets, actions);
      if (batch.notAMember) {
        this.noteBotLeft(conversationId);
        stop = true;
      }
      const counted = new Set<string>();
      for (const target of listed.targets) {
        if (batch.deletedIds.includes(target.id)) {
          deletedTargets.push(target);
          attempted += 1;
          counted.add(target.id);
          continue;
        }
        if (batch.missingSequenceIds.includes(target.id)) {
          missingSequence += 1;
          attempted += 1;
          counted.add(target.id);
          failures.push({ message: "no sequence id", sequenceId: target.sequenceId ?? "" });
          continue;
        }
        const rejection = batch.rejections.find((row) => row.eventId === target.id);
        if (rejection && this.purgeRejectionAlreadyGone(conversationId, target, rejection.message)) {
          alreadyGone += 1;
          counted.add(target.id);
          this.purgeMemory.forget(conversationId, eventReplayKeys(target));
          continue;
        }
        if (rejection) {
          rejected += 1;
          attempted += 1;
          counted.add(target.id);
          failures.push({
            ...(rejection.status !== undefined ? { status: rejection.status } : {}),
            message: rejection.message,
            sequenceId: rejection.sequenceId,
          });
          if (isNotAMemberError(rejection.message)) {
            this.noteBotLeft(conversationId);
            stop = true;
          }
        }
      }
      for (const target of listed.targets) {
        if (counted.has(target.id)) continue;
        attempted += 1;
      }
      if (batch.permissionDenied) permissionDenied = true;
      if (batch.rateLimited) {
        rateLimit = {
          retryAfterMs: batch.rateLimited.retryAfterMs,
          blocked: Boolean(batch.blocked),
        };
        log.warn(
          `Chat deletes are rate-limited in ${conversationId}; retry after ${batch.rateLimited.retryAfterMs}ms` +
            (batch.blocked ? " (backoff, X was not called)" : ""),
        );
        break;
      }
    }

    if (deletedTargets.length > 0 && !rateLimit && !this.leftChatIds.has(conversationId)) {
      await this.deletePurgeExtras(conversationId, event, startedAt, actions);
    }

    if (attempted === 0 && deletedTargets.length === 0 && alreadyGone === 0) {
      await this.reply(conversationId, "No recent messages to purge.", actions);
      return;
    }
    if (fromMemoryOnly) {
      log.warn(
        `History reads are rate-limited in ${conversationId}; purging ${deletedTargets.length} remembered message(s)`,
      );
    }
    this.recordAudit({
      conversationId,
      actorId: senderId,
      action: "purge",
      ok: deletedTargets.length > 0,
      detail: purgeAuditDetail(command.count, attempted, deletedTargets.length, failures),
    });
    await this.reply(
      conversationId,
      formatPurgeReply({
        deleted: deletedTargets.length,
        attempted: Math.max(attempted, deletedTargets.length),
        requested: command.count,
        capped: command.capped === true,
        chat: isChatGroupId(conversationId),
        fromMemoryOnly,
        missingSequence,
        rejected,
        permissionDenied,
        alreadyGone,
        rateLimit,
      }),
      actions,
    );
  }

  /** `!purge` itself, plus bot lines posted while the command was running. The summary stays. */
  private async deletePurgeExtras(
    conversationId: string,
    command: DmEvent,
    startedAt: number,
    actions: EngineActions,
  ): Promise<void> {
    const extras: DmEvent[] = [];
    const seen = new Set<string>();
    const push = (target: DmEvent) => {
      if (!target.id || seen.has(target.id)) return;
      if (this.chatHistory.isDeletedInX(conversationId, eventReplayKeys(target))) return;
      seen.add(target.id);
      extras.push(target);
    };
    push(command);
    for (const row of this.purgeMemory.list(conversationId)) {
      if (row.senderId !== this.config.botUserId || row.id === command.id) continue;
      const at = row.createdAt ? Date.parse(row.createdAt) : Number.NaN;
      if (!Number.isFinite(at) || at < startedAt) continue;
      push(row);
    }
    if (extras.length === 0) return;
    await this.deleteListedPurgeTargets(conversationId, extras, actions);
  }

  private async deleteListedPurgeTargets(
    conversationId: string,
    targets: readonly DmEvent[],
    actions: EngineActions,
  ): Promise<DeleteBatchResult> {
    if (isChatGroupId(conversationId)) {
      const batch = await this.client.deleteEvents(
        conversationId,
        targets.map((target) => ({
          eventId: target.id,
          ...(target.sequenceId ? { sequenceId: target.sequenceId } : {}),
          ...(target.rawSequenceId ? { rawSequenceId: target.rawSequenceId } : {}),
        })),
      );
      for (const id of batch.deletedIds) actions.deletes.push(id);
      this.stampPurged(
        conversationId,
        targets.filter((target) => batch.deletedIds.includes(target.id)),
      );
      if (batch.rejections.some((row) => isNotAMemberError(row.message))) batch.notAMember = true;
      return batch;
    }
    const result = emptyDeleteBatch();
    const purged: DmEvent[] = [];
    for (const target of targets) {
      const outcome = await this.tryDelete(target.id, actions, {
        conversationId,
        ...(target.sequenceId ? { sequenceId: target.sequenceId } : {}),
        ...(target.rawSequenceId ? { rawSequenceId: target.rawSequenceId } : {}),
      });
      if (outcome.deleted) {
        result.deletedIds.push(target.id);
        purged.push(target);
        continue;
      }
      const message = outcome.error ?? "delete failed";
      result.rejectedIds.push(target.id);
      result.rejections.push({
        eventId: target.id,
        sequenceId: outcome.sequenceId ?? target.sequenceId ?? "",
        ...(outcome.status !== undefined ? { status: outcome.status } : {}),
        message,
      });
      if (isNotAMemberError(message)) {
        result.notAMember = true;
        break;
      }
      if (isDeletePermissionError(outcome.status, message)) result.permissionDenied = true;
    }
    this.stampPurged(conversationId, purged);
    if (result.deletedIds.length > 0) {
      log.info(formatDeleteOkLog("Classic DM delete ok", conversationId, result.deletedIds));
    }
    return result;
  }

  /** A 400 counts as already gone only when this process already stamped the id. */
  private purgeRejectionAlreadyGone(conversationId: string, target: DmEvent, message: string): boolean {
    if (!isAlreadyDeletedError(message) && !isNotAMemberError(message)) return false;
    return this.chatHistory.isDeletedInX(conversationId, eventReplayKeys(target));
  }

  /**
   * The last `count` live messages in this conversation, newest first.
   * Deletes start at the most recent message and walk backward. This does not
   * reverse the page the way `!summarize` does (that path wants oldest-first
   * context). Skips the `!purge` line itself (id and sequence id) so it can be
   * removed after the count, and skips rows already stamped deleted.
   *
   * The in-memory window is enough when it already holds `count` live targets
   * that have a sequence id (Chat) or an event id (classic). Otherwise this
   * reads `listConversationDmEvents` and merges, preferring a copy that has a
   * sequence id. One 429 with a retry-after inside the cap waits that long,
   * tells the chat, and tries history once more. Stops at `count` or after
   * `PURGE_MAX_PAGES` pages.
   */
  private async listPurgeTargets(
    conversationId: string,
    count: number,
    exclude: { id: string; sequenceId?: string; skip?: ReadonlySet<string> },
    notifyWaiting: (text: string) => Promise<void>,
  ): Promise<PurgeTargetList> {
    const memory = this.memoryPurgeTargets(conversationId, count, exclude);
    const memoryReady =
      memory.length >= count &&
      memory.every((target) => !isChatGroupId(conversationId) || Boolean(target.sequenceId));
    if (memoryReady) {
      return { targets: memory };
    }

    const first = await this.readPurgeHistory(conversationId, count, exclude);
    if (first.status === "ok") {
      const targets = mergePurgeTargets(memory, first.events, count);
      return { targets, exhausted: first.exhausted && targets.length < count };
    }
    if (first.status === "failed") throw first.error;

    const waitMs = purgeHistoryRetryWaitMs(first.retryAfterMs);
    if (waitMs === undefined) {
      return purgeRateLimitFallback(memory, first.retryAfterMs);
    }

    log.warn(
      `History reads are rate-limited in ${conversationId}; waiting ${waitMs}ms then retrying once`,
    );
    await notifyWaiting(formatPurgeHistoryWaitReply(first.retryAfterMs ?? waitMs));
    await this.sleep(waitMs);

    const second = await this.readPurgeHistory(conversationId, count, exclude);
    if (second.status === "ok") {
      const targets = mergePurgeTargets(memory, second.events, count);
      return { targets, exhausted: second.exhausted && targets.length < count };
    }
    if (second.status === "rate_limited") {
      log.warn(
        `History reads are still rate-limited in ${conversationId}; not waiting again`,
      );
      return purgeRateLimitFallback(memory, second.retryAfterMs ?? first.retryAfterMs);
    }
    throw second.error;
  }

  /**
   * One pass of GET history for `!purge`. A 429 stops the pass so the caller
   * can wait once. Other failures propagate as `failed`.
   */
  private async readPurgeHistory(
    conversationId: string,
    count: number,
    exclude: { id: string; sequenceId?: string; skip?: ReadonlySet<string> },
  ): Promise<PurgeHistoryRead> {
    const selected: DmEvent[] = [];
    const seen = new Set<string>();
    if (exclude.id) seen.add(exclude.id);
    for (const key of exclude.skip ?? []) seen.add(key);
    let paginationToken: string | undefined;
    try {
      for (let page = 0; page < PURGE_MAX_PAGES && selected.length < count; page += 1) {
        const result = await this.client.listConversationDmEvents({
          conversationId,
          maxResults: PURGE_PAGE_SIZE,
          paginationToken,
        });
        const batch = newestFirst(
          result.events.filter((candidate) => !this.purgeTargetSkipped(conversationId, candidate, exclude, seen)),
        );
        for (const candidate of batch) {
          for (const key of eventReplayKeys(candidate)) seen.add(key);
          selected.push(candidate);
          if (selected.length >= count) break;
        }
        const next = result.nextToken;
        if (!next || next === paginationToken || result.events.length === 0) {
          return { status: "ok", events: selected, exhausted: selected.length < count };
        }
        paginationToken = next;
      }
    } catch (error) {
      if (isHistoryRateLimited(error) || isHistoryEndpointBackoff(error)) {
        if (isChatGroupId(conversationId)) this.historyBackoff.note(error);
        return { status: "rate_limited", retryAfterMs: readRetryAfterMs(error) };
      }
      return { status: "failed", error };
    }
    return { status: "ok", events: selected, exhausted: selected.length < count };
  }

  /**
   * Queue a full history backfill for this encrypted group.
   * A chat already marked done is left done.
   */
  noteChatForHistory(conversationId: string): void {
    if (!isChatGroupId(conversationId)) return;
    this.chatHistory.ensureBackfill(conversationId);
  }

  /** Drop rows past the retention caps. Safe to call on a timer. */
  pruneChatHistory(nowMs = Date.now()): void {
    const removed = this.chatHistory.prune(nowMs);
    if (removed.messages > 0 || removed.membership > 0) {
      log.info(
        `Chat history prune removed messages=${removed.messages} membership=${removed.membership}`,
      );
    }
  }

  /**
   * One events-list page for one conversation that is not done.
   * Skips the call while a 429/402 history backoff is active.
   * Throws that error so the poller can arm the same backoff.
   * Never called from command handling.
   */
  async backfillChatHistory(nowMs = Date.now()): Promise<boolean> {
    if (!this.chatHistory.enabled) return false;
    if (this.historyBackoff.active(nowMs)) return false;
    const next = this.chatHistory.nextBackfill();
    if (!next) return false;
    if (isChatGroupId(next.conversationId) && !this.store.isChatAuthorized(next.conversationId)) {
      this.chatHistory.touchBackfill(next.conversationId);
      return false;
    }
    let page: { events: DmEvent[]; nextToken?: string; decryptIncomplete?: boolean };
    try {
      page = await this.client.listConversationDmEvents({
        conversationId: next.conversationId,
        maxResults: CHAT_HISTORY_BACKFILL_PAGE_SIZE,
        ...(next.cursor ? { paginationToken: next.cursor } : {}),
      });
    } catch (error) {
      if (isHistoryEndpointBackoff(error)) {
        const wait = this.historyBackoff.note(error, nowMs);
        log.warn(
          `Chat history backfill paused conversation=${next.conversationId} pages=${next.pages} stored=${next.stored} done=false retry_after_ms=${wait}`,
        );
        throw error;
      }
      this.chatHistory.touchBackfill(next.conversationId);
      log.warn(
        `Chat history backfill failed conversation=${next.conversationId} pages=${next.pages} stored=${next.stored}`,
      );
      return true;
    }
    let added = 0;
    for (const event of page.events) {
      const counts = this.chatHistory.observe(event);
      added += counts.messages + counts.membership;
      this.queueChatMedia(event);
    }
    if (page.decryptIncomplete) {
      this.chatHistory.touchBackfill(next.conversationId);
      log.warn(
        `Chat history backfill left a page undecrypted conversation=${next.conversationId} pages=${next.pages} stored=${next.stored}`,
      );
      return true;
    }
    const done = !page.nextToken;
    const saved = this.chatHistory.saveBackfillPage({
      conversationId: next.conversationId,
      cursor: page.nextToken ?? null,
      done,
      added,
    });
    log.info(
      `Chat history backfill conversation=${saved.conversationId} pages=${saved.pages} stored=${saved.stored} done=${saved.done}`,
    );
    return true;
  }

  /**
   * One events-list page for messages stored before attachment backup.
   * The transcript walk does not run again once it is marked done, and the
   * message row only keeps a short media marker, so the download hash has to
   * be read from X. Returns true when a page was requested.
   * Skips a chat whose transcript walk is not finished. Also skips while a
   * 429/402 history backoff is active, and while a media download is paused.
   * Message creates are queued for download. Edits and deletes are not applied,
   * so an older edit cannot replace the stored transcript. A page that did not
   * fully decrypt keeps the cursor and is tried again. A finished walk starts
   * again when a new marker has no media row.
   * Never called from command handling.
   */
  async backfillChatMedia(nowMs = Date.now()): Promise<boolean> {
    if (!this.chatMediaBackfillEnabled || !this.chatHistory.enabled) return false;
    const backup = this.deps.chatMediaBackup;
    if (!backup?.enabled) return false;
    if (this.historyBackoff.active(nowMs)) return false;
    if ((backup.rateLimitRemainingMs?.() ?? 0) > 0) return false;
    let next = this.chatHistory.nextMediaBackfill();
    if (!next) {
      const conversationId = this.chatHistory.nextUnresolvedMediaConversation();
      if (!conversationId) return false;
      this.chatHistory.reopenMediaBackfill(conversationId);
      next = this.chatHistory.nextMediaBackfill();
      if (!next) return false;
    }
    if (isChatGroupId(next.conversationId) && !this.store.isChatAuthorized(next.conversationId)) {
      this.chatHistory.touchMediaBackfill(next.conversationId);
      return false;
    }
    let page: { events: DmEvent[]; nextToken?: string; decryptIncomplete?: boolean };
    try {
      page = await this.client.listConversationDmEvents({
        conversationId: next.conversationId,
        maxResults: CHAT_HISTORY_BACKFILL_PAGE_SIZE,
        ...(next.cursor ? { paginationToken: next.cursor } : {}),
      });
    } catch (error) {
      if (isHistoryEndpointBackoff(error)) {
        const wait = this.historyBackoff.note(error, nowMs);
        log.warn(
          `Chat media backfill paused conversation=${next.conversationId} pages=${next.pages} queued=${next.queued} no_hash=${next.noHash} unavailable=${next.unavailable} remaining=${this.chatHistory.remainingMediaMessages(next.conversationId)} done=false retry_after_ms=${wait}`,
        );
        throw error;
      }
      this.chatHistory.touchMediaBackfill(next.conversationId);
      log.warn(
        `Chat media backfill failed conversation=${next.conversationId} pages=${next.pages} queued=${next.queued} remaining=${this.chatHistory.remainingMediaMessages(next.conversationId)}`,
      );
      return true;
    }
    let queued = 0;
    let noHash = 0;
    for (const event of page.events) {
      if (event.eventType !== "MessageCreate") continue;
      const noted = this.queueChatMedia(event);
      queued += noted.queued;
      if (noted.noHash) noHash += 1;
    }
    if (page.decryptIncomplete) {
      const attempts = this.chatHistory.noteMediaBackfillUndecrypted(next.conversationId);
      const limit = this.mediaBackfillDecryptAttempts;
      const remaining = this.chatHistory.remainingMediaMessages(next.conversationId);
      if (attempts >= limit) {
        const unavailable = this.chatHistory.markUnresolvedMediaUnavailable(next.conversationId);
        this.chatHistory.saveMediaBackfillPage({
          conversationId: next.conversationId,
          cursor: null,
          done: true,
          queued,
          noHash,
          unavailable,
        });
        log.warn(
          `Chat media backfill gave up after ${attempts} undecrypted page(s) conversation=${next.conversationId} pages=${next.pages} queued=${queued} unavailable=${unavailable} remaining=${this.chatHistory.remainingMediaMessages(next.conversationId)}`,
        );
        return true;
      }
      this.chatHistory.touchMediaBackfill(next.conversationId);
      log.warn(
        `Chat media backfill left a page undecrypted conversation=${next.conversationId} pages=${next.pages} queued=${queued} remaining=${remaining} attempt=${attempts}/${limit}`,
      );
      return true;
    }
    this.chatHistory.resetMediaBackfillUndecrypted(next.conversationId);
    const finished = !page.nextToken;
    const unavailable = finished ? this.chatHistory.markUnresolvedMediaUnavailable(next.conversationId) : 0;
    const remaining = this.chatHistory.remainingMediaMessages(next.conversationId);
    const saved = this.chatHistory.saveMediaBackfillPage({
      conversationId: next.conversationId,
      cursor: page.nextToken ?? null,
      done: finished || remaining === 0,
      queued,
      noHash,
      unavailable,
    });
    log.info(
      `Chat media backfill conversation=${saved.conversationId} pages=${saved.pages} queued=${saved.queued} no_hash=${saved.noHash} unavailable=${saved.unavailable} remaining=${remaining} done=${saved.done}`,
    );
    return true;
  }

  /** Counts for the startup log. Does not call X. */
  chatMediaBackfillStatus() {
    return this.chatHistory.mediaBackfillStatus();
  }

  private recordChatHistory(event: DmEvent): void {
    if (!event.conversationId || !isChatGroupId(event.conversationId)) return;
    const cached = event.senderId ? this.namedUsers.get(event.senderId) : undefined;
    const label = displayName(event.sender ?? cached, event.senderId);
    this.chatHistory.observe(event, label);
    this.syncChatSequenceIndex(event);
    this.queueChatMedia(event);
  }

  /**
   * Queue attachment downloads after the history row exists.
   * Returns immediately. A backup failure does not fail the message.
   */
  private queueChatMedia(event: DmEvent): { queued: number; noHash: boolean } {
    const none = { queued: 0, noHash: false };
    const backup = this.deps.chatMediaBackup;
    if (!backup?.enabled || !this.chatHistory.enabled) return none;
    if (event.eventType !== "MessageCreate" || !event.conversationId || !event.id) return none;
    if (!event.media && !event.mediaFiles?.length) return none;
    try {
      const keys = [event.id, event.sequenceId, ...(event.aliasIds ?? [])].filter(
        (key): key is string => Boolean(key && !key.startsWith("cipher:")),
      );
      const messageId = this.chatHistory.canonicalMessageId(event.conversationId, keys) ?? event.id;
      const files = event.mediaFiles ?? [];
      if (files.length === 0) {
        const inserted = this.chatHistory.markMediaNoHash({
          conversationId: event.conversationId,
          messageId,
          kind: event.media ?? "file",
          messageTs: event.createdAt,
        });
        return { queued: 0, noHash: inserted };
      }
      let queued = 0;
      for (const file of files) {
        const state = this.chatHistory.mediaStatus(event.conversationId, messageId, file.index);
        if (state === "none" || state === "no_hash" || state === "unavailable") queued += 1;
      }
      backup.note({
        conversationId: event.conversationId,
        messageId,
        createdAt: event.createdAt,
        files,
      });
      return { queued, noHash: false };
    } catch {
      log.warn("Chat media backup could not queue a message");
      return none;
    }
  }

  /**
   * Copy the sequence id history just stored onto every id this message is
   * known by. A later events-list copy can replace a decrypted sequence, and
   * command cleanup reads that row instead of the id frozen at schedule time.
   */
  private syncChatSequenceIndex(event: DmEvent): void {
    if (!event.id || !event.conversationId) return;
    const found = this.chatHistory.lookupSequence(event.conversationId, event.id);
    const sequenceId = found?.sequenceId || event.sequenceId;
    const rawSequenceId = found?.rawSequenceId || event.rawSequenceId;
    if (!sequenceId && !rawSequenceId) return;
    const ids = new Set<string>([event.id]);
    if (found?.messageId) ids.add(found.messageId);
    for (const alias of event.aliasIds ?? []) {
      if (!alias.startsWith("cipher:")) ids.add(alias);
    }
    for (const id of ids) {
      this.store.rememberChatMessage(
        id,
        event.conversationId,
        sequenceId || rawSequenceId,
        event.createdAt,
        rawSequenceId,
      );
    }
  }

  /** `!purge` keeps the text and only stamps rows X actually deleted. */
  private stampPurged(conversationId: string, targets: readonly DmEvent[]): void {
    this.stampDeleted(conversationId, targets, "purge");
  }

  /**
   * Mark local history after X accepted a delete. The message row and the
   * chat_message_index row stay. Only `deleted_in_x_at` / `deleted_by` change.
   */
  private stampDeleted(
    conversationId: string,
    targets: readonly { id?: string; sequenceId?: string; aliasIds?: string[] }[],
    deletedBy: "purge" | "mute" | "cleanup",
  ): void {
    if (targets.length === 0) return;
    const keys: string[] = [];
    for (const target of targets) {
      if (target.id) keys.push(target.id);
      if (target.sequenceId) keys.push(target.sequenceId);
      for (const alias of target.aliasIds ?? []) {
        if (!alias.startsWith("cipher:")) keys.push(alias);
      }
    }
    this.purgeMemory.forget(conversationId, keys);
    if (!isChatGroupId(conversationId)) return;
    this.chatHistory.markDeleted(conversationId, keys, deletedBy, new Date().toISOString());
  }

  /** Record a message this account just sent so a later `!purge` can delete it. */
  private rememberBotOutbound(
    conversationId: string,
    sent: SendMessageResult,
    detail: { text: string; media?: string },
  ): void {
    const id = sent.dmEventId?.trim();
    const conversation = (sent.dmConversationId || conversationId).trim();
    if (!id || !conversation || !isGroupConversation(conversation)) return;
    const sequenceId = sent.sequenceId?.trim();
    const createdAt = new Date().toISOString();
    const outbound: DmEvent = {
      id,
      eventType: "MessageCreate",
      conversationId: conversation,
      senderId: this.config.botUserId,
      sender: {
        id: this.config.botUserId,
        ...(this.config.botUsername ? { username: this.config.botUsername } : {}),
      },
      createdAt,
      text: detail.text,
      participantIds: [],
      participants: [],
      mentions: [],
      ...(detail.media ? { media: detail.media } : {}),
      ...(sequenceId ? { sequenceId } : {}),
    };
    this.recordChatHistory(outbound);
    this.rememberMessageAuthors(outbound, this.config.botUserId);
    this.purgeMemory.remember({
      id,
      eventType: "MessageCreate",
      conversationId: conversation,
      senderId: this.config.botUserId,
      createdAt,
      participantIds: [],
      participants: [],
      mentions: [],
      ...(sequenceId ? { sequenceId } : {}),
    });
    if (sequenceId && isChatGroupId(conversation)) {
      this.store.rememberChatMessage(id, conversation, sequenceId, createdAt);
    }
  }

  /**
   * Learn a sequence id for a message this account already sent.
   * The send response and Activity `chat.sent` both call this.
   * The row stays keyed by the client message id when that row exists.
   */
  noteOutboundSequence(input: {
    conversationId: string;
    sequenceId: string;
    ids: readonly string[];
    senderId?: string;
    createdAt?: string;
  }): void {
    const conversationId = input.conversationId.trim();
    const sequenceId = input.sequenceId.trim();
    if (!conversationId || !sequenceId || !isGroupConversation(conversationId)) return;
    this.purgeMemory.attachSequence({
      conversationId,
      sequenceId,
      ids: input.ids,
      ...(input.senderId ? { senderId: input.senderId } : {}),
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    });
    this.chatHistory.attachSequence(conversationId, input.ids, sequenceId);
    if (!isChatGroupId(conversationId)) return;
    for (const id of input.ids) {
      const trimmed = id.trim();
      if (!trimmed) continue;
      this.store.rememberChatMessage(trimmed, conversationId, sequenceId, input.createdAt);
    }
  }

  /** Newest live MessageCreate rows from memory, excluding the `!purge` line. */
  private memoryPurgeTargets(
    conversationId: string,
    count: number,
    exclude: { id: string; sequenceId?: string; skip?: ReadonlySet<string> },
  ): DmEvent[] {
    const seen = new Set<string>();
    if (exclude.id) seen.add(exclude.id);
    if (exclude.sequenceId) seen.add(`seq:${conversationId}:${exclude.sequenceId}`);
    for (const key of exclude.skip ?? []) seen.add(key);
    const selected: DmEvent[] = [];
    for (const candidate of newestFirst([...this.purgeMemory.list(conversationId)])) {
      if (this.purgeTargetSkipped(conversationId, candidate, exclude, seen)) continue;
      for (const key of eventReplayKeys(candidate)) seen.add(key);
      selected.push(candidate);
      if (selected.length >= count) break;
    }
    return selected;
  }

  /** True when this row must not count toward `!purge` N. */
  private purgeTargetSkipped(
    conversationId: string,
    candidate: DmEvent,
    exclude: { id: string; sequenceId?: string; skip?: ReadonlySet<string> },
    seen: ReadonlySet<string>,
  ): boolean {
    if (candidate.eventType !== "MessageCreate" || !candidate.id) return true;
    if (candidate.id === exclude.id) return true;
    if (exclude.sequenceId && candidate.sequenceId === exclude.sequenceId) return true;
    const keys = eventReplayKeys(candidate);
    if (keys.some((key) => seen.has(key) || exclude.skip?.has(key))) return true;
    if (this.chatHistory.isDeletedInX(conversationId, keys)) return true;
    return false;
  }

  /**
   * Current sequence ids for a delete. History and the message index win over
   * a sequence captured when a command was scheduled.
   */
  private resolveDeleteIds(
    eventId: string,
    conversationId: string | undefined,
    fallback?: { sequenceId?: string; rawSequenceId?: string },
  ): { sequenceId?: string; rawSequenceId?: string } {
    const history =
      conversationId && eventId ? this.chatHistory.lookupSequence(conversationId, eventId) : undefined;
    const indexed = eventId ? this.store.lookupChatMessage(eventId) : undefined;
    const sequenceId = history?.sequenceId || indexed?.sequenceId || fallback?.sequenceId;
    const rawSequenceId = history?.rawSequenceId || indexed?.rawSequenceId || fallback?.rawSequenceId;
    return {
      ...(sequenceId ? { sequenceId } : {}),
      ...(rawSequenceId ? { rawSequenceId } : {}),
    };
  }

  /** Soft-mute bookkeeping. Does not delete messages that are already in the chat. */
  private noteMute(
    conversationId: string,
    actorId: string,
    targetId: string,
    untilMs: number,
    reason: string,
  ): void {
    const minutes = Math.max(1, Math.round((untilMs - Date.now()) / 60_000));
    this.recordAudit({
      conversationId,
      actorId,
      targetId,
      action: "mute",
      ok: true,
      detail: `${minutes} min ${reason}`,
    });
  }

  private recordAudit(entry: {
    conversationId: string;
    actorId: string;
    targetId?: string;
    action: string;
    detail?: string;
    ok: boolean;
  }): void {
    if (!entry.conversationId || !entry.actorId) return;
    const detail = entry.detail && entry.detail.length > 500 ? `${entry.detail.slice(0, 497)}...` : entry.detail;
    this.store.recordAudit({
      createdAt: new Date().toISOString(),
      conversationId: entry.conversationId,
      actorId: entry.actorId,
      ...(entry.targetId ? { targetId: entry.targetId } : {}),
      action: entry.action,
      ...(detail ? { detail } : {}),
      ok: entry.ok,
    });
  }

  /**
   * A muted non-admin's new message, including a bang command, is ignored and
   * deleted now. Admins are not passed here. Messages sent before the mute stay.
   */
  private async suppressMutedSender(
    event: DmEvent,
    actions: EngineActions,
    settings: ResolvedConversationConfig,
  ): Promise<void> {
    actions.muted = true;
    if (!settings.attemptDeleteOnMute) return;
    const ids = this.resolveDeleteIds(event.id, event.conversationId, {
      sequenceId: event.sequenceId,
      rawSequenceId: event.rawSequenceId,
    });
    const chatDeleteReady =
      !isChatGroupId(event.conversationId) || Boolean(ids.sequenceId || ids.rawSequenceId);
    if (chatDeleteReady && !this.allowDestructiveDelete(event.id, event.conversationId, "mute")) {
      return;
    }
    const result = await this.tryDelete(event.id, actions, {
      conversationId: event.conversationId,
      ...(ids.sequenceId ? { sequenceId: ids.sequenceId } : {}),
      ...(ids.rawSequenceId ? { rawSequenceId: ids.rawSequenceId } : {}),
    });
    if (result.deleted) {
      this.markMuteDeleted(event);
      this.stampDeleted(
        event.conversationId,
        [{ id: event.id, sequenceId: result.sequenceId ?? ids.sequenceId, aliasIds: event.aliasIds }],
        "mute",
      );
    } else if (isNotAMemberError(result.error)) {
      this.noteBotLeft(event.conversationId);
    }
    this.recordAudit({
      conversationId: event.conversationId,
      actorId: this.config.botUserId,
      ...(event.senderId ? { targetId: event.senderId } : {}),
      action: "delete-on-mute",
      ok: result.deleted,
      detail: deleteAuditDetail(event.id, result.sequenceId ?? ids.sequenceId ?? ids.rawSequenceId, result),
    });
  }

  /**
   * Skip live posts, replies, mute deletes, and command cleanup for events
   * older than the configured window. Missing timestamps are treated as live.
   * Tests that omit the poll age fields leave this guard off.
   */
  private isStaleLiveEvent(event: DmEvent, nowMs: number): boolean {
    const maxAge = this.pollNumber("live_event_max_age_ms");
    const skew = this.pollNumber("live_event_start_skew_ms");
    if (maxAge === undefined && skew === undefined) return false;
    if (!event.createdAt) return false;
    const created = Date.parse(event.createdAt);
    if (!Number.isFinite(created)) return false;
    const age = nowMs - created;
    if (maxAge !== undefined && maxAge > 0 && age > maxAge) return true;
    if (skew !== undefined && created < this.startedAtMs - skew) {
      // Keep the max-age catch-up window after a restart. The start cutoff
      // stands alone only when the age-vs-now check is off.
      if (maxAge === undefined || maxAge === 0) return true;
    }
    return false;
  }

  private pollNumber(
    key:
      | "live_event_max_age_ms"
      | "live_event_start_skew_ms"
      | "max_destructive_deletes"
      | "max_destructive_deletes_process"
      | "destructive_delete_window_ms",
  ): number | undefined {
    const value = this.config.defaults.poll[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
    return Math.floor(value);
  }

  /**
   * Per-chat budget for mute suppression and command cleanup, plus a higher
   * process ceiling so a replay cannot fire hundreds of deletes. Admin !purge
   * is separate. A full chat window does not spend another chat's budget.
   */
  private allowDestructiveDelete(
    eventId: string,
    conversationId: string,
    reason: "mute" | "cleanup",
  ): boolean {
    const chatCap = this.pollNumber("max_destructive_deletes") ?? 20;
    const processCap = this.pollNumber("max_destructive_deletes_process") ?? 60;
    const windowMs = this.pollNumber("destructive_delete_window_ms") ?? 60_000;
    if (chatCap <= 0 && processCap <= 0) return true;
    const now = Date.now();
    const chatKey = conversationId || "_";
    const chatTimes = (this.destructiveDeleteTimesByChat.get(chatKey) ?? []).filter(
      (at) => now - at < windowMs,
    );
    this.destructiveDeleteTimes = this.destructiveDeleteTimes.filter((at) => now - at < windowMs);
    const chatFull = chatCap > 0 && chatTimes.length >= chatCap;
    const processFull = processCap > 0 && this.destructiveDeleteTimes.length >= processCap;
    if (chatFull || processFull) {
      if (!this.destructiveDeleteCapLogged) {
        this.destructiveDeleteCapLogged = true;
        log.warn(
          `Destructive delete cap reached (chat ${chatCap}, process ${processCap} per ${windowMs}ms); skipping further mute and command-cleanup deletes.`,
        );
      }
      log.warn(`Skipped ${reason} delete of ${eventId}: destructive delete cap reached.`);
      this.destructiveDeleteTimesByChat.set(chatKey, chatTimes);
      return false;
    }
    this.destructiveDeleteCapLogged = false;
    chatTimes.push(now);
    this.destructiveDeleteTimesByChat.set(chatKey, chatTimes);
    this.destructiveDeleteTimes.push(now);
    return true;
  }

  private async tryDelete(
    eventId: string,
    actions: EngineActions,
    hint?: { conversationId?: string; sequenceId?: string; rawSequenceId?: string },
  ): Promise<DeleteResult> {
    const result = await this.client.deleteEvent(eventId, hint);
    if (result.deleted) {
      actions.deletes.push(eventId);
      return result;
    }
    const where =
      hint?.conversationId && isChatGroupId(hint.conversationId) ? "Chat message" : "DM event";
    log.warn(
      `Could not delete ${where} ${eventId}. ${result.error ?? "X refused the delete."}`,
    );
    if (hint?.conversationId && isNotAMemberError(result.error)) this.noteBotLeft(hint.conversationId);
    return result;
  }

  /**
   * A later delivery of a muted sender's message (poll after Activity, or an
   * edit/reaction) is deleted once. A successful delete is not repeated.
   */
  private async retryMutedDelete(
    event: DmEvent,
    actions: EngineActions,
    nowMs: number,
  ): Promise<boolean> {
    if (event.eventType !== "MessageCreate" && event.eventType !== "MessageEdit" && event.eventType !== "ReactionAdd") {
      return false;
    }
    const senderId = event.senderId;
    if (!event.conversationId || !senderId || !isGroupConversation(event.conversationId)) return false;
    if (!this.chatMayAct(event.conversationId)) return false;
    const settings = this.conversationConfig(event.conversationId);
    const senderIsAdmin = isAdmin(
      senderId,
      this.config.ownerId,
      this.config.globalAdminIds,
      this.store.listConversationAdmins(event.conversationId),
    );
    if (senderIsAdmin || !this.store.isMuted(event.conversationId, senderId, nowMs)) return false;
    if (this.wasMuteDeleted(event)) {
      actions.muted = true;
      return true;
    }
    await this.suppressMutedSender(event, actions, settings);
    return true;
  }

  private wasMuteDeleted(event: DmEvent): boolean {
    return eventReplayKeys(event).some((key) => this.muteDeletedKeys.has(key));
  }

  private markMuteDeleted(event: DmEvent): void {
    for (const key of eventReplayKeys(event)) this.muteDeletedKeys.add(key);
  }

  /** Stop command-cleanup deletes in a Chat group this account has left. */
  private noteBotLeft(conversationId: string): void {
    if (!conversationId || !isChatGroupId(conversationId)) return;
    const first = !this.leftChatIds.has(conversationId);
    this.leftChatIds.add(conversationId);
    if (first) {
      log.info(`Bot is not a member of ${conversationId}; command cleanup will not delete there.`);
    }
    this.cancelCommandCleanup(conversationId);
  }

  private cancelCommandCleanup(conversationId: string): void {
    for (const [timer, id] of this.commandCleanupTimers) {
      if (id !== conversationId) continue;
      clearTimeout(timer);
      this.commandCleanupTimers.delete(timer);
    }
  }

  /**
   * Moderation gets a short explanation plus five softer prompts.
   * Other Imagine failures that will not produce an image get the generic line.
   */
  private async replyImagineFailure(
    conversationId: string,
    prompt: string,
    error: unknown,
    actions: EngineActions,
  ): Promise<void> {
    if (isImagineModerationError(error)) {
      const suggestions = await suggestSofterImaginePrompts(prompt, this.suggestionComplete(conversationId));
      await this.reply(conversationId, formatImagineModerationReply(suggestions), actions);
      return;
    }
    const userMessage = error instanceof ImagineError ? error.userMessage : IMAGINE_FAILED_MESSAGE;
    await this.reply(conversationId, userMessage, actions);
  }

  /** Chat model for softer prompts. Skipped when this conversation has the LLM turned off. */
  private suggestionComplete(
    conversationId: string,
  ): ((messages: ChatMessage[]) => Promise<string>) | undefined {
    if (!this.llmClient) return undefined;
    if (!this.conversationConfig(conversationId).llmEnabled) return undefined;
    return (messages) => this.llmClient!.complete(messages);
  }

  /**
   * Every public bang on the !help list, including !help, plus admin bangs,
   * `!auth`, and unknown bangs. After the delay, delete only that member's
   * command message when the API allows. Help text, media, games, !ask
   * answers, roasts, and other bot replies stay in the chat.
   * The timer is in-process: a restart before it fires leaves the bang up.
   * `@mention` wakes, welcomes, and leaves are not bang commands.
   * `sequenceId` on the timer is only a fallback. The delete reads the current
   * id from history and `chat_message_index` when the timer fires.
   */
  private async runCommandCleanup(event: DmEvent, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } finally {
      this.scheduleCommandCleanup({
        eventId: event.id,
        conversationId: event.conversationId,
        sequenceId: event.sequenceId,
      });
    }
  }

  private scheduleCommandCleanup(target: CommandCleanupTarget): void {
    if (!target.eventId) return;
    if (target.conversationId && this.leftChatIds.has(target.conversationId)) return;
    const delay = this.deps.commandCleanupMs ?? COMMAND_CLEANUP_MS;
    const timer = setTimeout(() => {
      this.commandCleanupTimers.delete(timer);
      void this.deleteCommandClutter(target).catch((error: unknown) => {
        log.warn("Command cleanup failed", error);
      });
    }, delay);
    timer.unref?.();
    this.commandCleanupTimers.set(timer, target.conversationId);
  }

  /**
   * Deletes the member's command only. Never the bot's reply.
   * Chat delete lists that one sequence id. The reply is a separate message
   * (`encryptReply` snapshots the parent into `replying_to_preview`), so
   * removing the command leaves the reply text, media, and @mention in place.
   * The quote strip can show the command as deleted.
   */
  private async deleteCommandClutter(target: CommandCleanupTarget): Promise<void> {
    const actions: EngineActions = {
      replies: [],
      deletes: [],
      notifies: [],
      muted: false,
      warned: false,
      llm: false,
    };
    const indexed = this.store.lookupChatMessage(target.eventId);
    const conversationId = target.conversationId || indexed?.conversationId;
    if (!conversationId || !isChatGroupId(conversationId)) {
      log.info(
        `Skipping auto-delete of command ${target.eventId}: classic DMs only delete messages this account sent.`,
      );
      return;
    }
    if (this.leftChatIds.has(conversationId)) {
      log.info(`Skipping auto-delete of command ${target.eventId}: bot is not a member of ${conversationId}.`);
      return;
    }
    if (this.chatHistory.isDeletedInX(conversationId, [target.eventId, target.sequenceId ?? ""])) {
      log.info(`Skipping auto-delete of command ${target.eventId}: already deleted in ${conversationId}.`);
      return;
    }
    const resolved = this.resolveDeleteIds(target.eventId, conversationId, {
      sequenceId: target.sequenceId,
    });
    if (!resolved.sequenceId && !resolved.rawSequenceId) {
      log.info(
        `Skipping auto-delete of command ${target.eventId} in ${conversationId}: no Chat sequence id.`,
      );
      this.recordAudit({
        conversationId,
        actorId: this.config.botUserId,
        action: "command-cleanup-delete",
        ok: false,
        detail: `event ${target.eventId} no sequence id`,
      });
      return;
    }
    if (!this.allowDestructiveDelete(target.eventId, conversationId, "cleanup")) return;
    const sequenceId = resolved.sequenceId || resolved.rawSequenceId || "";
    const result = await this.tryDelete(target.eventId, actions, {
      conversationId,
      sequenceId,
      ...(resolved.rawSequenceId ? { rawSequenceId: resolved.rawSequenceId } : {}),
    });
    if (result.deleted) {
      this.stampDeleted(
        conversationId,
        [{ id: target.eventId, sequenceId: result.sequenceId ?? sequenceId }],
        "cleanup",
      );
    }
    this.recordAudit({
      conversationId,
      actorId: this.config.botUserId,
      action: "command-cleanup-delete",
      ok: result.deleted,
      detail: deleteAuditDetail(target.eventId, result.sequenceId ?? sequenceId, result),
    });
  }

  private featureRequestKey(conversationId: string, userId: string): string {
    return `${conversationId}\n${userId}`;
  }

  private featureRequestMaxQuestions(): number {
    const configured = this.deps.featureRequest?.maxQuestions;
    if (configured === undefined || !Number.isInteger(configured) || configured < 1) {
      return FEATURE_REQUEST_MAX_QUESTIONS;
    }
    return Math.min(configured, FEATURE_REQUEST_MAX_QUESTIONS);
  }

  private featureRequestTimeoutMs(): number {
    const configured = this.deps.featureRequest?.timeoutMs;
    if (configured === undefined || !Number.isFinite(configured) || configured < 0) {
      return FEATURE_REQUEST_TIMEOUT_MS;
    }
    return configured;
  }

  private clearFeatureRequestTimer(key: string): void {
    const timer = this.featureRequestTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.featureRequestTimers.delete(key);
  }

  private armFeatureRequestTimer(key: string): void {
    this.clearFeatureRequestTimer(key);
    const session = this.featureRequests.get(key);
    if (!session || session.closing) return;
    const timer = setTimeout(() => {
      this.featureRequestTimers.delete(key);
      void this.onFeatureRequestTimeout(key);
    }, this.featureRequestTimeoutMs());
    timer.unref?.();
    this.featureRequestTimers.set(key, timer);
  }

  private rememberFeatureRequest(session: FeatureRequestSession): void {
    const key = this.featureRequestKey(session.conversationId, session.requester.id);
    const previous = this.featureRequests.get(key);
    if (previous && previous !== session) previous.closing = true;
    this.featureRequests.set(key, session);
    this.armFeatureRequestTimer(key);
  }

  private dropFeatureRequest(session: FeatureRequestSession): boolean {
    if (session.closing) return false;
    session.closing = true;
    const key = this.featureRequestKey(session.conversationId, session.requester.id);
    if (this.featureRequests.get(key) === session) this.featureRequests.delete(key);
    this.clearFeatureRequestTimer(key);
    return true;
  }

  private newFeatureSession(event: DmEvent, nowMs: number): FeatureRequestSession {
    const senderId = event.senderId!;
    return {
      conversationId: event.conversationId,
      requester: {
        id: senderId,
        ...(event.sender?.username ? { username: event.sender.username } : {}),
        ...(event.sender?.name ? { displayName: event.sender.name } : {}),
      },
      replyEvent: event,
      idea: "",
      questionsAsked: 0,
      transcript: [],
      lastActivityMs: nowMs,
      closing: false,
      busy: false,
    };
  }

  private async onFeatureRequestTimeout(key: string): Promise<void> {
    const session = this.featureRequests.get(key);
    if (!session || session.closing) return;
    if (session.busy) {
      this.armFeatureRequestTimer(key);
      return;
    }
    const actions: EngineActions = {
      replies: [],
      deletes: [],
      notifies: [],
      muted: false,
      warned: false,
      llm: false,
    };
    try {
      await commandContext.run(session.replyEvent, () =>
        this.finishFeatureRequest(session, true, actions, Date.now()),
      );
    } catch (error) {
      log.warn(`Feature request timeout failed conversation=${session.conversationId}`, error);
    }
  }

  private async expireFeatureRequests(
    event: DmEvent,
    nowMs: number,
    actions: EngineActions,
  ): Promise<void> {
    const timeout = this.featureRequestTimeoutMs();
    const skipKey = event.senderId
      ? this.featureRequestKey(event.conversationId, event.senderId)
      : undefined;
    const due: FeatureRequestSession[] = [];
    for (const [key, session] of this.featureRequests) {
      if (session.closing || session.busy || key === skipKey) continue;
      if (nowMs - session.lastActivityMs >= timeout) due.push(session);
    }
    for (const session of due) {
      await commandContext.run(session.replyEvent, () =>
        this.finishFeatureRequest(session, true, actions, nowMs),
      );
    }
  }

  private async handleFeatureRequest(
    event: DmEvent,
    idea: string | undefined,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const read = readRequestReply(idea ?? "");
    const session = this.newFeatureSession(event, nowMs);
    if (read.detail) {
      session.idea = read.detail;
      session.transcript.push({ role: "user", text: read.detail });
    }
    this.rememberFeatureRequest(session);
    await this.finishFeatureRequest(session, read.skip && Boolean(read.detail), actions, nowMs);
  }

  private async continueFeatureRequest(
    event: DmEvent,
    actions: EngineActions,
    nowMs: number,
  ): Promise<boolean> {
    const text = event.text?.trim();
    const senderId = event.senderId;
    if (!text || !senderId) return false;
    if (parseCommand(text) || parseUnknownBang(text)) return false;
    const session = this.featureRequests.get(this.featureRequestKey(event.conversationId, senderId));
    if (!session || session.closing || session.busy) return false;
    const read = readRequestReply(text);
    session.replyEvent = event;
    session.lastActivityMs = nowMs;
    session.transcript.push({ role: "user", text });
    if (read.detail && !session.idea) session.idea = read.detail;
    else if (!read.skip && !session.idea) session.idea = text;
    this.armFeatureRequestTimer(this.featureRequestKey(event.conversationId, senderId));
    await this.finishFeatureRequest(session, read.skip, actions, nowMs);
    return true;
  }

  private async finishFeatureRequest(
    session: FeatureRequestSession,
    force: boolean,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    if (session.closing || session.busy) return;
    session.busy = true;
    try {
      await this.advanceFeatureRequest(session, force, actions, nowMs);
    } finally {
      session.busy = false;
    }
  }

  private async advanceFeatureRequest(
    session: FeatureRequestSession,
    force: boolean,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const settings = this.conversationConfig(session.conversationId);
    const maxQuestions = this.featureRequestMaxQuestions();
    const substantive = substantiveRequestText(session.transcript);
    const mustFinalize = force || session.questionsAsked >= maxQuestions;

    if (!substantive) {
      if (mustFinalize) {
        this.dropFeatureRequest(session);
        await this.reply(
          session.conversationId,
          "Send `!request <idea>` when you know what you want.",
          actions,
        );
        return;
      }
      await this.askFeatureRequestQuestion(
        session,
        cannedFeatureQuestion(session.questionsAsked, false),
        actions,
        nowMs,
      );
      return;
    }

    const model = settings.llmEnabled ? this.llmClient : undefined;
    if (!model) {
      if (!mustFinalize && session.questionsAsked < 1) {
        await this.askFeatureRequestQuestion(
          session,
          cannedFeatureQuestion(session.questionsAsked, true),
          actions,
          nowMs,
        );
        return;
      }
      await this.fileFeatureRequest(
        session,
        fallbackFeatureFiling(session.transcript),
        actions,
        nowMs,
      );
      return;
    }

    const uses = this.store.recordLlmUse(
      session.conversationId,
      session.requester.id,
      nowMs,
      settings.llmRateLimitWindowMs,
    );
    if (uses > settings.llmRateLimitPerUser) {
      await this.fileFeatureRequest(
        session,
        fallbackFeatureFiling(session.transcript),
        actions,
        nowMs,
      );
      return;
    }

    let raw: string;
    try {
      raw = await model.complete(
        buildFeatureRequestMessages({
          transcript: session.transcript,
          questionsAsked: session.questionsAsked,
          maxQuestions,
          mustFinalize,
        }),
      );
    } catch (error) {
      log.warn(`Feature request LLM failed conversation=${session.conversationId}`, error);
      if (!session.closing) {
        await this.fileFeatureRequest(
          session,
          fallbackFeatureFiling(session.transcript),
          actions,
          nowMs,
        );
      }
      return;
    }

    if (session.closing) return;
    actions.llm = true;
    const decision = parseFeatureRequestModel(raw);
    if (!mustFinalize && decision?.action === "ask" && session.questionsAsked < maxQuestions) {
      await this.askFeatureRequestQuestion(session, decision.question, actions, nowMs);
      return;
    }
    const filing: FeatureRequestFiling =
      decision?.action === "finalize" ? decision : fallbackFeatureFiling(session.transcript);
    await this.fileFeatureRequest(session, filing, actions, nowMs);
  }

  private async askFeatureRequestQuestion(
    session: FeatureRequestSession,
    question: string,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    if (session.closing) return;
    const text = question.trim();
    if (!text) return;
    session.questionsAsked += 1;
    session.transcript.push({ role: "bot", text });
    session.lastActivityMs = nowMs;
    this.armFeatureRequestTimer(
      this.featureRequestKey(session.conversationId, session.requester.id),
    );
    await this.reply(session.conversationId, text, actions);
  }

  private async fileFeatureRequest(
    session: FeatureRequestSession,
    filing: FeatureRequestFiling,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    if (!this.dropFeatureRequest(session)) return;
    const safety = await this.reviewFeatureRequestSafety(session, filing, actions, nowMs);
    const timestamp = new Date(nowMs).toISOString();
    const payload = buildFeatureRequestPayload({
      filing,
      requester: session.requester,
      conversationId: session.conversationId,
      clarification: session.transcript,
      safety,
      timestamp,
    });
    this.store.addFeatureRequest(
      session.conversationId,
      session.requester.id,
      JSON.stringify(payload),
      timestamp,
    );
    const saved = await this.saveFeatureRequestFile(payload);
    const options = this.deps.featureRequest;
    const webhook = await deliverFeatureRequest({
      webhookUrl: options?.webhookUrl,
      webhookSecret: options?.webhookSecret,
      payload,
      fetchImpl: options?.fetchImpl,
    });
    let text = featureRequestConfirmation({
      summary: payload.summary,
      mvpScope: payload.mvp_scope,
      saved,
      webhook,
    });
    if (webhook !== "webhook") {
      const delivered = await this.dmFeatureRequestOwner(payload);
      if (!delivered && !saved) text += " I couldn't DM the owner.";
    }
    await this.reply(session.conversationId, text, actions);
  }

  /** Required notify. Chief of Staff polls this folder on the live box. */
  private async saveFeatureRequestFile(payload: FeatureRequestPayload): Promise<boolean> {
    const directory = this.deps.featureRequest?.pendingDir ?? defaultFeatureRequestPendingDir();
    try {
      const filePath = await writeFeatureRequestFile({ directory, payload });
      log.info(`Feature request saved conversation=${payload.conversationId} file=${filePath}`);
      return true;
    } catch (error) {
      log.warn(`Feature request file failed conversation=${payload.conversationId}`, error);
      return false;
    }
  }

  /**
   * Safety review runs after the MVP is chosen and before the pending file,
   * optional webhook, or owner DM. A missing or broken model still files the
   * request, with risk `unknown`. This call is not skipped when the per-user
   * ask budget is already spent.
   */
  private async reviewFeatureRequestSafety(
    session: FeatureRequestSession,
    filing: FeatureRequestFiling,
    actions: EngineActions,
    nowMs: number,
  ): Promise<FeatureRequestSafety> {
    const settings = this.conversationConfig(session.conversationId);
    const model = settings.llmEnabled ? this.llmClient : undefined;
    if (!model) {
      return unknownFeatureSafety("No language model was available to review this request.");
    }
    this.store.recordLlmUse(
      session.conversationId,
      session.requester.id,
      nowMs,
      settings.llmRateLimitWindowMs,
    );
    try {
      const raw = await model.complete(
        buildFeatureRequestSafetyMessages({
          filing,
          transcript: session.transcript,
        }),
      );
      actions.llm = true;
      return parseFeatureRequestSafety(raw);
    } catch (error) {
      log.warn(`Feature request safety review failed conversation=${session.conversationId}`, error);
      return unknownFeatureSafety("The safety review failed.");
    }
  }

  private async dmFeatureRequestOwner(payload: FeatureRequestPayload): Promise<boolean> {
    const ownerId = this.config.ownerId;
    if (!ownerId || ownerId === this.config.botUserId) return false;
    try {
      await this.client.sendDirectMessage(ownerId, featureRequestOwnerDm(payload));
      return true;
    } catch (error) {
      log.warn("Feature request owner DM failed", error);
      return false;
    }
  }

  private async reply(conversationId: string, text: string, actions: EngineActions): Promise<void> {
    await this.sendReply(conversationId, text, actions);
  }

  private async sendReply(
    conversationId: string,
    text: string,
    actions: EngineActions,
  ): Promise<SendMessageResult | undefined> {
    const addressed = await this.addressText(asChatCopy(text));
    const sent = await this.client.sendMessage(conversationId, addressed.text, addressed.caption);
    actions.replies.push(addressed.text);
    return sent;
  }

  private async handleGrowCommand(
    event: DmEvent,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const senderId = event.senderId;
    if (!senderId) return;
    await this.reply(
      event.conversationId,
      playGrow(this.store, {
        conversationId: event.conversationId,
        userId: senderId,
        label: await this.diceRoller(event),
        nowMs,
        rng: () => this.nextRandom(),
        settings: loadGrowSettings(),
      }).text,
      actions,
    );
  }

  private async handlePvpCommand(
    event: DmEvent,
    args: string | undefined,
    actions: EngineActions,
    nowMs: number,
  ): Promise<void> {
    const senderId = event.senderId;
    if (!senderId) return;
    const outcome = playPvp(this.store, {
      conversationId: event.conversationId,
      userId: senderId,
      label: await this.diceRoller(event),
      args: args ?? "",
      replyToChallenge: this.replyTargetsOpenFight(event),
      nowMs,
      rng: () => this.nextRandom(),
      settings: loadGrowSettings(),
    });
    const sent = await this.sendReply(event.conversationId, outcome.text, actions);
    if (outcome.trackFight && sent?.dmEventId) {
      this.store.attachGrowFightMessage(event.conversationId, sent.dmEventId);
    }
  }

  /** A reply to this chat's open fight, or to the bot while that fight is up. */
  private replyTargetsOpenFight(event: DmEvent): boolean {
    const fight = this.store.getGrowFight(event.conversationId);
    if (!fight) return false;
    const reply = event.replyTo;
    if (fight.messageId && (reply?.eventId === fight.messageId || reply?.sequenceId === fight.messageId)) {
      return true;
    }
    return event.replyToSenderId === this.config.botUserId;
  }

  private async notifyAdmins(
    conversationId: string,
    text: string,
    actions: EngineActions,
  ): Promise<void> {
    const clean = asChatCopy(text);
    actions.notifies.push(clean);
    const recipients = new Set<string>([
      this.config.ownerId,
      ...this.config.globalAdminIds,
    ]);
    for (const userId of recipients) {
      if (!userId || userId === this.config.botUserId) continue;
      try {
        await this.client.sendDirectMessage(userId, `[x-combot] ${clean}`);
      } catch (error) {
        log.warn(`Failed to notify admin ${userId}`, error);
        await this.reply(conversationId, clean, actions);
      }
    }
  }
}

/** History page size for `!purge`. Matches the DM and Chat events list cap. */
const PURGE_PAGE_SIZE = 100;
/**
 * Safety cap on history pages for one `!purge`. Each page is 100 events.
 * Already-deleted rows do not count toward N, so the walk continues until N
 * live messages are deleted or the next token runs out, whichever is first.
 */
const PURGE_MAX_PAGES = 25;
/**
 * One history retry waits at most this long. A larger Retry-After skips the
 * wait and falls back, so a multi-hour backoff cannot sit inside `!purge`.
 */
export const PURGE_HISTORY_RETRY_CAP_MS = 15 * 60 * 1000;

interface PurgeTargetList {
  targets: DmEvent[];
  /** History was rate-limited and every target came from the in-memory window. */
  fromMemoryOnly?: boolean;
  /** History was rate-limited and the window had nothing left to delete. */
  rateLimited?: boolean;
  retryAfterMs?: number;
  /** No further history page will yield more live messages. */
  exhausted?: boolean;
}

type PurgeHistoryRead =
  | { status: "ok"; events: DmEvent[]; exhausted: boolean }
  | { status: "rate_limited"; retryAfterMs?: number }
  | { status: "failed"; error: unknown };

/** Bang name for a casino warn. The settled hand text is not included. */
function casinoCommandName(game: CasinoGame, args: string): string {
  const rest = args.trim();
  return rest ? `${game} ${rest}` : game;
}

function purgeUsage(): string {
  return `Usage: !purge <n>. n is how many of the last messages to delete: live messages only, newest first, hard cap ${PURGE_MAX}. Already-deleted messages are skipped. The !purge line is deleted too and is not one of the n. X only deletes events this account can remove.`;
}

function formatPurgeReply(input: {
  deleted: number;
  attempted: number;
  requested: number;
  capped: boolean;
  chat: boolean;
  fromMemoryOnly?: boolean;
  missingSequence?: number;
  rejected?: number;
  permissionDenied?: boolean;
  alreadyGone?: number;
  rateLimit?: { retryAfterMs?: number; blocked: boolean };
}): string {
  const capNote = input.capped ? `Capped at ${PURGE_MAX}. ` : "";
  if (!input.chat) {
    if (input.fromMemoryOnly) {
      const base = `${capNote}Deleted ${input.deleted} of ${input.requested} from recent memory because history was rate-limited.`;
      if (input.deleted === input.attempted) return base;
      return `${base} ${classicDeleteLimit()}`;
    }
    const counts =
      input.attempted < input.requested
        ? `Deleted ${input.deleted} of ${input.attempted} recent messages (asked for ${input.requested}).`
        : `Deleted ${input.deleted} of ${input.attempted}.`;
    const gone = alreadyGoneNote(input.alreadyGone);
    if (input.deleted === input.attempted) return `${capNote}${counts}${gone}`;
    return `${capNote}${counts} ${classicDeleteLimit()}${gone}`;
  }

  const parts: string[] = [capNote + chatPurgeHead(input)];
  const missing = input.missingSequence ?? 0;
  const rejected = input.rejected ?? 0;
  if (input.rateLimit && !input.rateLimit.blocked) {
    parts.push(formatDeleteRateLimit(input.rateLimit.retryAfterMs, false));
  }
  if (missing > 0) {
    parts.push(
      `${missing} couldn't be deleted because the bot never saw their X id.`,
    );
  }
  if (rejected > 0 && input.permissionDenied) {
    parts.push(
      `${rejected} couldn't be deleted because this account can delete its own messages, and other people's messages only when it is a group admin.`,
    );
  } else if (rejected > 0) {
    parts.push(`${rejected} couldn't be deleted.`);
  }
  const gone = alreadyGoneNote(input.alreadyGone);
  if (gone) parts.push(gone.trim());
  return parts.join(" ");
}

function alreadyGoneNote(count: number | undefined): string {
  if (!count || count <= 0) return "";
  return ` ${count} already deleted, skipped.`;
}

function chatPurgeHead(input: {
  deleted: number;
  attempted: number;
  requested: number;
  fromMemoryOnly?: boolean;
  rateLimit?: { retryAfterMs?: number; blocked: boolean };
}): string {
  if (input.rateLimit?.blocked && input.deleted === 0) {
    const of = input.attempted > 0 ? input.attempted : input.requested;
    return `Deleted 0 of ${of}: ${formatDeleteRateLimit(input.rateLimit.retryAfterMs, true)}`;
  }
  if (input.fromMemoryOnly) {
    return `Deleted ${input.deleted} of ${input.requested} from recent memory because history was rate-limited.`;
  }
  if (input.attempted < input.requested) {
    return `Deleted ${input.deleted} of ${input.attempted} recent messages (asked for ${input.requested}).`;
  }
  return `Deleted ${input.deleted} of ${input.attempted}.`;
}

/** `blocked` is the "still inside the previous window" sentence. */
function formatDeleteRateLimit(retryAfterMs: number | undefined, blocked: boolean): string {
  const minutes = historyRateLimitMinutes(retryAfterMs);
  if (minutes === undefined) {
    return blocked
      ? "deletes are rate-limited for a few more min."
      : "X rate-limited deletes; try again in a few minutes.";
  }
  if (blocked) return `deletes are rate-limited for about ${minutes} more min.`;
  return `X rate-limited deletes; try again in about ${minutes} min.`;
}

function classicDeleteLimit(): string {
  return "X only lets the bot delete its own events (DELETE /2/dm_events/:id).";
}

/**
 * Empty-window reply when GET history is in 429 backoff.
 * Minutes are rounded up so the note does not say to retry before the window lifts.
 * `retryAfterMs` comes from `readRetryAfterMs` (property or the live-client message).
 */
function formatHistoryRateLimitReply(retryAfterMs: number | undefined): string {
  const minutes = historyRateLimitMinutes(retryAfterMs);
  if (minutes === undefined) {
    return "X is rate-limiting history reads; try again in a few minutes.";
  }
  const unit = minutes === 1 ? "minute" : "minutes";
  return `X is rate-limiting history reads; try again in about ${minutes} ${unit}.`;
}

function historyRateLimitMinutes(retryAfterMs: number | undefined): number | undefined {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return undefined;
  }
  return Math.max(1, Math.ceil(retryAfterMs / 60_000));
}

/**
 * GET history 429 from the live client: HTTP status, or the stable
 * `Rate limited; retry after <ms>ms` message set on that error.
 */
function isHistoryRateLimited(error: unknown): boolean {
  if (chatErrorStatus(error) === 429) return true;
  const message = error instanceof Error ? error.message : "";
  return /rate limited; retry after \d+ms/i.test(message);
}

/**
 * Milliseconds to sleep before the single history retry.
 * Undefined when the API did not name a positive wait, or the wait is longer
 * than `PURGE_HISTORY_RETRY_CAP_MS`.
 */
function purgeHistoryRetryWaitMs(retryAfterMs: number | undefined): number | undefined {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return undefined;
  }
  if (retryAfterMs > PURGE_HISTORY_RETRY_CAP_MS) return undefined;
  return retryAfterMs;
}

function purgeRateLimitFallback(
  memory: DmEvent[],
  retryAfterMs: number | undefined,
): PurgeTargetList {
  if (memory.length > 0) return { targets: memory, fromMemoryOnly: true, retryAfterMs };
  return { targets: [], rateLimited: true, retryAfterMs };
}

/** Sent once, before the single history retry. */
function formatPurgeHistoryWaitReply(retryAfterMs: number): string {
  const minutes = historyRateLimitMinutes(retryAfterMs) ?? 1;
  const unit = minutes === 1 ? "minute" : "minutes";
  return `X rate-limited history; waiting ~${minutes} ${unit} then retrying once.`;
}

/**
 * Remember group sends so `!purge` can delete this account's replies.
 * Direct messages to an admin are not group history and are left alone.
 */
function trackBotOutbound(
  client: XClient,
  remember: (
    conversationId: string,
    sent: SendMessageResult,
    detail: { text: string; media?: string },
  ) => void,
): XClient {
  const track = async (
    conversationId: string,
    detail: { text: string; media?: string },
    send: () => Promise<SendMessageResult>,
  ): Promise<SendMessageResult> => {
    const sent = await send();
    try {
      remember(conversationId, sent, detail);
    } catch {
      log.warn("Could not remember an outbound message for purge");
    }
    return sent;
  };
  return {
    getMe: () => client.getMe(),
    getUserByUsername: (username) => client.getUserByUsername(username),
    getUserById: (id) => client.getUserById(id),
    listRecentPosts: (userId) => client.listRecentPosts(userId),
    listDmEvents: (params) => client.listDmEvents(params),
    listConversationDmEvents: (params) => client.listConversationDmEvents(params),
    sendMessage: (conversationId, text, caption) =>
      track(conversationId, { text }, () => client.sendMessage(conversationId, text, caption)),
    sendImage: (conversationId, image) =>
      track(conversationId, { text: image.caption?.text ?? "", media: "image" }, () =>
        client.sendImage(conversationId, image),
      ),
    sendImages: async (conversationId, images, options) => {
      const result = await client.sendImages(conversationId, images, options);
      const text = images.find((image) => image.caption?.text)?.caption?.text ?? "";
      for (const sent of result.messages) {
        try {
          remember(conversationId, sent, { text, media: "image" });
        } catch {
          log.warn("Could not remember an outbound message for purge");
        }
      }
      return result;
    },
    sendVideo: (conversationId, video) =>
      track(conversationId, { text: video.caption?.text ?? "", media: "video" }, () =>
        client.sendVideo(conversationId, video),
      ),
    sendAudio: (conversationId, audio) =>
      track(conversationId, { text: audio.caption?.text ?? "", media: "audio" }, () =>
        client.sendAudio(conversationId, audio),
      ),
    sendDirectMessage: (participantId, text) => client.sendDirectMessage(participantId, text),
    deleteEvent: (eventId, hint) => client.deleteEvent(eventId, hint),
    deleteEvents: (conversationId, targets) => client.deleteEvents(conversationId, targets),
  };
}

/** Memory rows plus history rows, newest first, one row per message, capped at `count`. */
function mergePurgeTargets(memory: DmEvent[], history: DmEvent[], count: number): DmEvent[] {
  const indexByKey = new Map<string, number>();
  const merged: DmEvent[] = [];
  for (const candidate of newestFirst([...memory, ...history])) {
    if (!candidate.id) continue;
    const keys = eventReplayKeys(candidate);
    const existing = keys.map((key) => indexByKey.get(key)).find((index) => index !== undefined);
    if (existing !== undefined) {
      const current = merged[existing];
      if (current && !current.sequenceId && candidate.sequenceId) {
        merged[existing] = {
          ...current,
          sequenceId: candidate.sequenceId,
          ...(candidate.rawSequenceId ? { rawSequenceId: candidate.rawSequenceId } : {}),
        };
      }
      continue;
    }
    if (merged.length >= count) continue;
    const index = merged.length;
    merged.push(candidate);
    for (const key of keys) indexByKey.set(key, index);
  }
  return merged;
}

/**
 * Newest message first, then older ones. Timestamp, then Chat sequence id,
 * then a numeric event id. Ties keep API order, which is already newest first.
 * A page that arrives oldest-first is still walked backward from the newest.
 */
function newestFirst(events: DmEvent[]): DmEvent[] {
  return [...events].sort(compareNewestFirst);
}

function compareNewestFirst(a: DmEvent, b: DmEvent): number {
  const byTime = compareDesc(timeMillis(a.createdAt), timeMillis(b.createdAt));
  if (byTime !== 0) return byTime;
  const bySequence = compareDesc(numericKey(a.sequenceId), numericKey(b.sequenceId));
  if (bySequence !== 0) return bySequence;
  return compareDesc(numericKey(a.id), numericKey(b.id));
}

function compareDesc(a: bigint | undefined, b: bigint | undefined): number {
  if (a === undefined || b === undefined || a === b) return 0;
  return a > b ? -1 : 1;
}

function timeMillis(value: string | undefined): bigint | undefined {
  if (!value) return undefined;
  if (/^[0-9]+$/.test(value)) return numericKey(value);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? BigInt(Math.trunc(ms)) : undefined;
}

function numericKey(value: string | undefined): bigint | undefined {
  if (!value || !/^[0-9]+$/.test(value)) return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

function emptyActions(): EngineActions {
  return { replies: [], deletes: [], notifies: [], muted: false, warned: false, llm: false };
}

function toolArg(args: unknown, key: string): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() : "";
}

/** A cap applies only when some count is positive and the window is positive. `0` is unlimited. */
/** The body already leads with this sender label, including `@bob, …`. */
function alreadyAddresses(body: string, label: string): boolean {
  if (body === label || body.startsWith(`${label} `) || body.startsWith(`${label}\n`)) return true;
  if (!body.startsWith(label)) return false;
  const next = body[label.length];
  return next !== undefined && !/^[\p{L}\p{N}_]$/u.test(next);
}

/** `@handle` covering the whole label. Display names are not a Chat mention entity. */
function handleMention(text: string): MediaCaption["mention"] | undefined {
  const match = /^@([A-Za-z0-9_]{1,15})$/.exec(text);
  const username = match?.[1];
  if (!username) return undefined;
  return { username, start: 0, end: new TextEncoder().encode(text).byteLength };
}

function boobsRateLimitActive(settings: ResolvedConversationConfig): boolean {
  const hasCap = settings.boobsRateLimitPerUser > 0 || settings.boobsRateLimitPerConversation > 0;
  return hasCap && settings.boobsRateLimitWindowMs > 0;
}

function boobsRateLimitMessage(settings: ResolvedConversationConfig, label = "!boobs"): string {
  const minutes = Math.max(1, Math.round(settings.boobsRateLimitWindowMs / 60_000));
  const parts: string[] = [];
  if (settings.boobsRateLimitPerUser > 0) {
    parts.push(`${settings.boobsRateLimitPerUser} per user`);
  }
  if (settings.boobsRateLimitPerConversation > 0) {
    parts.push(`${settings.boobsRateLimitPerConversation} per conversation`);
  }
  return `Slow down — ${label} is limited to ${parts.join(" and ")} every ${minutes} min.`;
}

export const CHAT_AUTH_OK = "Authorized. I'll moderate this chat.";
export const CHAT_AUTH_ALREADY = "This chat is already authorized.";
export const CHAT_AUTH_CLASSIC =
  "!auth is only for encrypted Chat groups. This group is already moderated.";

/**
 * Same-event key when Activity and the Chat poll decrypt one membership
 * change under different raw ids. Classic DM leaves have no sequence id and
 * rely on the event id already recorded in `processed_events`.
 * Newer rows also store `seq:` (see `eventReplayKeys`). This key stays so a
 * leave handled before that still will not be announced twice.
 */
export function leaveReplayKey(event: Pick<DmEvent, "conversationId" | "sequenceId">): string | undefined {
  if (!event.sequenceId) return undefined;
  return `leave:${event.conversationId}:${event.sequenceId}`;
}

/**
 * Ids that all mean one Chat message. Activity's delivery id, the events-list
 * id, and a stream reconnect's id are not the same string. The sequence id,
 * the decrypted message id, and the ciphertext hash are.
 * Classic DMs only have `event.id`.
 */
export function eventReplayKeys(
  event: Pick<DmEvent, "id" | "conversationId" | "sequenceId" | "aliasIds">,
): string[] {
  const keys: string[] = [];
  const push = (key: string | undefined) => {
    if (key && !keys.includes(key)) keys.push(key);
  };
  push(event.id);
  if (event.sequenceId && event.conversationId) {
    push(`seq:${event.conversationId}:${event.sequenceId}`);
  }
  for (const alias of event.aliasIds ?? []) push(alias);
  return keys;
}

/** `{username}` is the @handle when known, otherwise the display name or "someone". */
export function leaveAnnouncementText(user: XUser, template = DEFAULT_LEAVE_TEXT): string {
  return membershipText(template, user);
}

function triviaChoiceArg(choice: number): string {
  return ["a", "b", "c", "d"][choice] ?? "a";
}

/** A user we can name in chat. Numeric ids stored in username/name are ignored. */
function namedUser(user: XUser | undefined, userId: string): XUser | undefined {
  if (!user) return undefined;
  const username = user.username && !isNumericUserId(user.username) ? user.username : undefined;
  const name = user.name && !isNumericUserId(user.name) ? user.name : undefined;
  if (!username && !name) return undefined;
  return { id: user.id || userId, username, name };
}

/**
 * Welcome and leave templates. `@{username}` becomes `@handle` when we know
 * one, and the display name or "someone" when we do not — never `@<numeric id>`.
 */
function membershipText(template: string, user: XUser): string {
  const label = displayName(user);
  const handle = user.username && !isNumericUserId(user.username) ? user.username : undefined;
  const name = user.name && !isNumericUserId(user.name) ? user.name : undefined;
  const atHandle = handle ? `@${handle}` : label;
  const rewritten = template.replace(/@\{username\}/g, atHandle);
  return renderTemplate(rewritten, {
    username: handle ?? (label.startsWith("@") ? label.slice(1) : label),
    user_id: user.id,
    name: name ?? handle ?? "someone",
  }).trim();
}

function finiteSetting(
  key: "flood_max_messages" | "flood_window_ms" | "flood_mute_ms" | "warn_limit" | "auto_mute_ms",
  value: string,
  min?: number,
): ConversationSettings | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  if (min !== undefined && n < min) return undefined;
  return { [key]: n };
}

function parseSetting(key: string, value: string): ConversationSettings | undefined {
  const normalized = key.toLowerCase();
  if (!SETTING_KEYS.has(normalized)) return undefined;
  if (normalized === "welcome_enabled") {
    return { welcome_enabled: ["1", "true", "on", "yes"].includes(value.toLowerCase()) };
  }
  if (normalized === "welcome_text") return { welcome_text: value };
  if (normalized === "leave_enabled") {
    return { leave_enabled: ["1", "true", "on", "yes"].includes(value.toLowerCase()) };
  }
  if (normalized === "leave_text") return { leave_text: value };
  if (normalized === "rules") return { rules: value };
  if (normalized === "help") return { help: value };
  if (normalized === "flood_max_messages") return finiteSetting("flood_max_messages", value);
  if (normalized === "flood_window_ms") return finiteSetting("flood_window_ms", value);
  if (normalized === "flood_mute_ms") return finiteSetting("flood_mute_ms", value);
  if (normalized === "warn_limit") return finiteSetting("warn_limit", value, 1);
  if (normalized === "auto_mute_ms") return finiteSetting("auto_mute_ms", value, 0);
  if (normalized === "llm_enabled") {
    return { llm_enabled: ["1", "true", "on", "yes"].includes(value.toLowerCase()) };
  }
  if (normalized === "llm_allow") {
    const allow = normalizeAllow(value);
    return allow ? { llm_allow: allow } : undefined;
  }
  if (normalized === "llm_context_mode") {
    const mode = normalizeContextMode(value);
    return mode ? { llm_context_mode: mode } : undefined;
  }
  if (normalized === "llm_recent_messages") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return undefined;
    return { llm_recent_messages: n };
  }
  if (normalized === "llm_reply_wake") {
    return { llm_reply_wake: ["1", "true", "on", "yes"].includes(value.toLowerCase()) };
  }
  if (normalized === "xp_enabled") {
    return { xp_enabled: ["1", "true", "on", "yes"].includes(value.toLowerCase()) };
  }
  return undefined;
}

function imagineModeLabel(deps: EngineDeps): string {
  if (deps.imagineBackend === "browser") return "browser";
  if (deps.imagineBackend === "api" && !deps.imagine && !deps.video) return "api off";
  const parts: string[] = [];
  if (deps.imagineBackend === "api" || deps.imagine) parts.push("api");
  if (deps.video) parts.push("video");
  return parts.length > 0 ? parts.join(", ") : "off";
}

/** `@handle` when we have one. A numeric id stays unprinted (`on`). */
function trollHandle(username: string | undefined): string {
  const name = username?.replace(/^@/, "").trim();
  if (name && /^[A-Za-z0-9_]{1,15}$/.test(name) && !/^\d+$/.test(name)) return `@${name}`;
  return "on";
}

/** `off` when nobody is named and troll-all is off. `all` leads when that flag is on. */
function trollStatusLabel(
  targets: readonly { username?: string }[],
  allOn: boolean,
): string {
  const names = targets.map((target) => trollHandle(target.username));
  if (!allOn) {
    if (names.length === 0) return "off";
    return names.join(", ");
  }
  if (names.length === 0) return "all";
  return `all, ${names.join(", ")}`;
}

function trollHandleFromUser(user: { username?: string } | undefined): string | undefined {
  const name = user?.username?.replace(/^@/, "").trim();
  if (!name || /^\d+$/.test(name)) return undefined;
  return name;
}

/** Handle used to match a stored troll row. Display names with spaces are skipped. */
function trollUsernameNeedle(value: string | undefined): string | undefined {
  const name = value?.trim().replace(/^@/, "");
  if (!name || !/^[A-Za-z0-9_]{1,15}$/.test(name) || /^\d+$/.test(name)) return undefined;
  return name;
}

function formatFloodSetting(settings: ResolvedConversationConfig): string {
  if (!floodDetectionEnabled(settings.floodMaxMessages, settings.floodWindowMs)) {
    return `flood: off (max_messages ${settings.floodMaxMessages}, window_ms ${settings.floodWindowMs}; 0 disables flood)`;
  }
  return `flood: ${settings.floodMaxMessages} msgs / ${settings.floodWindowMs}ms, mute ${settings.floodMuteMs}ms (0 disables flood)`;
}

function formatSettings(settings: ResolvedConversationConfig): string {
  return [
    `welcome_enabled: ${settings.welcomeEnabled}`,
    `leave_enabled: ${settings.leaveEnabled}`,
    `warn_limit: ${settings.warnLimit}`,
    formatFloodSetting(settings),
    `filters: ${settings.filters.length}`,
    `auto_mute_ms: ${settings.autoMuteMs}`,
    `llm_enabled: ${settings.llmEnabled}`,
    `llm_allow: ${settings.llmAllow}`,
    `llm_context_mode: ${settings.llmContextMode}`,
    `llm_recent_messages: ${settings.llmRecentMessages}`,
    `llm_reply_wake: ${settings.llmReplyWake}`,
    `boobs_enabled: ${settings.boobsEnabled}`,
    `boobs_vision: ${settings.boobsVision}`,
    `xp_enabled: ${settings.xpEnabled}`,
  ].join("\n");
}

function deleteAuditDetail(eventId: string, sequenceId: string | undefined, result: DeleteResult): string {
  const seq = sequenceId ? ` sequence ${sequenceId}` : "";
  if (result.deleted) return `event ${eventId}${seq} ok`;
  const status = result.status ? `HTTP ${result.status}` : "failed";
  const message = result.error ? `: ${result.error}` : "";
  return `event ${eventId}${seq} ${status}${message}`;
}

function purgeAuditDetail(
  requested: number,
  attempted: number,
  deleted: number,
  failures: readonly { status?: number; message: string; sequenceId?: string }[],
): string {
  const fail = failures.find((row) => row.status === 400) ?? failures[0];
  const base = `deleted ${deleted} of ${attempted} (requested ${requested})`;
  if (!fail) return base;
  const status = fail.status ? `HTTP ${fail.status}` : "failed";
  const seq = fail.sequenceId ? ` sequence ${fail.sequenceId}` : "";
  return `${base}; ${status}${seq}: ${fail.message}`;
}
