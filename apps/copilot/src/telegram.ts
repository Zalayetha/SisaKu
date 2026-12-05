import {
  sendChannelMessage,
  type Channel,
  type ChannelAddress,
  type ChannelEvent,
} from "@anvia/channel";
import { TelegramFormatError } from "@sisaku/shared";
import { markdownToTelegramHtml, telegramHtmlToPlainText } from "./reply-html";
import type { TurnIO, TurnResult } from "./turn";

/** Sent when a reply or a tapped card's update could not be delivered, instead of silence (#53). */
export const DELIVERY_FAILED_TEXT = "Maaf, balasan gagal terkirim. Coba kirim lagi.";

/**
 * Thin adapter: Telegram in polling mode (ADR 0012), every event handed to the turn handler,
 * which may answer with a message (with buttons), a chart photo after it (ADR 0015), and edits of
 * earlier waste cards (ADR 0014). The channel is passed in, so tests can use a fake one.
 * Turns are serialised per conversation so chat history stays in order.
 */
export function createTelegramService(options: {
  channel: Channel;
  handleTurn: (event: ChannelEvent, io: TurnIO) => Promise<TurnResult>;
  /**
   * Sends Telegram HTML to a chat and returns the message id (ADR 0028). The channel cannot set
   * parse_mode; without this, model replies go out as written.
   */
  sendHtml?: (chatId: string, html: string) => Promise<string | undefined>;
  log?: (message: string, error?: unknown) => void;
}) {
  const log = options.log ?? ((message, error) => console.error(message, error ?? ""));
  const { channel } = options;
  const queues = new Map<string, Promise<void>>();

  async function handle(event: ChannelEvent) {
    if (event.type === "message-deleted") return;
    const address: ChannelAddress = {
      platform: event.platform,
      ...(event.accountId ? { accountId: event.accountId } : {}),
      conversationId: event.conversation.id,
      ...(event.conversation.threadId ? { threadId: event.conversation.threadId } : {}),
    };
    if (event.conversation.kind === "direct") {
      await channel.showTyping?.(address).catch(() => undefined);
    }
    const io: TurnIO = {};
    if (event.type === "message" && channel.loadAttachment) {
      const load = channel.loadAttachment.bind(channel);
      // Events come from this channel, so their raw payload is a Telegram update.
      const raw = event as Parameters<typeof load>[0];
      io.loadAttachment = (attachment) => load(raw, attachment);
    }
    const result = await options.handleTurn(event, io);
    if (result.type === "skip") return;
    try {
      await deliver(result, address);
    } catch (error) {
      log("Failed to deliver a Copilot reply", error);
      if (result.type === "reply") result.onFailed?.();
      await sendChannelMessage({
        channel,
        address,
        message: { text: DELIVERY_FAILED_TEXT },
      }).catch((e: unknown) => log("Failed to send the delivery failure notice", e));
    }
  }

  /** Sends a result, then reports it delivered (the turn writes chat history there). */
  async function deliver(result: Exclude<TurnResult, { type: "skip" }>, address: ChannelAddress) {
    let resentId: string | undefined;
    for (const edit of result.edits ?? []) {
      const message = { text: edit.text, ...(edit.actions ? { actions: edit.actions } : {}) };
      try {
        if (!channel.edit) throw new Error("This channel cannot edit messages");
        await channel.edit({ id: edit.messageId, address }, message);
      } catch (error) {
        log("Failed to edit a waste card", error);
        // Edits beside a reply touch older cards and are best-effort: they must not block it.
        // A tap's card update is the whole answer, and the tap has already changed the guess
        // (a cause chosen, the entry saved), so send the updated card as a new message; its
        // buttons carry the guess id and work from there. If that fails too, deliver fails.
        if (result.type === "edit") {
          resentId = (await sendChannelMessage({ channel, address, message })).at(-1)?.id;
        }
      }
    }
    if (result.type === "edit") result.onDelivered?.(resentId);
    if (result.type === "reply") {
      const sentId = await sendReply(result, address);
      result.onDelivered?.(sentId);
      // The chart follows the text; the text is already delivered, so a failure only logs.
      if (result.chart) {
        await sendChannelMessage({
          channel,
          address,
          message: {
            text: "",
            attachments: [
              {
                type: "image",
                mediaType: "image/png",
                filename: "grafik.png",
                size: result.chart.png.byteLength,
                source: { type: "data", data: result.chart.png.toString("base64") },
              },
            ],
          },
        }).catch((error: unknown) => log("Failed to send a chart", error));
      }
    }
  }

  /**
   * Sends a reply's text and returns the id of its last message. The model's Markdown goes out as
   * Telegram HTML; if Telegram rejects that HTML (or it is too long for one message), the same
   * words go out unformatted through the channel, which splits long text (ADR 0028).
   */
  async function sendReply(
    result: Extract<TurnResult, { type: "reply" }>,
    address: ChannelAddress,
  ): Promise<string | undefined> {
    // The direct sender takes a chat id only, so a reply in a forum topic stays on the channel.
    if (result.format === "markdown" && options.sendHtml && !result.actions && !address.threadId) {
      const html = markdownToTelegramHtml(result.text);
      try {
        return await options.sendHtml(address.conversationId, html);
      } catch (error) {
        if (!(error instanceof TelegramFormatError)) throw error;
        log("Telegram rejected a reply's HTML; sending it unformatted", error);
        const sent = await sendChannelMessage({
          channel,
          address,
          message: { text: telegramHtmlToPlainText(html) },
        });
        return sent.at(-1)?.id;
      }
    }
    const sent = await sendChannelMessage({
      channel,
      address,
      message: { text: result.text, ...(result.actions ? { actions: result.actions } : {}) },
    });
    return sent.at(-1)?.id;
  }

  return {
    /** Validates the token with getMe, then polls. */
    async start() {
      await channel.start((event) => {
        const key = event.conversation.id;
        const next = (queues.get(key) ?? Promise.resolve()).then(() => handle(event));
        const settled = next.catch((error) => log("Copilot turn failed", error));
        queues.set(key, settled);
        void settled.then(() => {
          if (queues.get(key) === settled) queues.delete(key);
        });
        return Promise.resolve();
      });
    },
    async stop() {
      await channel.stop();
      await Promise.allSettled(queues.values());
    },
  };
}
