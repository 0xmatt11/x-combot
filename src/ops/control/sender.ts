import type { TelegramSender } from "../telegram.js";
import { TelegramClient } from "./api.js";

/** One private message to each allowed user. The token is not logged. */
export function createFanoutSender(
  token: string,
  userIds: readonly string[],
  fetchImpl?: typeof fetch,
): TelegramSender {
  const client = new TelegramClient(token, fetchImpl);
  return {
    enabled: Boolean(token) && userIds.length > 0,
    async send(text: string): Promise<boolean> {
      let ok = false;
      for (const id of userIds) {
        const result = await client.sendMessage(id, text);
        if (result.ok) ok = true;
      }
      return ok;
    },
  };
}
