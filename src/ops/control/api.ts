import type { PanelButton, PanelResult } from "./types.js";

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: {
    id?: string;
    from?: { id?: number };
    data?: string;
    message?: TelegramMessage;
  };
}

interface TelegramMessage {
  message_id?: number;
  from?: { id?: number };
  chat?: { id?: number; type?: string };
  text?: string;
}

export interface ApiResult {
  ok: boolean;
  status: number;
  result?: unknown;
  stop?: "unauthorized" | "conflict";
}

/**
 * Outbound Telegram Bot API only. The token stays in the request URL and is never logged.
 */
export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  getUpdates(offset: number, signal: AbortSignal): Promise<ApiResult> {
    return this.call(
      "getUpdates",
      { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
      signal,
      35_000,
    );
  }

  sendMessage(chatId: string, text: string, keyboard?: PanelButton[][]): Promise<ApiResult> {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(markup(keyboard) ? { reply_markup: markup(keyboard) } : {}),
    });
  }

  editMessage(chatId: string, messageId: number, text: string, keyboard?: PanelButton[][]): Promise<ApiResult> {
    return this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      disable_web_page_preview: true,
      ...(markup(keyboard) ? { reply_markup: markup(keyboard) } : {}),
    });
  }

  answer(callbackId: string, text?: string): Promise<ApiResult> {
    return this.call("answerCallbackQuery", {
      callback_query_id: callbackId,
      ...(text ? { text: text.slice(0, 180) } : {}),
    });
  }

  setCommands(): Promise<ApiResult> {
    return this.call("setMyCommands", {
      commands: [
        { command: "start", description: "Open the control panel" },
        { command: "menu", description: "Open the control panel" },
        { command: "help", description: "How this panel works" },
      ],
    });
  }

  deleteWebhook(): Promise<ApiResult> {
    return this.call("deleteWebhook", { drop_pending_updates: false });
  }

  private async call(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 8_000,
  ): Promise<ApiResult> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: combined,
      });
      if (response.status === 401) return { ok: false, status: 401, stop: "unauthorized" };
      if (response.status === 409) return { ok: false, status: 409, stop: "conflict" };
      let result: unknown;
      try {
        const parsed = (await response.json()) as { ok?: boolean; result?: unknown };
        result = parsed.result;
        return { ok: response.ok && parsed.ok !== false, status: response.status, result };
      } catch {
        return { ok: response.ok, status: response.status };
      }
    } catch {
      return { ok: false, status: 0 };
    }
  }
}

export function readUpdates(result: unknown): TelegramUpdate[] {
  if (!Array.isArray(result)) return [];
  const updates: TelegramUpdate[] = [];
  for (const row of result) {
    if (!row || typeof row !== "object") continue;
    const id = (row as { update_id?: unknown }).update_id;
    if (typeof id !== "number") continue;
    updates.push(row as TelegramUpdate);
  }
  return updates;
}

export async function deliver(client: TelegramClient, chatId: string, result: PanelResult, callbackId?: string): Promise<void> {
  if (callbackId) await client.answer(callbackId, result.answer);
  if (!result.text) return;
  const text = result.text.slice(0, 3500);
  const keyboard = sanitizeKeyboard(result.keyboard);
  if (result.editMessageId !== undefined) {
    const edited = await client.editMessage(chatId, result.editMessageId, text, keyboard);
    if (edited.ok) return;
  }
  await client.sendMessage(chatId, text, keyboard);
}

function markup(keyboard: PanelButton[][] | undefined): { inline_keyboard: { text: string; url?: string; callback_data?: string }[][] } | undefined {
  const rows = sanitizeKeyboard(keyboard);
  if (!rows || rows.length === 0) return undefined;
  return {
    inline_keyboard: rows.map((row) =>
      row.map((button) =>
        button.url ? { text: button.text, url: button.url } : { text: button.text, callback_data: button.data ?? "" },
      ),
    ),
  };
}

function sanitizeKeyboard(keyboard: PanelButton[][] | undefined): PanelButton[][] | undefined {
  if (!keyboard) return undefined;
  const rows: PanelButton[][] = [];
  for (const row of keyboard) {
    const buttons: PanelButton[] = [];
    for (const button of row) {
      const url = safeTelegramUrl(button.url);
      if (url) buttons.push({ text: button.text, url });
      else if (button.data && /^[a-f0-9]{16}$/.test(button.data)) buttons.push({ text: button.text, data: button.data });
    }
    if (buttons.length > 0) rows.push(buttons);
  }
  return rows;
}

function safeTelegramUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "t.me") return undefined;
    if (!/^\/[A-Za-z][A-Za-z0-9_]{4,31}$/.test(parsed.pathname)) return undefined;
    return `https://t.me${parsed.pathname}`;
  } catch {
    return undefined;
  }
}
