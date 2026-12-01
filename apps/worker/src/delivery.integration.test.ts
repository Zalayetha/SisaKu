import type { McpClientGroup } from "@anvia/mcp";
import { connectInMemoryServers } from "@sisaku/agents/testing";
import { reportDeliveries, reports, users, wasteEntries } from "@sisaku/db";
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ids, setupTestDb, testDbUrl } from "../../../packages/kitchen-mcp/src/test-fixture";
import {
  createPipelineRuns,
  createPipelineWorker,
  createReportDeliveryQueue,
  createReportDeliveryWorker,
  defaultSteps,
  FAILED_RUN_ALERT_JOB,
  failedRunAlertJobId,
  PermanentError,
  PIPELINE_QUEUE,
  queueOptions,
  REPORT_DELIVERY_QUEUE,
  type TelegramMessage,
  type TelegramSender,
} from "./index";
import { recordFailure } from "./records";
import { testRedis, testRedisUrl } from "./testing/redis";
import { readRun } from "./testing/runs";
import { NO_ADJUSTMENTS_MODEL } from "./testing/steps";

const MANAGER_ID = "00000000-0000-4000-8000-000000000311";
const OWNER_ID = "00000000-0000-4000-8000-000000000312";
const STAFF_TG_ID = "00000000-0000-4000-8000-000000000313";

describe.skipIf(!testDbUrl || !testRedisUrl)("Report Telegram delivery (integration)", () => {
  let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
  let pool: Awaited<ReturnType<typeof setupTestDb>>["pool"];
  let mcp: McpClientGroup;
  let redis: ReturnType<typeof testRedis>;
  let runs: ReturnType<typeof createPipelineRuns>;

  beforeAll(async () => {
    ({ db, pool } = await setupTestDb());
    mcp = await connectInMemoryServers(db);
    redis = testRedis();
    runs = createPipelineRuns({ db, redis: redis.redis, retryDelayMs: 20 });

    await db.insert(users).values([
      {
        id: MANAGER_ID,
        outletId: ids.outletA,
        name: "Manager A",
        role: "manager",
        telegramUserId: "tg-mgr-a",
      },
      {
        id: OWNER_ID,
        outletId: ids.outletA,
        name: "Owner A",
        role: "owner",
        telegramUserId: "tg-owner-a",
      },
      {
        id: STAFF_TG_ID,
        outletId: ids.outletA,
        name: "Staff With TG",
        role: "staff",
        telegramUserId: "tg-staff-a",
      },
    ]);
  });

  afterAll(async () => {
    await runs?.close();
    await redis?.close();
    await mcp?.close();
    await pool?.end();
  });

  it("enqueues separate report-delivery jobs after Sunday Report succeeds and routes daily_brief to manager and weekly_report to owner", async () => {
    const sunday = "2026-07-12";
    await db.insert(wasteEntries).values({
      outletId: ids.outletA,
      itemId: ids.nasi,
      loggedAt: new Date(`${sunday}T14:00:00+07:00`),
      weightKg: "1.400",
      portionCount: 7,
      cause: "over_prep",
      source: "text",
    });

    const delivered: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        delivered.push({ to, message });
      },
    };

    const deliveryQueue = createReportDeliveryQueue({ redis: redis.redis, retryDelayMs: 20 });
    const deliveryWorker = createReportDeliveryWorker({ db, redis: redis.redis, sender });
    const pipelineWorker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: defaultSteps({ model: NO_ADJUSTMENTS_MODEL }),
      delivery: deliveryQueue,
    });

    try {
      const { runId } = await runs.startManual({ outlet: ids.outletA, date: sunday });

      await expect
        .poll(async () => (await readRun(db, runId)).run.status, { timeout: 10_000, interval: 50 })
        .toBe("succeeded");

      const savedReports = await db.select().from(reports).where(eq(reports.runId, runId));
      expect(savedReports).toHaveLength(2);

      await expect
        .poll(
          async () => {
            const rows = await db
              .select({ status: reportDeliveries.status })
              .from(reportDeliveries);
            return rows.filter((r) => r.status === "sent").length;
          },
          { timeout: 10_000, interval: 50 },
        )
        .toBe(2);

      expect(delivered.some((d) => d.to === "tg-staff-a")).toBe(false);
      const mgrMessages = delivered.filter((d) => d.to === "tg-mgr-a");
      const ownerMessages = delivered.filter((d) => d.to === "tg-owner-a");
      expect(mgrMessages[0]?.message.text).toContain("Ringkasan Pagi");
      expect(ownerMessages).toHaveLength(1);
      expect(ownerMessages[0]?.message.text).toContain("Laporan Mingguan Pemilik");
    } finally {
      await pipelineWorker.stop();
      await deliveryWorker.stop();
      await deliveryQueue.close();
    }
  });

  it("never falls back to manager when delivering weekly_report and no owner has a telegram_user_id", async () => {
    const managerBId = "00000000-0000-4000-8000-000000000321";
    const ownerBId = "00000000-0000-4000-8000-000000000322";
    await db.insert(users).values([
      {
        id: managerBId,
        outletId: ids.outletB,
        name: "Manager B",
        role: "manager",
        telegramUserId: "tg-mgr-b",
      },
      {
        id: ownerBId,
        outletId: ids.outletB,
        name: "Owner B Without TG",
        role: "owner",
        telegramUserId: null,
      },
    ]);

    const delivered: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        delivered.push({ to, message });
      },
    };

    const deliveryQueue = createReportDeliveryQueue({ redis: redis.redis, retryDelayMs: 20 });
    const deliveryWorker = createReportDeliveryWorker({ db, redis: redis.redis, sender });
    const pipelineWorker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: defaultSteps({ model: NO_ADJUSTMENTS_MODEL }),
      delivery: deliveryQueue,
    });

    const inspectQueue = new Queue(REPORT_DELIVERY_QUEUE, queueOptions(redis.redis));
    try {
      const sunday = "2026-07-19";
      const { runId } = await runs.startManual({ outlet: ids.outletB, date: sunday });

      await expect
        .poll(async () => (await readRun(db, runId)).run.status, { timeout: 10_000, interval: 50 })
        .toBe("succeeded");

      const savedReports = await db.select().from(reports).where(eq(reports.runId, runId));
      const dailyReport = savedReports.find((r) => r.kind === "daily_brief")!;
      const weeklyReport = savedReports.find((r) => r.kind === "weekly_report")!;

      await expect
        .poll(
          async () => {
            const rows = await db
              .select({ status: reportDeliveries.status })
              .from(reportDeliveries)
              .where(eq(reportDeliveries.reportId, dailyReport.id));
            return rows.filter((r) => r.status === "sent").length;
          },
          { timeout: 10_000, interval: 50 },
        )
        .toBe(1);

      await expect
        .poll(async () => inspectQueue.getJobState(`report-delivery--${weeklyReport.id}`), {
          timeout: 10_000,
          interval: 50,
        })
        .toBe("completed");

      const weeklyDeliveries = await db
        .select()
        .from(reportDeliveries)
        .where(eq(reportDeliveries.reportId, weeklyReport.id));
      expect(weeklyDeliveries).toHaveLength(0);
      expect(delivered.some((d) => d.message.text.includes("Laporan Mingguan Pemilik"))).toBe(
        false,
      );
    } finally {
      await inspectQueue.close();
      await pipelineWorker.stop();
      await deliveryWorker.stop();
      await deliveryQueue.close();
    }
  });

  it("immediately delivers a sanitized Bahasa Indonesia alert to outlet managers when a pipeline run fails", async () => {
    const delivered: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        delivered.push({ to, message });
      },
    };

    const baseSteps = defaultSteps({ model: NO_ADJUSTMENTS_MODEL });
    const failingSteps = {
      ...baseSteps,
      report: {
        ...baseSteps.report,
        run: async () => {
          throw new PermanentError(
            "postgres://admin:supersecret@db.internal:5432/sisaku failed\n    at query (/app/packages/db/src/index.ts:42:11)",
          );
        },
      },
    };

    const deliveryQueue = createReportDeliveryQueue({ redis: redis.redis, retryDelayMs: 20 });
    const deliveryWorker = createReportDeliveryWorker({ db, redis: redis.redis, sender });
    const pipelineWorker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: failingSteps,
      delivery: deliveryQueue,
    });
    const inspectQueue = new Queue(REPORT_DELIVERY_QUEUE, queueOptions(redis.redis));
    const pipelineQueue = new Queue(PIPELINE_QUEUE, queueOptions(redis.redis));

    try {
      const { runId } = await runs.startManual({ outlet: ids.outletA, date: "2026-07-20" });

      await expect
        .poll(async () => (await readRun(db, runId)).run.status, { timeout: 10_000, interval: 50 })
        .toBe("failed");

      const firstFinishedAt = (await readRun(db, runId)).run.finishedAt;
      expect(firstFinishedAt).toBeInstanceOf(Date);

      const alertJobId = failedRunAlertJobId(runId, firstFinishedAt!);
      await expect
        .poll(async () => inspectQueue.getJobState(alertJobId), { timeout: 10_000, interval: 50 })
        .toBe("completed");

      const alertJob = await inspectQueue.getJob(alertJobId);
      expect(alertJob?.opts.delay ?? 0).toBe(0);

      // Replaying recordFailure on an already-failed run must not report a second transition.
      const replayed = await recordFailure(db, { runId, step: "report" }, "duplicate");
      expect(replayed).toBeUndefined();

      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.to).toBe("tg-mgr-a");
      const text = delivered[0]?.message.text ?? "";
      expect(text).toContain("2026-07-20");
      expect(text).toContain("Laporan (report)");
      expect(text).toContain("basis data");
      expect(text).not.toContain("supersecret");
      expect(text).not.toContain("postgres://");
      expect(text).not.toContain("/app/packages/db");

      // Retrying the failed job by hand and having it fail again must deliver a second alert.
      const failedReportJob = await pipelineQueue.getJob(`${runId}-report`);
      expect(failedReportJob).toBeDefined();
      await failedReportJob!.retry();

      await expect
        .poll(
          async () => {
            const current = (await readRun(db, runId)).run;
            return current.status === "failed" &&
              current.finishedAt &&
              current.finishedAt.getTime() > firstFinishedAt!.getTime()
              ? current.finishedAt
              : null;
          },
          { timeout: 10_000, interval: 50 },
        )
        .not.toBeNull();

      const secondFinishedAt = (await readRun(db, runId)).run.finishedAt!;
      await expect
        .poll(async () => inspectQueue.getJobState(failedRunAlertJobId(runId, secondFinishedAt)), {
          timeout: 10_000,
          interval: 50,
        })
        .toBe("completed");
      expect(delivered).toHaveLength(2);
    } finally {
      await pipelineQueue.close();
      await inspectQueue.close();
      await pipelineWorker.stop();
      await deliveryWorker.stop();
      await deliveryQueue.close();
    }
  });

  it("does not enqueue a failed-run alert when a step degrades via fallback and the run succeeds", async () => {
    const delivered: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        delivered.push({ to, message });
      },
    };

    const baseSteps = defaultSteps({ model: NO_ADJUSTMENTS_MODEL });
    const degradedSteps = {
      ...baseSteps,
      analyze: {
        ...baseSteps.analyze,
        run: async () => {
          throw new PermanentError("Simulated analyze outage");
        },
      },
    };

    const deliveryQueue = createReportDeliveryQueue({ redis: redis.redis, retryDelayMs: 20 });
    const deliveryWorker = createReportDeliveryWorker({ db, redis: redis.redis, sender });
    const pipelineWorker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: degradedSteps,
      delivery: deliveryQueue,
    });
    const inspectQueue = new Queue(REPORT_DELIVERY_QUEUE, queueOptions(redis.redis));

    try {
      const { runId } = await runs.startManual({ outlet: ids.outletA, date: "2026-07-21" });

      await expect
        .poll(async () => (await readRun(db, runId)).run.status, { timeout: 10_000, interval: 50 })
        .toBe("succeeded");

      const allJobs = await inspectQueue.getJobs([
        "completed",
        "waiting",
        "active",
        "delayed",
        "failed",
      ]);
      expect(
        allJobs.some(
          (job) =>
            job.name === FAILED_RUN_ALERT_JOB &&
            (job.data as { runId?: string } | undefined)?.runId === runId,
        ),
      ).toBe(false);
      expect(delivered.some((d) => d.message.text.includes("Pipeline Gagal"))).toBe(false);
    } finally {
      await inspectQueue.close();
      await pipelineWorker.stop();
      await deliveryWorker.stop();
      await deliveryQueue.close();
    }
  });

  it("completes the failed-run-alert job gracefully with a warning when TELEGRAM_BOT_TOKEN is unset", async () => {
    const warnings: string[] = [];
    const baseSteps = defaultSteps({ model: NO_ADJUSTMENTS_MODEL });
    const failingSteps = {
      ...baseSteps,
      report: {
        ...baseSteps.report,
        run: async () => {
          throw new PermanentError("Simulated report failure");
        },
      },
    };

    const deliveryQueue = createReportDeliveryQueue({ redis: redis.redis, retryDelayMs: 20 });
    const deliveryWorker = createReportDeliveryWorker({
      db,
      redis: redis.redis,
      sender: undefined,
      log: (message) => warnings.push(message),
    });
    const pipelineWorker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: failingSteps,
      delivery: deliveryQueue,
    });
    const inspectQueue = new Queue(REPORT_DELIVERY_QUEUE, queueOptions(redis.redis));

    try {
      const { runId } = await runs.startManual({ outlet: ids.outletA, date: "2026-07-22" });

      await expect
        .poll(async () => (await readRun(db, runId)).run.status, { timeout: 10_000, interval: 50 })
        .toBe("failed");

      const finishedAt = (await readRun(db, runId)).run.finishedAt!;
      await expect
        .poll(async () => inspectQueue.getJobState(failedRunAlertJobId(runId, finishedAt)), {
          timeout: 10_000,
          interval: 50,
        })
        .toBe("completed");

      expect(warnings.some((w) => w.includes("TELEGRAM_BOT_TOKEN"))).toBe(true);
    } finally {
      await inspectQueue.close();
      await pipelineWorker.stop();
      await deliveryWorker.stop();
      await deliveryQueue.close();
    }
  });
});
