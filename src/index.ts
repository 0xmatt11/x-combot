import fs from "node:fs";
import path from "node:path";
import {
  ARCHIVE_ONLY_LOG_LINE,
  archiveRuntime,
  resolveActingUserId,
} from "./archive-mode.js";
import { loadDefaults, normalizeBoobsConfig, normalizeXpConfig } from "./config.js";
import { loadEnv, type Env } from "./env.js";
import { startLlmRetryDrain } from "./llm/chat-retry.js";
import { formatLogTimestamp, log } from "./log.js";
import { installProcessGuards, markProcessShuttingDown } from "./process-guards.js";
import { Poller, shouldPollClassicDms } from "./poller.js";
import { Store } from "./store.js";
import { ModerationEngine } from "./bot/engine.js";
import { defaultFeatureRequestPendingDir } from "./bot/feature-request.js";
import {
  defaultNotificationRoot,
  NotificationPoller,
  notificationDirs,
} from "./bot/notifications.js";
import { readBuildVersion, RuntimeHealth } from "./bot/status.js";
import { createAdultVisionJudge } from "./bot/adult-vision.js";
import { fetchAdultImage } from "./bot/image-fetch.js";
import { defaultMiladyBankPath, loadMiladyMemeBank } from "./bot/milady.js";
import { defaultMeowBankPath, loadMeowBank } from "./bot/meow.js";
import { createImageSearch } from "./bot/image-search.js";
import { createUserFacingImagine } from "./bot/imagine-backend.js";
import { defaultImagineTogglePath, readImagineToggle } from "./bot/imagine-toggle.js";
import { closeImagineBrowser } from "./bot/imagine-browser.js";
import {
  DEFAULT_IMAGINE_MODEL,
  resolveAdultImageProvider,
  resolveImagineApiKey,
} from "./bot/imagine.js";
import { imaginePublicUrlsFor, type ImaginePublicUrls } from "./bot/imagine-public.js";
import {
  DEFAULT_VIDEO_ASPECT_RATIO,
  DEFAULT_VIDEO_DURATION,
  DEFAULT_VIDEO_MODEL,
  DEFAULT_VIDEO_RESOLUTION,
  fetchGeneratedVideo,
} from "./bot/video.js";
import { createVoiceClient, DEFAULT_VOICE_LANGUAGE } from "./bot/voice.js";
import { ChatActivityIntake, resolveActivitySettings } from "./chat/activity.js";
import { startActivityStream, type ActivityStreamHandle } from "./chat/activity-stream.js";
import {
  loadHangWatchdogConfig,
  startHangWatchdog,
  writeHeartbeat,
} from "./hang-watchdog.js";
import {
  ensureChatActivitySubscription,
  requireActivityAppBearer,
} from "./chat/activity-subscribe.js";
import { startActivityWebhook, type ActivityWebhook } from "./chat/activity-webhook.js";
import {
  CHAT_HISTORY_PRUNE_INTERVAL_MS,
  chatHistoryHasRetentionLimit,
  loadMediaBackfillDecryptAttempts,
  MAX_MEDIA_BACKFILL_DECRYPT_ATTEMPTS,
} from "./bot/chat-history.js";
import { createChatMediaBackup, defaultChatMediaRoot } from "./chat/media-backup.js";
import { CHAT_WATERMARK_PREFIX, isChatGroupId } from "./chat/ids.js";
import { resolveChatListen, type ChatListenPolicy } from "./chat/listen.js";
import {
  CHAT_DISCOVERY_INTERVAL_MS,
  CHAT_DISCOVERY_INTERVAL_WITHOUT_ACTIVITY_MS,
  ChatPoller,
  loadChatPollConcurrency,
} from "./chat/poller.js";
import {
  commitWelcomeCatchup,
  resolveWelcomeCatchup,
  savedWelcomeCatchupMs,
  selectChatPollInterval,
  WELCOME_CATCHUP_SETTING_KEY,
} from "./chat/welcome-catchup.js";
import { controlSetting, ensureControlSchema } from "./ops/control/schema.js";
import {
  loadStreamLivenessConfig,
  startStreamLivenessSupervisor,
  type StreamLivenessState,
} from "./chat/stream-liveness.js";
import { attachDecryptWorker } from "./chat/decrypt-worker.js";
import { openChatCipher, readKeyFile } from "./chat/identity.js";
import { chatHttpFromLive } from "./chat/live-http.js";
import { ChatService } from "./chat/service.js";
import type { LlmClient } from "./llm/client.js";
import { OpenAiCompatibleClient } from "./llm/openai.js";
import { resolveLlmConnection } from "./llm/provider.js";
import type { DefaultsConfig } from "./types.js";
import type { XClient } from "./x/client.js";
import {
  clearReauthMarker,
  LiveXClient,
  loadTokensFromDisk,
  REFRESH_SHUTDOWN_WAIT_MS,
} from "./x/live-client.js";
import { RoutedXClient } from "./x/routed-client.js";
import { DASHBOARD_TOKEN_MIN, resolveOps } from "./ops/config.js";
import { OpsActivity } from "./ops/activity.js";
import { createTelegramSender } from "./ops/telegram.js";
import { OpsAlerts } from "./ops/alerts.js";
import { recoveryPathBeside, startOpsRuntime, statusPathBeside } from "./ops/runtime.js";
import { Seasons } from "./ops/seasons.js";
import { takeRecoveryMarker } from "./ops/watchdog.js";
import { controlPaths, resolveControlConfig } from "./ops/control/config.js";
import { QuietHours } from "./ops/control/quiet.js";
import { AlertGate, wrapAlertSender } from "./ops/control/policy.js";
import { createFanoutSender } from "./ops/control/sender.js";
import { startTelegramControl } from "./ops/control/start.js";
import { signalFromRuntime } from "./ops/control/stream-alert.js";
import { reauthMarkerPath } from "./x/token-file.js";
import { canAnnounceIn, startReleaseAnnouncements } from "./update/announce.js";

installProcessGuards();

async function main(): Promise<void> {
  const env = loadEnv(true);
  const defaults = loadDefaults(env.configPath);
  const plan = archiveRuntime({
    archiveOnly: env.archiveOnly,
    activitySubscribe: env.activitySubscribe !== false,
    historyEnabled: env.chatHistoryEnabled,
    mediaBackupEnabled: env.chatMediaBackupEnabled,
    mediaBackfillEnabled: env.chatMediaBackfillEnabled,
  });
  if (plan.archiveOnly) log.info(ARCHIVE_ONLY_LOG_LINE);
  const store = new Store(env.databasePath);

  const diskTokens = loadTokensFromDisk(env.tokenPath);
  const accessToken = env.accessToken ?? diskTokens?.accessToken;
  if (!accessToken) {
    throw new Error(
      "No user access token. Run `npm run oauth` (OAuth 2.0 PKCE with dm.read/dm.write) or set ACCESS_TOKEN.",
    );
  }

  const client = new LiveXClient({
    clientId: env.clientId,
    clientSecret: env.clientSecret,
    tokenPath: env.tokenPath,
    tokens: {
      accessToken,
      refreshToken: env.refreshToken ?? diskTokens?.refreshToken,
      expiresAtMs: diskTokens?.expiresAtMs,
      botUserId: env.botUserId ?? diskTokens?.botUserId,
    },
  });

  const opsConfig = resolveOps(defaults.ops, process.env, {
    statusPath: statusPathBeside(env.databasePath),
  });
  const paths = controlPaths(env.databasePath);
  const controlConfig = resolveControlConfig(process.env, {
    root: process.cwd(),
    timezone: opsConfig.timezone,
    dedupeMs: opsConfig.alertDedupeMs,
    logPath: opsConfig.logPath,
    imagineTogglePath: defaultImagineTogglePath(env.databasePath),
    ...paths,
  });
  const quietHours = new QuietHours(
    store.db,
    controlConfig.timezone,
    controlConfig.morningHour,
    controlConfig.quietStart !== undefined && controlConfig.quietEnd !== undefined
      ? { start: controlConfig.quietStart, end: controlConfig.quietEnd }
      : undefined,
  );
  const alertGate = new AlertGate(quietHours, opsConfig.alertDedupeMs, () => Date.now());
  const rawAlerts = !plan.telegramAlerts
    ? { enabled: false, send: async () => false }
    : controlConfig.enabled && controlConfig.token
      ? createFanoutSender(controlConfig.token, controlConfig.allowedUserIds)
      : createTelegramSender({ token: opsConfig.telegramToken, chatId: opsConfig.telegramChatId });
  const alertSender = wrapAlertSender(rawAlerts, alertGate);
  const opsActivity = new OpsActivity();
  const opsAlerts = new OpsAlerts(alertSender, {
      dedupeMs: opsConfig.alertDedupeMs,
      errorThreshold: opsConfig.alertErrorThreshold,
      errorWindowMs: opsConfig.alertErrorWindowMs,
      diskUsedPercent: opsConfig.diskUsedPercent,
    },
  );
  client.setOnReauth(() => opsAlerts.reauth());
  let resumedFromHeal = false;

  const me = await client.getMe();
  clearReauthMarker(env.tokenPath);
  log.info(`Authenticated as @${me.username ?? "unknown"} (${me.id})`);
  if (takeRecoveryMarker(recoveryPathBeside(env.databasePath))) {
    resumedFromHeal = true;
    if (plan.ownerBackOnlineDm) {
      try {
        await opsAlerts.recovered();
        await client.sendDirectMessage(env.botOwnerId, "x-combot is back online.");
      } catch {
        log.warn("Back online notice failed");
      }
    }
  }

  if (env.boobsEnabled !== undefined || env.boobsVision !== undefined) {
    defaults.boobs = normalizeBoobsConfig({
      ...defaults.boobs,
      ...(env.boobsEnabled !== undefined ? { enabled: env.boobsEnabled } : {}),
      ...(env.boobsVision !== undefined ? { vision: env.boobsVision } : {}),
    });
  }
  if (env.xpEnabled !== undefined) {
    defaults.xp = normalizeXpConfig({ ...defaults.xp, enabled: env.xpEnabled });
  }
  const searchProvider = env.boobsSearchProvider ?? "duckduckgo";
  const imagineKey = resolveImagineApiKey(env);
  const backend = env.imagineBackend;
  const imageChoice = resolveAdultImageProvider({
    provider: env.boobsImageProvider,
    apiKey: imagineKey,
    backend,
  });
  const imagineModel = env.boobsImagineModel ?? DEFAULT_IMAGINE_MODEL;
  const videoModel = env.videoImagineModel ?? DEFAULT_VIDEO_MODEL;
  const videoDuration = env.videoImagineDuration ?? DEFAULT_VIDEO_DURATION;
  const videoAspect = env.videoImagineAspectRatio ?? DEFAULT_VIDEO_ASPECT_RATIO;
  const videoResolution = env.videoImagineResolution ?? DEFAULT_VIDEO_RESOLUTION;
  const userFacing = createUserFacingImagine({
    backend,
    apiKey: imagineKey,
    imagineModel,
    aspectRatio: env.boobsImagineAspectRatio,
    videoModel,
    videoDuration,
    videoAspectRatio: videoAspect,
    videoResolution,
    browser: {
      chromeProfile: env.imagineChromeProfile,
      cdpUrl: env.imagineBrowserCdpUrl,
      headless: env.imagineBrowserHeadless,
      channel: env.imagineBrowserChannel,
      timeoutMs: env.imagineBrowserTimeoutMs,
    },
  });
  const imagine = userFacing.imagine;
  const video = userFacing.video;
  if (imageChoice.imagineKeyMissing) {
    log.warn(
      "BOOBS_IMAGE_PROVIDER=imagine does not generate !boobs or !ass. Those commands use the saved imagine-public bank, then image search. !imagine, !video, and !voice stay off until XAI_API_KEY is set (or the grok LLM key stack).",
    );
  }
  if (defaults.boobs?.enabled) {
    const needsKey = searchProvider === "serpapi" || searchProvider === "bing";
    if (needsKey && !env.boobsSearchApiKey) {
      log.warn(
        `Adult image search fallback uses ${searchProvider} but BOOBS_SEARCH_API_KEY is unset.`,
      );
    }
    log.info(
      `Adult image commands enabled (!boobs, !ass, saved bank then search ${searchProvider}, vision=${defaults.boobs.vision === true ? "on" : "off"}). They do not call grok.com/imagine or api.x.ai image generation. Classic group DMs upload a dm_image; encrypted Chat uploads an inline Chat photo (encryptStream + /2/chat/media/upload).`,
    );
  }
  if (backend === "browser") {
    log.info(
      "Imagine backend=browser. !imagine and !video use https://grok.com/imagine. Adult photo commands do not. api.x.ai image and video generations are off.",
    );
    if (env.imagineBrowserCdpUrl) {
      log.info("Imagine browser attaches to the signed-in Chrome over CDP.");
    } else if (env.imagineChromeProfile) {
      log.info(`Imagine browser Chrome profile ${env.imagineChromeProfile}.`);
    } else {
      log.warn(
        "IMAGINE_CHROME_PROFILE and IMAGINE_BROWSER_CDP_URL are unset. Imagine commands will say so in chat and will not use the API.",
      );
    }
  } else if (imagine) {
    log.info(`!imagine enabled (model=${imagineModel}).`);
  }
  const imaginePublic: ImaginePublicUrls | undefined =
    env.boobsImagineApp === true
      ? {
          chestUrl: env.boobsImaginePublicUrl,
          bootyUrl: env.boobsImaginePublicBootyUrl,
          bootyUrls: env.boobsImaginePublicBootyUrls,
          assVideoUrls: env.boobsImaginePublicAssVideoUrls,
          boobsVideoUrls: env.boobsImaginePublicBoobsVideoUrls,
        }
      : undefined;
  if (env.boobsImagineApp === true) {
    const hasBank =
      imaginePublicUrlsFor(imaginePublic, "boobs").length > 0 ||
      imaginePublicUrlsFor(imaginePublic, "ass").length > 0 ||
      (env.boobsImaginePublicAssVideoUrls?.length ?? 0) > 0 ||
      (env.boobsImaginePublicBoobsVideoUrls?.length ?? 0) > 0;
    if (!hasBank) {
      log.warn(
        "BOOBS_IMAGINE_APP is on but no imagine-public JPEG or video URL is set. Adult commands use image search. The bank is a static file list, not an api.x.ai generation.",
      );
    } else {
      log.info(
        "Imagine public CDN is the adult photo source. Static fetch before search. Adult commands do not call grok.com/imagine.",
      );
    }
  }
  if (video && backend === "api") {
    log.info(
      `!video enabled (model=${videoModel}, duration=${videoDuration}s, aspect=${videoAspect}, resolution=${videoResolution}).`,
    );
  }
  const imagineTogglePath = defaultImagineTogglePath(env.databasePath);
  const imagineToggle = readImagineToggle(imagineTogglePath);
  if (imagineToggle.source !== "missing") {
    const expiry = imagineToggle.until
      ? ` until ${imagineToggle.until}`
      : imagineToggle.expiredUntil
        ? " (until passed, both on)"
        : "";
    log.info(
      `Imagine switch file ${imagineTogglePath}: image ${imagineToggle.image ? "on" : "off"}, video ${imagineToggle.video ? "on" : "off"}${expiry}.`,
    );
  }
  const voiceLanguage = env.voiceTtsLanguage ?? DEFAULT_VOICE_LANGUAGE;
  const voice = imagineKey
    ? createVoiceClient({
        apiKey: imagineKey,
        language: voiceLanguage,
      })
    : undefined;
  if (voice) {
    log.info(`!voice enabled (language=${voiceLanguage}).`);
  }

  const llm = buildLlmClient(env, defaults);
  const llmClient = llm.client;
  if (defaults.boobs?.vision === true && !llmClient?.completeVision) {
    log.warn(
      "BOOBS_VISION is on but no vision-capable LLM is configured. !boobs and !ass will ask the user to retry until one is set.",
    );
  }
  const miladyUrls = loadMiladyMemeBank({
    bankPath: defaultMiladyBankPath(),
    extraUrls: env.miladyExtraUrls,
  });
  log.info(`!milady meme bank loaded (${miladyUrls.length} stills from memedepot).`);
  const miladyAutoOn = env.miladyAutoEnabled !== false;
  const miladyAutoCooldown = env.miladyAutoCooldownSec ?? 60;
  log.info(
    miladyAutoOn
      ? `Auto-milady is on (per-chat cooldown ${miladyAutoCooldown}s). A message containing milady posts the same still as bare !milady. No model call.`
      : "Auto-milady is off (MILADY_AUTO_ENABLED=false). !milady still works.",
  );
  const yeagMirrorOn = env.yeagMirrorEnabled !== false;
  const yeagMirrorCooldown = env.yeagMirrorCooldownSec ?? 10;
  log.info(
    yeagMirrorOn
      ? `Yeag mirror is on (per-chat cooldown ${yeagMirrorCooldown}s). A message containing yeag posts yeag. No model call.`
      : "Yeag mirror is off (YEAG_MIRROR_ENABLED=false).",
  );
  const meowUrls = loadMeowBank({ bankPath: defaultMeowBankPath() });
  log.info(`!meow kitten bank loaded (${meowUrls.length} stills). Cataas is tried first.`);

  const botUserId = resolveActingUserId(env.botUserId, me.id);
  const identityPresent = Boolean(env.chatPin) || fs.existsSync(env.chatKeysPath);
  let listen = resolveChatListen({
    chatListen: env.chatListen,
    allowIds: env.chatConversationIds,
    denyIds: env.chatConversationDenyIds,
    chatIdentityPresent: identityPresent,
    explicitIdentity: Boolean(env.chatPin),
  });
  const chatService = await openChatService(env, client, store, botUserId, listen);
  if (!chatService) listen = { ...listen, enabled: false };
  const xClient: XClient = chatService ? new RoutedXClient(client, chatService) : client;
  const mediaRoot = env.chatMediaDir ?? defaultChatMediaRoot(env.databasePath);
  const mediaBackup = createChatMediaBackup({
    rootDir: mediaRoot,
    cwd: process.cwd(),
    enabled: (plan.archiveOnly || (env.chatHistoryEnabled && env.chatMediaBackupEnabled)) && Boolean(chatService),
    ...(plan.keepAllMedia || env.chatMediaBackupMaxBytes === undefined
      ? {}
      : { maxBytes: env.chatMediaBackupMaxBytes }),
    download: (conversationId, mediaHashKey, maxBytes) =>
      client.downloadChatMedia(conversationId, mediaHashKey, { maxBytes }),
    decrypt: (conversationId, keyVersion, bytes, context) => {
      if (!chatService) throw new Error("Chat is not open.");
      return chatService.decryptChatMedia(conversationId, keyVersion, bytes, context);
    },
    hasKey: (conversationId, keyVersion) => chatService?.hasMediaKey(conversationId, keyVersion) ?? false,
    rateLimitHoldMs: () => chatService?.publicKeyHealth().backoffMs ?? 0,
  });
  chatService?.setLocalMediaHandler((media) => mediaBackup.saveLocal(media));

  const health = new RuntimeHealth();
  let opsStream = "off";
  const engine = new ModerationEngine(
    store,
    xClient,
    {
      botUserId,
      botUsername: me.username,
      ownerId: env.botOwnerId,
      globalAdminIds: env.adminIds,
      defaults,
    },
    plan.llmReplies ? llmClient : undefined,
    {
      archiveOnly: plan.archiveOnly,
      imageSearch: createImageSearch({
        provider: searchProvider,
        apiKey: env.boobsSearchApiKey,
      }),
      openseaApiKey: env.openseaApiKey,
      miladyUrls,
      miladyAuto: {
        ...(env.miladyAutoEnabled !== undefined ? { enabled: env.miladyAutoEnabled } : {}),
        ...(env.miladyAutoCooldownSec !== undefined ? { cooldownSec: env.miladyAutoCooldownSec } : {}),
      },
      yeagMirror: {
        ...(env.yeagMirrorEnabled !== undefined ? { enabled: env.yeagMirrorEnabled } : {}),
        ...(env.yeagMirrorCooldownSec !== undefined ? { cooldownSec: env.yeagMirrorCooldownSec } : {}),
      },
      meowUrls,
      fetchImage: fetchAdultImage,
      imagine,
      imaginePublic,
      video,
      fetchVideo: fetchGeneratedVideo,
      voice,
      adultVision: llmClient?.completeVision
        ? createAdultVisionJudge({
            completeVision: (prompt, image) => llmClient.completeVision!(prompt, image),
          })
        : undefined,
      health,
      publicKeys: chatService,
      llmMode: llm.mode,
      imagineBackend: backend,
      imagineTogglePath,
      buildVersion: readBuildVersion(),
      featureRequest: {
        webhookUrl: env.requestWebhookUrl,
        webhookSecret: env.requestWebhookSecret,
        pendingDir: defaultFeatureRequestPendingDir(env.databasePath),
      },
      recentMessagesPath: env.chatRecentMessagesPath,
      chatHistory: {
        enabled: plan.historyRecording,
        maxMessages: plan.archiveOnly ? 0 : env.chatHistoryMaxMessages,
        maxDays: plan.archiveOnly ? 0 : env.chatHistoryMaxDays,
        includeDeleted: env.chatHistoryIncludeDeleted,
      },
      chatMediaBackup: mediaBackup,
      ...(plan.archiveOnly
        ? {
            mediaBackfillDecryptAttempts: process.env.CHAT_MEDIA_BACKFILL_DECRYPT_ATTEMPTS?.trim()
              ? loadMediaBackfillDecryptAttempts()
              : MAX_MEDIA_BACKFILL_DECRYPT_ATTEMPTS,
          }
        : {}),
      opsConfig,
      activity: opsActivity,
      onBackup: (ok) => {
        if (!ok) void opsAlerts.backupFailed();
      },
      tokenExpiresAt: () => client.tokenExpiresAtMs(),
      streamLabel: () => opsStream,
    },
  );
  const historyLimited =
    plan.historyRecording &&
    !plan.archiveOnly &&
    chatHistoryHasRetentionLimit(env.chatHistoryMaxMessages, env.chatHistoryMaxDays);
  if (plan.historyRecording) {
    log.info(
      `Chat history is on in ${env.databasePath} (plaintext, mode 0600). ${historyRetentionSentence(plan.archiveOnly ? 0 : env.chatHistoryMaxMessages, plan.archiveOnly ? 0 : env.chatHistoryMaxDays)} Deleted rows stay in LLM context: ${env.chatHistoryIncludeDeleted}. Backfill is one events page after each successful Chat poll.`,
    );
  } else {
    log.info("Chat history is off (CHAT_HISTORY_ENABLED=false). !ask reads X history directly.");
  }
  if (mediaBackup.enabled) {
    const cap = plan.keepAllMedia
      ? "No size cap. Photos, GIFs, video, audio, and other files are kept."
      : env.chatMediaBackupMaxBytes === undefined
        ? "No size cap."
        : `Files over ${env.chatMediaBackupMaxBytes} bytes are skipped.`;
    log.info(
      `Chat media backup is on under ${mediaRoot} (mode 0600). ${cap} Downloads run after the message is stored and wait out X rate limits.`,
    );
    if (plan.mediaBackfill) {
      const gap = engine.chatMediaBackfillStatus();
      log.info(
        `Chat media backfill is on. ${gap.remainingMessages} messages have media and no file yet. Files saved=${gap.saved} pending=${gap.pending} failed=${gap.failed} skipped=${gap.skipped} no_hash=${gap.noHash} unavailable=${gap.unavailable}. One events page per poll after history backfill is idle.`,
      );
    } else {
      log.info(
        "Chat media backfill is off (CHAT_MEDIA_BACKFILL_ENABLED=false). New attachments are still saved.",
      );
    }
  } else if (!plan.archiveOnly && !env.chatMediaBackupEnabled) {
    log.info("Chat media backup is off (CHAT_MEDIA_BACKUP_ENABLED=false).");
  }
  const historyPrune = historyLimited
    ? setInterval(() => {
        engine.pruneChatHistory();
        store.restrictFilePermissions();
      }, CHAT_HISTORY_PRUNE_INTERVAL_MS)
    : undefined;
  historyPrune?.unref();
  log.info(
    `!purge keeps recent message ids in ${env.chatRecentMessagesPath} (no message text).`,
  );
  log.info(
    `!request writes one JSON file per request to ${defaultFeatureRequestPendingDir(env.databasePath)}.`,
  );
  if (env.requestWebhookUrl) {
    log.info("!request will also POST feature requests to REQUEST_WEBHOOK_URL.");
  }

  const readyNotifications = notificationDirs(defaultNotificationRoot(env.databasePath));
  const notificationPoller = new NotificationPoller(readyNotifications, {
    chatAvailable: () => Boolean(chatService),
    getUserById: (userId) => xClient.getUserById(userId),
    sendMessage: (conversationId, text, caption) =>
      xClient.sendMessage(conversationId, text, caption),
    lookupSenderLabel: (userId) => engine.lookupSenderLabel(userId),
    isAuthorized: (conversationId) => store.isChatAuthorized(conversationId),
    listAuthorized: () => store.listChatAuthorizations(),
    runCommand: (request) => engine.runQueuedCommand(request),
  });
  if (plan.commands) notificationPoller.start();
  const releaseAnnouncements = plan.releaseAnnouncements
    ? startReleaseAnnouncements({
    root: process.cwd(),
    ownerId: env.botOwnerId,
    globalAdminIds: env.adminIds,
    groups: () =>
      store
        .listKnownConversationIds()
        .filter((id) => canAnnounceIn(id, (chatId) => store.isChatAuthorized(chatId)))
        .map((id) => ({
          id,
          adminIds: store.listConversationAdmins(id),
        })),
    sendMessage: async (conversationId, text) => {
      await xClient.sendMessage(conversationId, text);
    },
    sendDirectMessage: async (userId, text) => {
      await xClient.sendDirectMessage(userId, text);
    },
    lookup: (username) => xClient.getUserByUsername(username),
  })
    : { stop() {} };
  if (plan.commands) {
    log.info(
      `Ready notifications: drop JSON in ${readyNotifications.pending}. Sent files move to done/; failures move to failed/. A file with "run": true executes an allowlisted command such as !milady.`,
    );
  }

  const intervalMs = env.pollIntervalMs ?? defaults.poll.interval_ms;
  const activity = resolveActivitySettings(env, defaults);
  const dmPoll = shouldPollClassicDms({
    chatEnabled: listen.enabled,
    dmPoll: env.dmPoll,
  });
  const poller = new Poller(client, store, engine, intervalMs, defaults.poll.max_results);
  if (dmPoll) {
    poller.start();
  } else if (env.dmPoll === false) {
    log.info("Skipping GET /2/dm_events because DM_POLL=false.");
  } else {
    log.info(
      "Skipping GET /2/dm_events. Classic group DMs stay off unless DM_POLL=true. Encrypted Chat is moderated separately.",
    );
  }

  const streamLivenessConfig = loadStreamLivenessConfig();
  const streamLiveness: StreamLivenessState = { lastByteAt: Date.now() };
  let activityRuntime: Awaited<ReturnType<typeof startActivityRuntime>>;
  const activityOn = Boolean(activity.enabled && chatService);
  ensureControlSchema(store.db);
  const welcomeSaved = savedWelcomeCatchupMs(controlSetting(store.db, WELCOME_CATCHUP_SETTING_KEY));
  const chatInterval = selectChatPollInterval({
    activityOn,
    envMs: env.chatPollIntervalMs,
    savedMs: welcomeSaved,
    yamlMs: activity.pollIntervalMs,
    primaryMs: intervalMs,
  });
  if (plan.welcomeCatchup && activityOn) {
    const source = resolveWelcomeCatchup({
      envMs: env.chatPollIntervalMs,
      savedMs: welcomeSaved,
      yamlMs: activity.pollIntervalMs,
    }).source;
    log.info(`Welcome catch-up interval is ${chatInterval}ms (${source}).`);
  }
  const idleMaxMs = activityOn
    ? chatInterval
    : (env.chatPollIdleMaxMs ?? defaults.poll.chat_idle_max_ms ?? chatInterval);
  const remembered = store
    .listWatermarkKeys(CHAT_WATERMARK_PREFIX)
    .filter((id) => isChatGroupId(id));
  const chatPoller = chatService
    ? new ChatPoller(
        chatService,
        store,
        engine,
        chatInterval,
        remembered,
        defaults.poll.max_results,
        idleMaxMs,
        {
          policy: listen.policy,
          discoveryIntervalMs: activityOn
            ? CHAT_DISCOVERY_INTERVAL_MS
            : CHAT_DISCOVERY_INTERVAL_WITHOUT_ACTIVITY_MS,
          onPipeline: (state, detail) => health.noteChat(state, detail),
          wakeCommandMaxAgeMs:
            env.chatWakeCommandMaxAgeMinutes === undefined
              ? undefined
              : env.chatWakeCommandMaxAgeMinutes * 60_000,
          wakeMaxGroups: env.chatWakeMaxGroups,
          historyBackfill: plan.historyBackfill,
          mediaBackfill: plan.mediaBackfill,
          archiveOnly: plan.archiveOnly,
          pollConcurrency: loadChatPollConcurrency(),
          onPollTiming: (timing) => {
            streamLiveness.lastPollAt = timing.startedAt;
            if (timing.sincePreviousMs !== undefined) {
              streamLiveness.lastPollIntervalMs = timing.sincePreviousMs;
            }
          },
          onChatActivity: (atMs) => {
            if (
              streamLiveness.lastChatActivityAt === undefined ||
              atMs > streamLiveness.lastChatActivityAt
            ) {
              streamLiveness.lastChatActivityAt = atMs;
            }
          },
          streamDelivery: activityOn
            ? {
                connectedAt: () => streamLiveness.connectedAt,
                missGraceMs: streamLivenessConfig.missGraceMs,
                onMiss: () => {
                  log.warn(
                    "stream stale: poll found messages the stream never delivered, reconnecting",
                  );
                  activityRuntime?.stream?.reconnect();
                },
              }
            : undefined,
        },
      )
    : undefined;
  if (chatPoller) health.markChatRunning();
  chatPoller?.start();

  const streamBytes = { at: Date.now() };
  activityRuntime = chatService
    ? await startActivityRuntime({
        env,
        client,
        chat: chatService,
        engine,
        botUserId,
        enabled: activity.enabled,
        transport: activity.transport,
        subscribe: plan.archiveOnly ? plan.activitySubscribe : activity.subscribe,
        bearerToken: activity.bearerToken,
        webhookPort: activity.webhookPort,
        webhookPath: activity.webhookPath,
        webhookSpoolDir: `${env.databasePath}.activity-webhook`,
        webhookPublicUrl: activity.webhookPublicUrl,
        health,
        policy: listen.policy,
        onSeen: (conversationId, eventId) => chatPoller?.observeFromActivity(conversationId, eventId),
        onRetry: (conversationId, event) => chatPoller?.noteActivityRetry(conversationId, event),
        onStreamBytes: () => {
          const at = Date.now();
          streamBytes.at = at;
          streamLiveness.lastByteAt = at;
        },
        onStreamEvent: () => {
          const at = Date.now();
          opsActivity.noteEvent(at);
          streamLiveness.lastEventAt = at;
          if (
            streamLiveness.lastChatActivityAt === undefined ||
            at > streamLiveness.lastChatActivityAt
          ) {
            streamLiveness.lastChatActivityAt = at;
          }
        },
        onStreamConnected: () => {
          opsStream = "connected";
          const at = Date.now();
          streamLiveness.connectedAt = at;
          streamLiveness.lastByteAt = at;
          streamBytes.at = at;
        },
        onStreamReconnecting: () => {
          opsStream = "down";
          streamLiveness.connectedAt = undefined;
        },
      })
    : undefined;
  if (activity.enabled && !chatService) {
    log.warn(
      "ACTIVITY_ENABLED is set but encrypted Chat is not active (no usable Chat identity and no CHAT_CONVERSATION_IDS), so Activity push was not started.",
    );
  }

  const streamSupervisor = activityRuntime?.stream
    ? startStreamLivenessSupervisor({
        config: streamLivenessConfig,
        snapshot: () => streamLiveness,
        onReconnect: (decision) => {
          activityRuntime?.stream?.reconnect();
          if (decision.kind !== "poll-miss") void chatPoller?.kick();
        },
      })
    : undefined;
  if (activityRuntime?.stream) {
    const stale =
      streamLivenessConfig.byteStaleMs > 0
        ? `${streamLivenessConfig.byteStaleMs}ms with no bytes, keepalive included`
        : "off";
    const recycle =
      streamLivenessConfig.recycleMs > 0 ? `${streamLivenessConfig.recycleMs}ms` : "off";
    log.info(
      `Activity stream liveness: no bytes for ${stale}, recycle every ${recycle}. Keepalive bytes count. A poll that finds messages the stream missed reconnects immediately. Health log every ${streamLivenessConfig.healthLogMs}ms includes event-loop delay.`,
    );
  }

  const llmRetryDrain = plan.llmReplies ? startLlmRetryDrain(engine) : { stop() {} };

  const hangConfig = loadHangWatchdogConfig();
  const watchStream = Boolean(activityRuntime?.stream);
  streamBytes.at = Date.now();
  log.info(
    `Hang watchdog: heartbeat every ${hangConfig.heartbeatIntervalMs}ms, stream stale after ${hangConfig.streamStaleMs}ms, restart cap ${hangConfig.restartCooldownMs}ms` +
      (watchStream ? ", watching the Activity stream." : "."),
  );
  let hangWatch: { stop(): void } | undefined;
  let opsRuntime: { stop(): void } | undefined;
  let controlPanel: { stop(): void } | undefined;
  let stopRequested = false;
  const shutdown = (code: number) => {
    if (stopRequested) return;
    stopRequested = true;
    markProcessShuttingDown();
    client.beginShutdown();
    log.info("Shutting down");
    controlPanel?.stop();
    opsRuntime?.stop();
    hangWatch?.stop();
    streamSupervisor?.stop();
    if (historyPrune) clearInterval(historyPrune);
    llmRetryDrain.stop();
    poller.stop();
    chatPoller?.stop();
    notificationPoller.stop();
    releaseAnnouncements.stop();
    activityRuntime?.stop();
    void activityRuntime?.webhook?.close();
    void closeImagineBrowser();
    void (async () => {
      try {
        await client.waitForRefresh(REFRESH_SHUTDOWN_WAIT_MS);
      } catch {
        // The in-flight refresh logs its own failure.
      }
      try {
        store.close();
      } catch {
        // Still exit so the supervisor can restart or wait for re-auth.
      }
      process.exit(code);
    })();
  };

  hangWatch = startHangWatchdog({
    config: hangConfig,
    watchStream,
    streamLastByte: () => streamBytes.at,
    onReconnect: () => {
      activityRuntime?.stream?.reconnect();
      chatPoller?.kick();
    },
    onRestart: () => {
      shutdown(1);
    },
    onHeartbeat: (at) => writeHeartbeat(hangConfig.heartbeatFile, at),
    // Synchronous stderr so the restart line is in bot.log before process.exit.
    log: (_level, message) => {
      fs.writeSync(2, `[${formatLogTimestamp()}] WARN ${message}\n`);
    },
  });
  if (activity.enabled) opsStream = opsStream === "off" ? "starting" : opsStream;
  if (plan.opsDigests) opsRuntime = await startOpsRuntime({
    config: opsConfig,
    activity: opsActivity,
    alerts: opsAlerts,
    store,
    startedAtMs: health.startedAtMs,
    diskPath: path.dirname(env.databasePath),
    recoveryPath: recoveryPathBeside(env.databasePath),
    streamLabel: () => opsStream,
    tokenExpiresAt: () => client.tokenExpiresAtMs(),
    seasons: opsConfig.seasonsEnabled
      ? new Seasons(store.db, { timezone: opsConfig.timezone, reset: opsConfig.seasonReset })
      : undefined,
    authorized: (conversationId) => store.isChatAuthorized(conversationId),
    send: async (conversationId, text) => {
      await xClient.sendMessage(conversationId, text);
    },
    canary: async () => {
      try {
        await client.getMe();
        return true;
      } catch {
        return false;
      }
    },
    reconnect: () => {
      activityRuntime?.stream?.reconnect();
      void chatPoller?.kick();
    },
    exit: (code) => shutdown(code),
  });
  if (plan.telegramControl || plan.telegramAlerts) controlPanel = startTelegramControl({
    config: controlConfig,
    sender: rawAlerts,
    gate: alertGate,
    quiet: quietHours,
    fetchImpl: fetch,
    context: {
      config: controlConfig,
      env: process.env,
      store,
      quiet: quietHours,
      activity: opsActivity,
      startedAtMs: health.startedAtMs,
      streamLabel: () => opsStream,
      streamHealth: () => signalFromRuntime(opsStream, streamLiveness.lastByteAt),
      tokenExpiresAt: () => client.tokenExpiresAtMs(),
      reauthNeeded: () => fs.existsSync(reauthMarkerPath(env.tokenPath)),
      keys: () => chatService?.publicKeyHealth(),
      authorized: (conversationId) => store.isChatAuthorized(conversationId),
      sendGroup: (conversationId, text, caption) => xClient.sendMessage(conversationId, text, caption),
      exit: (code) => shutdown(code),
      seasonsEnabled: opsConfig.seasonsEnabled,
      seasonReset: opsConfig.seasonReset,
      backupCommand: opsConfig.backupCommand,
      backupTimeoutMs: opsConfig.backupTimeoutMs,
      diskPath: path.dirname(env.databasePath),
      profileConfigured: Boolean(env.imagineChromeProfile),
      cdpConfigured: Boolean(env.imagineBrowserCdpUrl),
      onBackupFailed: () => {
        void opsAlerts.backupFailed();
      },
      welcomeCatchup: {
        yamlMs: activity.pollIntervalMs,
        envMs: env.chatPollIntervalMs,
        activityOn,
        apply(ms) {
          const effect = commitWelcomeCatchup(chatPoller, ms, { activityOn });
          if (effect === "live") log.info(`Welcome catch-up interval is now ${Math.floor(ms)}ms.`);
          return effect;
        },
      },
    },
  });
  const pageOn =
    opsConfig.dashboardHttp &&
    Boolean(opsConfig.dashboardToken) &&
    opsConfig.dashboardToken!.length >= DASHBOARD_TOKEN_MIN;
  if (plan.opsDigests) {
    log.info(
      pageOn
        ? "Status page is bound to localhost and requires a token."
        : "Status page is off. The console screen reads a local file and does not listen.",
    );
    log.info(
      alertSender.enabled
        ? controlConfig.enabled
          ? "Operator alerts use the control bot."
          : "Operator alerts are on."
        : "Operator alerts are off.",
    );
  } else {
    log.info("Archive-only mode: ops digests, the status page, and operator alerts are not started.");
  }
  if (!resumedFromHeal && plan.telegramAlerts) void opsAlerts.startup();

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}

async function openChatService(
  env: Env,
  client: LiveXClient,
  store: Store,
  botUserId: string,
  listen: ReturnType<typeof resolveChatListen>,
): Promise<ChatService | undefined> {
  if (!listen.enabled) return undefined;
  try {
    const opened = await openChatCipher({
      userId: botUserId,
      keysPath: env.chatKeysPath,
      pin: env.chatPin,
      loadPublicKeys: () => client.getUserPublicKeys(botUserId),
    });
    const keyFile = readKeyFile(env.chatKeysPath);
    if (!keyFile) {
      throw new Error(
        `Chat identity opened but ${env.chatKeysPath} is missing, so decrypt cannot move off the main thread.`,
      );
    }
    const cipher = await attachDecryptWorker(opened, {
      privateKeysB64: keyFile.private_keys_b64,
      version: keyFile.version,
      userId: keyFile.user_id,
    });
    log.info("Chat decrypt runs on a worker thread. Encrypt stays with the loaded identity.");
    if (listen.policy.mode === "all") {
      const denied = [...listen.policy.deny];
      log.info(
        denied.length > 0
          ? `X Chat listen mode: every encrypted group this account is in, except ${denied.join(", ")}.`
          : "X Chat listen mode: every encrypted group this account is in.",
      );
    } else {
      log.info(`X Chat groups (allowlist): ${[...listen.policy.allow].join(", ")}`);
    }
    return new ChatService(chatHttpFromLive(client), cipher, store, {
      remoteKeyCachePath: env.chatRemoteKeysPath,
      publicKeySummaryIntervalMs:
        env.chatPublicKeysSummaryMinutes === undefined
          ? undefined
          : env.chatPublicKeysSummaryMinutes * 60_000,
      ownerId: env.botOwnerId,
      globalAdminIds: env.adminIds,
      ...(env.archiveOnly
        ? {
            archiveCursor: true,
            archiveDecryptRetryPolls: env.archiveDecryptRetryPolls,
            archiveDecryptRetryMs: env.archiveDecryptRetryMinutes * 60_000,
          }
        : {}),
    });
  } catch (error) {
    if (!listen.implicitAll) throw error;
    log.error(
      "Chat identity could not be opened, so encrypted groups will not be moderated. Classic group DM polling stays on the default. Fix the key file or set CHAT_PIN, or set CHAT_LISTEN=off.",
      error,
    );
    return undefined;
  }
}

async function startActivityRuntime(options: {
  env: Env;
  client: LiveXClient;
  chat: ChatService;
  engine: ModerationEngine;
  botUserId: string;
  enabled: boolean;
  transport: "stream" | "webhook" | "both";
  subscribe: boolean;
  bearerToken?: string;
  webhookPort: number;
  webhookPath: string;
  webhookSpoolDir?: string;
  webhookPublicUrl?: string;
  health: RuntimeHealth;
  policy: ChatListenPolicy;
  onSeen?: (conversationId: string, eventId: string | undefined) => void;
  onRetry?: (conversationId: string, event: import("./types.js").DmEvent) => void;
  onStreamBytes?: () => void;
  /** A JSON payload, not a blank keepalive line. */
  onStreamEvent?: () => void;
  onStreamConnected?: () => void;
  onStreamReconnecting?: () => void;
}): Promise<{ stop(): void; webhook?: ActivityWebhook; stream?: ActivityStreamHandle } | undefined> {
  if (!options.enabled) return undefined;
  options.health.markActivityEnabled();
  const intake = new ChatActivityIntake(
    options.chat,
    options.engine,
    options.policy,
    options.onSeen,
    options.onRetry,
  );

  if (options.subscribe) {
    try {
      await ensureChatActivitySubscription(
        options.client,
        options.botUserId,
        options.bearerToken,
      );
    } catch (error) {
      log.error(
        "Could not ensure the chat.received subscription. List needs ACTIVITY_BEARER_TOKEN; create needs the user access token (scope dm.read). The Chat poller remains the catch-up path.",
        error,
      );
    }
  }

  let stream: ActivityStreamHandle | undefined;
  if (options.transport !== "webhook") {
    try {
      const streamToken = requireActivityAppBearer(options.bearerToken, "stream");
      log.info("Activity stream will use ACTIVITY_BEARER_TOKEN");
      log.info(
        "Activity stream uses its own HTTP/2 connection. Decrypt does not run on this thread.",
      );
      stream = startActivityStream({
        nextToken: async () => streamToken,
        open: (token, signal) => options.client.openActivityStream(token, signal),
        onEvent: async (body) => {
          options.onStreamEvent?.();
          await intake.handle(body);
        },
        onState: (state, detail) => options.health.noteActivityStream(state, detail),
        onBytes: options.onStreamBytes,
        onConnected: () => {
          options.onStreamConnected?.();
          if (!options.subscribe) return;
          void ensureChatActivitySubscription(
            options.client,
            options.botUserId,
            options.bearerToken,
          ).catch((error: unknown) => {
            log.error(
              "Could not confirm chat.received after the Activity stream connected.",
              error,
            );
          });
        },
        onReconnecting: options.onStreamReconnecting,
      });
    } catch (error) {
      options.health.noteActivityStream("degraded", "not started");
      log.error(error instanceof Error ? error.message : String(error));
    }
  }

  let webhook: ActivityWebhook | undefined;
  if (options.transport !== "stream") {
    if (!options.env.clientSecret) {
      options.health.noteActivityWebhook("degraded", "not started");
      log.error(
        "Activity webhook transport needs CLIENT_SECRET to answer CRC checks. The webhook server was not started.",
      );
    } else {
      webhook = await startActivityWebhook({
        port: options.webhookPort,
        path: options.webhookPath,
        host: options.env.activityWebhookHost,
        spoolDir: options.webhookSpoolDir,
        clientSecret: options.env.clientSecret,
        onEvent: (body) => intake.handle(body),
      });
      options.health.noteActivityWebhook("ok", "webhook");
      if (options.webhookPublicUrl) {
        log.info(
          `Register this HTTPS URL with POST /2/webhooks (app-only bearer): ${options.webhookPublicUrl}`,
        );
      } else {
        log.info(
          "Set ACTIVITY_WEBHOOK_URL to the public HTTPS URL X should call, then POST /2/webhooks with the app bearer. The local server only receives events after that registration and a chat.received subscription.",
        );
      }
    }
  }

  log.info(
    "Activity push is on. The Chat poller is a slow catch-up, not the realtime path. Sends, key fetches, and that fallback poll can still return 429/402.",
  );

  return {
    webhook,
    stream,
    stop() {
      stream?.stop();
    },
  };
}

function buildLlmClient(env: Env, defaults: DefaultsConfig): { client?: LlmClient; mode: string } {
  if (defaults.llm?.enabled === false) {
    return { mode: "off" };
  }

  const resolved = resolveLlmConnection({
    provider: env.llmProvider,
    yamlProvider: defaults.llm?.provider,
    yamlModel: defaults.llm?.model,
    llmModel: env.llmModel,
    llmApiKey: env.llmApiKey,
    xaiApiKey: env.xaiApiKey,
    openaiApiKey: env.openaiApiKey,
    llmBaseUrl: env.llmBaseUrl,
    openaiBaseUrl: env.openaiBaseUrl,
  });

  if (!resolved.ok) {
    if (resolved.fatal) {
      throw new Error(resolved.message);
    }
    log.warn(`${resolved.message} !ask / @bot will explain how to configure it.`);
    return { mode: "off" };
  }

  const connection = resolved.connection;
  if (connection.requiresNetworkToPc && isLoopback(connection.baseUrl)) {
    log.info(
      "Local LLM base URL is loopback (127.0.0.1/localhost). If the bot is not running on the same PC as Ollama/LM Studio, set LLM_BASE_URL to that machine's reachable address.",
    );
  }
  log.info(
    `LLM enabled (provider=${connection.provider} model=${connection.model} base=${connection.baseUrl})`,
  );
  return {
    client: new OpenAiCompatibleClient({
      apiKey: connection.apiKey,
      baseUrl: connection.baseUrl,
      model: connection.model,
    }),
    mode: `${connection.provider} ${connection.model}`,
  };
}

function historyRetentionSentence(maxMessages: number, maxDays: number): string {
  if (!chatHistoryHasRetentionLimit(maxMessages, maxDays)) return "Retention is unlimited.";
  const parts: string[] = [];
  if (maxMessages > 0) parts.push(`${maxMessages} messages`);
  if (maxDays > 0) parts.push(`${maxDays} days`);
  return `Retention cap ${parts.join(" and ")} per conversation.`;
}

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

main().catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error), error);
  process.exit(1);
});
