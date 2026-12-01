import {
  agentRuns,
  outlets,
  PIPELINE_STEPS,
  pipelineJobs,
  users,
  type PipelineStep,
} from "@sisaku/db";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import * as z from "zod";
import type { TelegramSender } from "./delivery";
import type { Db } from "./runs";

/** BullMQ job name on `REPORT_DELIVERY_QUEUE` for immediate failed-run manager alerts (ADR 0022). */
export const FAILED_RUN_ALERT_JOB = "failed-run-alert";

export const failedRunAlertJobData = z.object({
  runId: z.uuid(),
});
export type FailedRunAlertJobData = z.infer<typeof failedRunAlertJobData>;

/**
 * Deterministic BullMQ job ID per failure transition (`runId` + `failedAt`) so one transition
 * never double-enqueues an alert while a repeat failure after manual retry gets its own alert.
 */
export function failedRunAlertJobId(runId: string, failedAt: Date): string {
  return `${FAILED_RUN_ALERT_JOB}--${runId}--${failedAt.getTime()}`;
}

const STEP_LABELS: Record<PipelineStep, string> = {
  ingest: "Ingest",
  analyze: "Analisis",
  forecast: "Prakiraan",
  recommend: "Rekomendasi",
  report: "Laporan",
};

function isPipelineStep(value: string): value is PipelineStep {
  return (PIPELINE_STEPS as readonly string[]).includes(value);
}

/**
 * Maps raw worker/step errors into a closed set of safe Bahasa Indonesia summaries.
 * Never interpolates `rawError` directly so stack traces, SQL, or secrets cannot leak to Telegram.
 */
export function summarizeFailureReason(rawError: string | null | undefined): string {
  if (!rawError) {
    return "Terjadi kesalahan sistem internal. Silakan periksa log worker untuk detail.";
  }
  const normalized = rawError.toLowerCase();

  if (normalized.includes("fallback failed")) {
    return "Tahap utama dan cadangan sama-sama gagal diselesaikan.";
  }
  if (
    normalized.includes("time limit") ||
    normalized.includes("timeout") ||
    normalized.includes("timed out") ||
    normalized.includes("etimedout") ||
    normalized.includes("aborterror")
  ) {
    return "Proses melebihi batas waktu yang ditentukan.";
  }
  if (normalized.includes("interrupted") || normalized.includes("stalled")) {
    return "Proses terhenti sebelum selesai.";
  }
  if (
    normalized.includes("verification") ||
    normalized.includes("mismatch") ||
    normalized.includes("verify")
  ) {
    return "Verifikasi angka laporan tidak cocok dengan data terbaru.";
  }
  if (
    normalized.includes("postgres") ||
    normalized.includes("database") ||
    normalized.includes("sql") ||
    normalized.includes("econnrefused") ||
    normalized.includes("connection")
  ) {
    return "Gangguan koneksi atau akses basis data.";
  }
  if (
    normalized.includes("rate limit") ||
    normalized.includes("429") ||
    normalized.includes("503") ||
    normalized.includes("model") ||
    normalized.includes("llm") ||
    normalized.includes("openai") ||
    normalized.includes("anthropic") ||
    normalized.includes("gemini") ||
    normalized.includes("mcp") ||
    normalized.includes("tool")
  ) {
    return "Gangguan layanan AI atau alat internal.";
  }

  return "Terjadi kesalahan sistem internal. Silakan periksa log worker untuk detail.";
}

/** Renders the Bahasa Indonesia Telegram alert sent to outlet managers when a pipeline run fails. */
export function formatFailedRunAlert(input: {
  readonly outletName: string;
  readonly businessDate: string | null;
  readonly failedStep: PipelineStep | "unknown";
  readonly rawError: string | null;
}): string {
  const stepText =
    input.failedStep === "unknown"
      ? "Tidak diketahui"
      : `${STEP_LABELS[input.failedStep]} (${input.failedStep})`;
  const dateText = input.businessDate ?? "-";
  const reason = summarizeFailureReason(input.rawError);

  return [
    `⚠️ Peringatan Pipeline Gagal — ${input.outletName}`,
    `Tanggal bisnis: ${dateText}`,
    `Tahap gagal: ${stepText}`,
    `Ringkasan: ${reason}`,
    "",
    "Ringkasan pagi tidak dapat dibuat otomatis. Silakan jalankan ulang pipeline atau hubungi tim teknis.",
  ].join("\n");
}

function inferStepFromRunError(error: string | null): PipelineStep | "unknown" {
  if (!error) return "unknown";
  const prefix = error.split(":", 1)[0]?.trim();
  return prefix && isPipelineStep(prefix) ? prefix : "unknown";
}

/**
 * Loads a failed pipeline run from Postgres and sends an immediate Bahasa Indonesia alert
 * to all outlet `manager`s with a non-null `telegram_user_id` (ADR 0022).
 *
 * Gracefully skips with a warning log when `sender` is `undefined` (`TELEGRAM_BOT_TOKEN` unset)
 * or when no outlet manager has a `telegram_user_id`.
 */
export async function deliverFailedRunAlert(options: {
  readonly db: Db;
  readonly runId: string;
  readonly sender: TelegramSender | undefined;
  readonly log?: (message: string, error?: unknown) => void;
}): Promise<void> {
  const { db, runId, sender } = options;
  const warn = options.log ?? ((message, error) => console.warn(message, error ?? ""));

  const [run] = await db
    .select({
      id: agentRuns.id,
      outletId: outlets.id,
      outletName: outlets.name,
      businessDate: agentRuns.businessDate,
      status: agentRuns.status,
      error: agentRuns.error,
    })
    .from(agentRuns)
    .innerJoin(outlets, eq(outlets.id, agentRuns.outletId))
    .where(eq(agentRuns.id, runId));

  if (!run) {
    warn(`Failed-run alert skipped: pipeline run ${runId} not found.`);
    return;
  }

  if (run.status !== "failed") {
    warn(`Failed-run alert skipped: pipeline run ${runId} has status ${run.status}.`);
    return;
  }

  if (!sender) {
    warn(`TELEGRAM_BOT_TOKEN is not configured; skipping failed-run alert for run ${run.id}.`);
    return;
  }

  const [failedStepRow] = await db
    .select({
      step: pipelineJobs.step,
      error: pipelineJobs.error,
    })
    .from(pipelineJobs)
    .where(and(eq(pipelineJobs.runId, run.id), eq(pipelineJobs.status, "failed")))
    .limit(1);

  const managerRows = await db
    .select({
      id: users.id,
      telegramUserId: users.telegramUserId,
      name: users.name,
    })
    .from(users)
    .where(
      and(
        eq(users.outletId, run.outletId),
        eq(users.role, "manager"),
        isNotNull(users.telegramUserId),
      ),
    )
    .orderBy(asc(users.id));

  const managers = managerRows.filter(
    (u): u is typeof u & { telegramUserId: string } =>
      typeof u.telegramUserId === "string" && u.telegramUserId.trim().length > 0,
  );

  if (managers.length === 0) {
    warn(
      `No manager with telegram_user_id for outlet ${run.outletId}; skipping failed-run alert for run ${run.id}.`,
    );
    return;
  }

  const text = formatFailedRunAlert({
    outletName: run.outletName,
    businessDate: run.businessDate,
    failedStep: failedStepRow?.step ?? inferStepFromRunError(run.error),
    rawError: failedStepRow?.error ?? run.error,
  });

  let sentCount = 0;
  let failedCount = 0;
  for (const manager of managers) {
    try {
      await sender.send(manager.telegramUserId, { text });
      sentCount += 1;
    } catch (error) {
      failedCount += 1;
      warn(
        `Failed to send failed-run Telegram alert for run ${run.id} to manager ${manager.id}`,
        error,
      );
    }
  }

  // Rethrow only when every recipient failed so transient Telegram outages retry via BullMQ
  // without double-alerting managers who already received the message.
  if (sentCount === 0 && failedCount > 0) {
    throw new Error(
      `Failed-run Telegram alert failed for all ${failedCount} manager(s) on run ${run.id}`,
    );
  }
}
