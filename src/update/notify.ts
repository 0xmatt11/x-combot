import fs from "node:fs";
import path from "node:path";
import { formatReleaseLabel, shortSha } from "./semver.js";

export type AlertKind = "update" | "rollback" | "failure" | "skip";

export interface AlertEvent {
  kind: AlertKind;
  version?: string;
  sha?: string;
  summary: string;
}

/**
 * Owner and chat alerts. A later ops module can be passed as `extra`
 * without this package importing it.
 */
export interface OpsNotifier {
  notify(event: AlertEvent): Promise<void>;
}

export function formatAlert(event: AlertEvent): string {
  const label = formatReleaseLabel(event.version);
  const commit = event.sha ? shortSha(event.sha) : "";
  const who = label && commit ? `${label} (${commit})` : label || commit || "the current version";
  if (event.kind === "update") return `x-combot ${who} is running. ${event.summary}`.trim();
  if (event.kind === "rollback") return `Rolled back to ${who}. ${event.summary}`.trim();
  if (event.kind === "skip") return `Update skipped. ${event.summary}`.trim();
  return `Update failed. ${event.summary}`.trim();
}

export function createOpsNotifier(options: {
  logFile: string;
  outboxDir: string;
  telegram?: { token: string; chatId: string; fetchImpl?: typeof fetch };
  extra?: OpsNotifier;
}): OpsNotifier {
  return {
    async notify(event) {
      const text = formatAlert(event);
      appendLog(options.logFile, text);
      await enqueueOwnerNote(options.outboxDir, text);
      if (options.telegram?.token && options.telegram.chatId) {
        try {
          await sendTelegram(options.telegram, text);
          appendLog(options.logFile, "Alert sent.");
        } catch (error) {
          const message = error instanceof Error ? error.message : "alert failed";
          appendLog(options.logFile, message);
        }
      }
      if (options.extra) await options.extra.notify(event);
    },
  };
}

export function notifierFromEnv(logFile: string, outboxDir: string, env: NodeJS.ProcessEnv = process.env): OpsNotifier {
  const token = env.TELEGRAM_ALERT_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_ALERT_CHAT_ID?.trim();
  return createOpsNotifier({
    logFile,
    outboxDir,
    ...(token && chatId ? { telegram: { token, chatId } } : {}),
  });
}

export function appendLog(file: string, message: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = `[${new Date().toISOString()}] ${message.replace(/\s+/g, " ").trim()}\n`;
    fs.appendFileSync(file, line);
  } catch {
    // Logging must not block an update.
  }
}

export async function enqueueOwnerNote(outboxDir: string, text: string): Promise<void> {
  fs.mkdirSync(outboxDir, { recursive: true });
  const name = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`;
  const file = path.join(outboxDir, name);
  fs.writeFileSync(file, `${JSON.stringify({ text })}\n`, { mode: 0o600 });
}

export async function drainOwnerOutbox(
  outboxDir: string,
  send: (text: string) => Promise<void>,
): Promise<number> {
  if (!fs.existsSync(outboxDir)) return 0;
  const names = fs.readdirSync(outboxDir).filter((name) => name.endsWith(".json")).sort();
  let sent = 0;
  for (const name of names) {
    const file = path.join(outboxDir, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { text?: unknown };
      if (typeof raw.text === "string" && raw.text.trim()) {
        await send(raw.text.trim());
        sent += 1;
      }
      fs.unlinkSync(file);
    } catch {
      // Leave a file that failed to send so the next start can retry.
    }
  }
  return sent;
}

async function sendTelegram(
  telegram: { token: string; chatId: string; fetchImpl?: typeof fetch },
  text: string,
): Promise<void> {
  const fetchImpl = telegram.fetchImpl ?? fetch;
  const response = await fetchImpl(`https://api.telegram.org/bot${telegram.token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: telegram.chatId,
      text: text.slice(0, 3500),
      disable_web_page_preview: true,
    }),
  });
  if (!response.ok) {
    throw new Error(`Alert delivery failed (${response.status}).`);
  }
}
