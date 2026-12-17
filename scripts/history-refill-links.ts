import { requireArchiveOnlyScript, resolveActingUserId } from "../src/archive-mode.js";
import { createChatHistory } from "../src/bot/chat-history.js";
import { refillBlankArchiveLinks, refillLinksDelayMs } from "../src/cli/history-refill-links.js";
import { openChatCipher } from "../src/chat/identity.js";
import { chatHttpFromLive } from "../src/chat/live-http.js";
import { ChatService } from "../src/chat/service.js";
import { loadEnv } from "../src/env.js";
import { Store } from "../src/store.js";
import { LiveXClient, loadTokensFromDisk } from "../src/x/live-client.js";

/**
 * Fill shared-post, link, and card URLs into chat history rows that were stored
 * with blank text. Updates those rows. Does not insert a second copy.
 * GET /2/chat/conversations/:id/events only.
 *
 *   ARCHIVE_ONLY=true npm run history:refill-links
 */
async function main(): Promise<void> {
  requireArchiveOnlyScript("history:refill-links");
  const env = loadEnv(true);
  const disk = loadTokensFromDisk(env.tokenPath);
  const accessToken = env.accessToken ?? disk?.accessToken;
  if (!accessToken) {
    throw new Error("No user access token. Run `npm run oauth -- --readonly` first.");
  }
  const client = new LiveXClient({
    clientId: env.clientId,
    clientSecret: env.clientSecret,
    tokenPath: env.tokenPath,
    tokens: {
      accessToken,
      refreshToken: env.refreshToken ?? disk?.refreshToken,
      expiresAtMs: disk?.expiresAtMs,
      botUserId: env.botUserId ?? disk?.botUserId,
    },
  });
  const me = await client.getMe();
  const userId = resolveActingUserId(env.botUserId, me.id);
  const cipher = await openChatCipher({
    userId,
    keysPath: env.chatKeysPath,
    pin: env.chatPin,
    loadPublicKeys: () => client.getUserPublicKeys(userId),
  });
  const store = new Store(env.databasePath);
  const history = createChatHistory(store.db, { archiveLinks: true });
  const service = new ChatService(chatHttpFromLive(client), cipher, store, {
    remoteKeyCachePath: env.chatRemoteKeysPath,
  });
  const delayMs = refillLinksDelayMs();
  const result = await refillBlankArchiveLinks({
    history,
    delayMs,
    listPage: (conversationId, paginationToken) =>
      service.listHistory({
        conversationId,
        maxResults: 100,
        ...(paginationToken ? { paginationToken } : {}),
      }),
  });
  store.close();
  console.log(
    `Refilled attachment URLs. Conversations=${result.conversations} events=${result.scanned} updated=${result.updated}.`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
