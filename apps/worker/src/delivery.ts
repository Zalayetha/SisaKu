import { sendChannelMessage, type ChannelAddress } from "@anvia/channel";
import { telegram } from "@anvia/telegram";
import {
  forecasts,
  menuItems,
  recommendations,
  reportDeliveries,
  reports,
  users,
} from "@sisaku/db";
import { renderApprovalCard, type ApprovalCardAction } from "@sisaku/shared";
import { Queue, Worker, type Job } from "bullmq";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import * as z from "zod";
import {
  deliverFailedRunAlert,
  FAILED_RUN_ALERT_JOB,
  failedRunAlertJobData,
  failedRunAlertJobId,
  type FailedRunAlertJobData,
} from "./failure-alert";
import { finishedJobOptions, queueOptions, type PipelineRedis } from "./queue";
import { htmlToPlainText } from "./report-html";
import type { DailyBriefData } from "./report";
import type { Db } from "./runs";
import { within } from "./within";

/** Separate BullMQ queue for Telegram report delivery so Report step never sends messages (ADR 0022). */
export const REPORT_DELIVERY_QUEUE = "report-delivery";
export const DELIVERY_HOUR = 6;
export const DELIVERY_ATTEMPTS = 4;
const DELIVERY_BACKOFF_MS = 10_000;
const DELIVERY_STOP_WAIT_MS = 15_000;

/**
 * A message for the `TelegramSender`. `format: "html"` sends the text as Telegram HTML (ADR 0026)
 * and carries no buttons; otherwise the text is shown as written and may carry actions.
 */
export type TelegramMessage =
  | {
      readonly text: string;
      readonly actions?: readonly ApprovalCardAction[];
      readonly format?: undefined;
    }
  | {
      readonly text: string;
      readonly actions?: never;
      readonly format: "html";
    };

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

/** Injectable proactive Telegram sender seam (no polling). */
export type TelegramSender = {
  send(telegramUserId: string, message: TelegramMessage): Promise<void>;
};

export const reportDeliveryJobData = z.object({
  reportId: z.uuid(),
});
export type ReportDeliveryJobData = z.infer<typeof reportDeliveryJobData>;

export type EnqueueReportDeliveriesInput = {
  readonly trigger: string;
  readonly businessDate: string;
  readonly timezone: string;
  readonly reportIds: readonly string[];
};

export type ReportDeliveryQueue = {
  enqueueForRun(input: EnqueueReportDeliveriesInput): Promise<void>;
  enqueueFailedRunAlert(runId: string, failedAt: Date): Promise<void>;
  close(): Promise<void>;
};

function addDays(date: string, offset: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function timezoneOffsetMs(utcMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(utcMs));
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const localAsUtc = Date.UTC(
    num("year"),
    num("month") - 1,
    num("day"),
    num("hour"),
    num("minute"),
    num("second"),
  );
  return localAsUtc - utcMs;
}

/**
 * Computes the BullMQ delay (in ms) before delivering reports for a run (ADR 0022):
 * - Manual runs deliver immediately (`0`).
 * - Scheduled runs delay until 06:00 in `timezone` on the morning after `businessDate`,
 *   clamped to `0` if 06:00 has already passed.
 */
export function computeDeliveryDelayMs(options: {
  readonly trigger: string;
  readonly businessDate: string;
  readonly timezone: string;
  readonly now?: Date;
}): number {
  if (options.trigger !== "schedule") return 0;

  const deliveryDate = addDays(options.businessDate, 1);
  const [year, month, day] = deliveryDate.split("-").map(Number) as [number, number, number];
  const wallUtcMs = Date.UTC(year, month - 1, day, DELIVERY_HOUR, 0, 0);

  // Two-pass offset lookup handles DST boundaries accurately in any IANA timezone.
  const firstGuess = wallUtcMs - timezoneOffsetMs(wallUtcMs, options.timezone);
  const targetUtcMs = wallUtcMs - timezoneOffsetMs(firstGuess, options.timezone);
  const nowMs = (options.now ?? new Date()).getTime();
  return Math.max(0, targetUtcMs - nowMs);
}

/**
 * Creates a proactive Telegram sender via `@anvia/telegram` and `sendChannelMessage()` without
 * starting polling. Returns `undefined` and logs a warning when `TELEGRAM_BOT_TOKEN` is unset.
 */
export function createTelegramSender(
  env: NodeJS.ProcessEnv = process.env,
  log?: (message: string, error?: unknown) => void,
  options: { readonly fetch?: typeof globalThis.fetch } = {},
): TelegramSender | undefined {
  const warn = log ?? ((message, error) => console.warn(message, error ?? ""));
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    warn("TELEGRAM_BOT_TOKEN is not set; worker will skip Telegram report delivery.");
    return undefined;
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const channel = telegram({
    token,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    onError: (error, context) => warn(`Telegram ${context.operation} error`, error),
  });

  return {
    async send(telegramUserId, message) {
      if (message.format === "html") {
        // `@anvia/telegram` cannot set parse_mode, so formatted reports go to the Bot API directly.
        await sendHtmlMessage(fetchImpl, token, telegramUserId, message.text);
        return;
      }
      const address: ChannelAddress = {
        platform: "telegram",
        conversationId: telegramUserId,
      };
      await sendChannelMessage({
        channel,
        address,
        message: {
          text: message.text,
          ...(message.actions ? { actions: message.actions } : {}),
        },
      });
    },
  };
}

/** Rate-limit retries per message, as `@anvia/telegram` makes for the messages it sends. */
const RATE_LIMIT_RETRIES = 3;
/** How long one `sendMessage` call may take before it is abandoned. */
const SEND_TIMEOUT_MS = 30_000;

/**
 * Sends one Telegram HTML message through the Bot API's `sendMessage` (ADR 0026). A 429 is waited
 * out for Telegram's `retry_after` and tried again, up to `RATE_LIMIT_RETRIES` times.
 */
async function sendHtmlMessage(
  fetchImpl: typeof globalThis.fetch,
  token: string,
  chatId: string,
  text: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    // Telegram answers 200 only when it sent the message; an unreadable body must not resend it.
    if (response.ok) return;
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

/**
 * Sends a report's messages in order. If Telegram rejects one's HTML, that message and the rest go
 * out with the tags removed: the same layout, already verified as this plain text, and nothing
 * already sent is repeated. A rendering bug never costs the reader the report (ADR 0026).
 */
async function sendReportMessages(
  sender: TelegramSender,
  telegramUserId: string,
  messages: readonly TelegramMessage[],
  onFormatRejected: (error: TelegramFormatError) => void,
): Promise<void> {
  let plain = false;
  for (const message of messages) {
    if (plain && message.format === "html") {
      await sender.send(telegramUserId, { text: htmlToPlainText(message.text) });
      continue;
    }
    try {
      await sender.send(telegramUserId, message);
    } catch (error) {
      if (!(error instanceof TelegramFormatError) || message.format !== "html") throw error;
      onFormatRejected(error);
      plain = true;
      await sender.send(telegramUserId, { text: htmlToPlainText(message.text) });
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractDailyBriefContext(structuredData: unknown): {
  targetDate: string | undefined;
  recById: Map<string, { usual_prep_qty: number; change_pct: number | null; reason: string }>;
} {
  const recById = new Map<
    string,
    { usual_prep_qty: number; change_pct: number | null; reason: string }
  >();
  if (!structuredData || typeof structuredData !== "object") {
    return { targetDate: undefined, recById };
  }
  const data = structuredData as Partial<DailyBriefData>;
  for (const rec of data.recommendations ?? []) {
    recById.set(rec.recommendation_id, {
      usual_prep_qty: rec.usual_prep_qty,
      change_pct: rec.change_pct,
      reason: rec.reason,
    });
  }
  return { targetDate: data.target_date, recById };
}

async function upsertDelivery(
  db: Db,
  row: {
    reportId: string;
    recipientUserId: string;
    status: "sent" | "skipped" | "failed";
    attempts: number;
    sentAt: Date | null;
    error: string | null;
  },
): Promise<void> {
  await db
    .insert(reportDeliveries)
    .values({ ...row, channel: "telegram" })
    .onConflictDoUpdate({
      target: [reportDeliveries.reportId, reportDeliveries.recipientUserId],
      set: {
        status: row.status,
        attempts: row.attempts,
        sentAt: row.sentAt,
        error: row.error,
      },
    });
}

/**
 * Delivers one persisted report to its eligible Telegram recipients (`manager` for `daily_brief`
 * plus one approval card per `pending` recommendation; strictly `owner` for `weekly_report`).
 * Records per-recipient state in `report_deliveries` so retries skip already-`sent` recipients
 * and never double-send (ADR 0022).
 */
export async function deliverReport(options: {
  readonly db: Db;
  readonly reportId: string;
  readonly sender: TelegramSender | undefined;
  readonly log?: (message: string, error?: unknown) => void;
}): Promise<void> {
  const { db, reportId, sender } = options;
  const warn = options.log ?? ((message, error) => console.warn(message, error ?? ""));

  const [report] = await db
    .select({
      id: reports.id,
      runId: reports.runId,
      outletId: reports.outletId,
      kind: reports.kind,
      businessDate: reports.businessDate,
      bodyText: reports.bodyText,
      bodyHtml: reports.bodyHtml,
      structuredData: reports.structuredData,
    })
    .from(reports)
    .where(eq(reports.id, reportId));

  if (!report) {
    warn(`Report ${reportId} not found; skipping Telegram delivery.`);
    return;
  }

  // Daily briefs go to managers; weekly reports go strictly to owners (no fallback to manager).
  const targetRole = report.kind === "weekly_report" ? "owner" : "manager";

  const recipientRows = await db
    .select({
      id: users.id,
      telegramUserId: users.telegramUserId,
      name: users.name,
    })
    .from(users)
    .where(
      and(
        eq(users.outletId, report.outletId),
        eq(users.role, targetRole),
        isNotNull(users.telegramUserId),
      ),
    )
    .orderBy(asc(users.id));

  const recipients = recipientRows.filter(
    (u): u is typeof u & { telegramUserId: string } =>
      typeof u.telegramUserId === "string" && u.telegramUserId.trim().length > 0,
  );

  if (recipients.length === 0) {
    warn(
      `No ${targetRole} with telegram_user_id for outlet ${report.outletId}; skipping ${report.kind} delivery.`,
    );
    return;
  }

  const existingRows = await db
    .select({
      recipientUserId: reportDeliveries.recipientUserId,
      status: reportDeliveries.status,
      attempts: reportDeliveries.attempts,
    })
    .from(reportDeliveries)
    .where(eq(reportDeliveries.reportId, report.id));

  const existingByUser = new Map(existingRows.map((row) => [row.recipientUserId, row] as const));

  if (!sender) {
    warn(
      `TELEGRAM_BOT_TOKEN is not configured; skipping ${report.kind} delivery for report ${report.id}.`,
    );
    for (const recipient of recipients) {
      const existing = existingByUser.get(recipient.id);
      if (existing?.status === "sent") continue;
      await upsertDelivery(db, {
        reportId: report.id,
        recipientUserId: recipient.id,
        status: "skipped",
        attempts: existing?.attempts ?? 0,
        sentAt: null,
        error: "TELEGRAM_BOT_TOKEN not configured",
      });
    }
    return;
  }

  // For daily briefs, prepare one approval card per still-pending (>30%) recommendation.
  const approvalCards: TelegramMessage[] = [];
  if (report.kind === "daily_brief") {
    const pendingRows = await db
      .select({
        id: recommendations.id,
        itemName: menuItems.name,
        prepQty: recommendations.prepQty,
        confidence: recommendations.confidence,
        targetDate: forecasts.date,
      })
      .from(recommendations)
      .innerJoin(forecasts, eq(forecasts.id, recommendations.forecastId))
      .innerJoin(menuItems, eq(menuItems.id, forecasts.itemId))
      .where(and(eq(recommendations.runId, report.runId), eq(recommendations.status, "pending")))
      .orderBy(asc(menuItems.name), asc(recommendations.id));

    const briefContext = extractDailyBriefContext(report.structuredData);
    for (const rec of pendingRows) {
      const summary = briefContext.recById.get(rec.id);
      const card = renderApprovalCard({
        recommendationId: rec.id,
        itemName: rec.itemName,
        targetDate: briefContext.targetDate ?? rec.targetDate,
        prepQty: rec.prepQty,
        usualPrepQty: summary?.usual_prep_qty ?? rec.prepQty,
        changePct: summary?.change_pct ?? null,
        confidence: rec.confidence,
        reason: summary?.reason ?? null,
      });
      approvalCards.push(card);
    }
  }

  // Reports persisted before HTML delivery have no `body_html` and go out as plain text (ADR 0026).
  const reportMessages: TelegramMessage[] =
    report.bodyHtml && report.bodyHtml.length > 0
      ? report.bodyHtml.map((text) => ({ text, format: "html" as const }))
      : [{ text: report.bodyText }];

  let failedCount = 0;
  for (const recipient of recipients) {
    const existing = existingByUser.get(recipient.id);
    if (existing?.status === "sent") continue;

    const nextAttempts = (existing?.attempts ?? 0) + 1;
    try {
      await sendReportMessages(sender, recipient.telegramUserId, reportMessages, (error) =>
        warn(
          `Telegram rejected the HTML of report ${report.id}; sending the rest without formatting.`,
          error,
        ),
      );
      for (const card of approvalCards) {
        await sender.send(recipient.telegramUserId, card);
      }
      await upsertDelivery(db, {
        reportId: report.id,
        recipientUserId: recipient.id,
        status: "sent",
        attempts: nextAttempts,
        sentAt: new Date(),
        error: null,
      });
    } catch (error) {
      failedCount += 1;
      await upsertDelivery(db, {
        reportId: report.id,
        recipientUserId: recipient.id,
        status: "failed",
        attempts: nextAttempts,
        sentAt: null,
        error: messageOf(error),
      });
    }
  }

  if (failedCount > 0) {
    throw new Error(
      `Telegram delivery failed for ${failedCount} of ${recipients.length} recipient(s) on report ${report.id}`,
    );
  }
}

/** Creates the separate BullMQ queue used to enqueue delayed or immediate report delivery jobs. */
export function createReportDeliveryQueue(options: {
  readonly redis: PipelineRedis;
  readonly retryDelayMs?: number;
}): ReportDeliveryQueue {
  const queue = new Queue(REPORT_DELIVERY_QUEUE, {
    ...queueOptions(options.redis),
    defaultJobOptions: {
      attempts: DELIVERY_ATTEMPTS,
      backoff: { type: "exponential", delay: options.retryDelayMs ?? DELIVERY_BACKOFF_MS },
      ...finishedJobOptions,
    },
  });

  return {
    async enqueueForRun(input) {
      const delay = computeDeliveryDelayMs({
        trigger: input.trigger,
        businessDate: input.businessDate,
        timezone: input.timezone,
      });
      await Promise.all(
        input.reportIds.map((reportId) =>
          queue.add("deliver-report", { reportId } satisfies ReportDeliveryJobData, {
            jobId: `report-delivery--${reportId}`,
            delay,
          }),
        ),
      );
    },
    async enqueueFailedRunAlert(runId, failedAt) {
      await queue.add(FAILED_RUN_ALERT_JOB, { runId } satisfies FailedRunAlertJobData, {
        jobId: failedRunAlertJobId(runId, failedAt),
        delay: 0,
      });
    },
    async close() {
      await queue.close();
    },
  };
}

/** Creates the BullMQ worker that processes `report-delivery` and `failed-run-alert` jobs. */
export function createReportDeliveryWorker(options: {
  readonly db: Db;
  readonly redis: PipelineRedis;
  readonly sender: TelegramSender | undefined;
  readonly log?: (message: string, error?: unknown) => void;
}) {
  const log = options.log ?? ((message, error) => console.error(message, error ?? ""));

  async function processJob(job: Job) {
    if (job.name === FAILED_RUN_ALERT_JOB) {
      const parsed = failedRunAlertJobData.safeParse(job.data);
      if (!parsed.success) {
        log(`Invalid failed-run-alert job ${job.id}: ${parsed.error.message}`);
        return;
      }
      await deliverFailedRunAlert({
        db: options.db,
        runId: parsed.data.runId,
        sender: options.sender,
        log,
      });
      return;
    }

    const parsed = reportDeliveryJobData.safeParse(job.data);
    if (!parsed.success) {
      log(`Invalid report-delivery job ${job.id}: ${parsed.error.message}`);
      return;
    }
    await deliverReport({
      db: options.db,
      reportId: parsed.data.reportId,
      sender: options.sender,
      log,
    });
  }

  const worker = new Worker(REPORT_DELIVERY_QUEUE, processJob, {
    ...queueOptions(options.redis),
    concurrency: 2,
  });
  worker.on("error", (error) => log("Report delivery worker error", error));
  worker.on("failed", (job, error) => log(`Report delivery job ${job?.id} failed`, error));

  return {
    async stop(waitMs = DELIVERY_STOP_WAIT_MS): Promise<void> {
      const paused = await within(
        waitMs,
        worker.pause().then(() => true),
      );
      await worker.close(!paused);
    },
  };
}
