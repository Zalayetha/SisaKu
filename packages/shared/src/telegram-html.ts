/**
 * Sending Telegram HTML through the Bot API directly (ADR 0026, ADR 0028): `@anvia/telegram`
 * never sets `parse_mode`, so formatted messages from the worker and the Copilot go through here.
 */

/** Telegram's limit on one message's text, in characters. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;

/** Escapes free text for Telegram HTML, which needs only `&`, `<` and `>` escaped. */
export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Telegram refused a formatted message (`400 can't parse entities` or `message is too long`), so
 * sending it again unchanged cannot help.
 */
export class TelegramFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramFormatError";
  }
}

/** Rate-limit retries per message, as `@anvia/telegram` makes for the messages it sends. */
const RATE_LIMIT_RETRIES = 3;
/** How long one `sendMessage` call may take before it is abandoned. */
const SEND_TIMEOUT_MS = 30_000;

/**
 * Sends one Telegram HTML message through the Bot API's `sendMessage` and returns its message id.
 * A 429 is waited out for Telegram's `retry_after` and tried again, up to `RATE_LIMIT_RETRIES`
 * times. Link previews are off, so a cited source does not add a large card under the reply.
 */
export async function sendTelegramHtml(options: {
  readonly fetch?: typeof globalThis.fetch;
  readonly token: string;
  readonly chatId: string;
  readonly text: string;
}): Promise<string | undefined> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchImpl(`https://api.telegram.org/bot${options.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: options.chatId,
        text: options.text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (response.ok) {
      // Telegram answers 200 only when it sent the message; an unreadable body must not resend it.
      const body = (await response.json().catch(() => ({}))) as {
        result?: { message_id?: number };
      };
      const id = body.result?.message_id;
      return id === undefined ? undefined : String(id);
    }
    const body = (await response.json().catch(() => ({}))) as {
      description?: string;
      parameters?: { retry_after?: number };
    };
    // Never put the token (part of the URL) in the error.
    const description = body.description ?? response.statusText;
    if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
      const waitSeconds = body.parameters?.retry_after ?? 1;
      await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
      continue;
    }
    if (response.status === 400 && /can't parse entities|message is too long/i.test(description)) {
      throw new TelegramFormatError(`Telegram sendMessage rejected the HTML: ${description}`);
    }
    throw new Error(`Telegram sendMessage failed (${response.status}): ${description}`);
  }
}
