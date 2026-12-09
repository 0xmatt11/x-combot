/**
 * Optional operator alerts. Disabled when the token or chat id is unset.
 * Failures return false and do not include the request URL, which contains the token.
 */

export interface TelegramSender {
  enabled: boolean;
  send(text: string): Promise<boolean>;
}

const TEXT_MAX = 3_500;
const TIMEOUT_MS = 8_000;

export function createTelegramSender(options: {
  token?: string;
  chatId?: string;
  fetchImpl?: typeof fetch;
}): TelegramSender {
  const token = options.token?.trim();
  const chatId = options.chatId?.trim();
  if (!token || !chatId) return { enabled: false, send: async () => false };
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    enabled: true,
    async send(text: string): Promise<boolean> {
      const body = JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, TEXT_MAX),
        disable_web_page_preview: true,
      });
      try {
        const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
