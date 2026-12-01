import type { EmbeddingModel } from "@anvia/core/embeddings";
import type { McpClientGroup } from "@anvia/mcp";
import { connectInMemoryServers } from "@sisaku/agents/testing";
import { reports, wasteEntries } from "@sisaku/db";
import type { DeletableKnowledgeStore } from "@sisaku/rag";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ids, setupTestDb, testDbUrl } from "../../../packages/kitchen-mcp/src/test-fixture";
import {
  createPipelineRuns,
  createPipelineWorker,
  defaultSteps,
  verifyReportNumbers,
  type DailyBriefData,
  type ReportOutput,
  type WeeklyReportData,
} from "./index";
import { testRedis, testRedisUrl } from "./testing/redis";
import { readRun } from "./testing/runs";
import { NO_ADJUSTMENTS_MODEL } from "./testing/steps";

describe.skipIf(!testDbUrl || !testRedisUrl)("Report step (integration)", () => {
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
  });

  afterAll(async () => {
    await runs?.close();
    await redis?.close();
    await mcp?.close();
    await pool?.end();
  });

  it("persists a verified daily brief matching live Postgres and MCP re-queries", async () => {
    const businessDate = "2026-07-10";
    await db.insert(wasteEntries).values({
      outletId: ids.outletA,
      itemId: ids.nasi,
      loggedAt: new Date(`${businessDate}T12:00:00+07:00`),
      weightKg: "1.500",
      portionCount: 5,
      cause: "over_prep",
      source: "text",
    });

    const { runId } = await runs.startManual({ outlet: ids.outletA, date: businessDate });
    const worker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: defaultSteps({ model: NO_ADJUSTMENTS_MODEL }),
    });

    try {
      let state = await readRun(db, runId);
      await expect
        .poll(
          async () => {
            state = await readRun(db, runId);
            return state.run.status;
          },
          { timeout: 10_000, interval: 50 },
        )
        .toBe("succeeded");

      const output = state.job("report").output as ReportOutput;
      expect(output.reports).toHaveLength(1);
      expect(output.reports[0]?.kind).toBe("daily_brief");

      const savedRows = await db.select().from(reports).where(eq(reports.runId, runId));
      expect(savedRows).toHaveLength(1);
      const saved = savedRows[0]!;
      expect(saved.verifiedAt).toBeInstanceOf(Date);
      expect(saved.bodyText.toLowerCase()).toContain("estimasi");

      const recheck = await verifyReportNumbers({
        report: {
          runId,
          outletId: ids.outletA,
          kind: "daily_brief",
          periodStart: saved.periodStart,
          periodEnd: saved.periodEnd,
          bodyText: saved.bodyText,
          bodyMarkdown: saved.bodyMarkdown,
          structuredData: saved.structuredData as DailyBriefData,
        },
        db,
        servers: mcp.servers,
      });
      expect(recheck).toEqual({ ok: true, mismatches: [], mismatchFields: [] });
    } finally {
      await worker.stop();
    }
  });

  it("generates, verifies, persists, and RAG-ingests the weekly owner report on a Sunday run", async () => {
    const sunday = "2026-07-12";
    await db.insert(wasteEntries).values([
      {
        outletId: ids.outletA,
        itemId: ids.rendang,
        loggedAt: new Date("2026-07-08T14:00:00+07:00"),
        weightKg: "1.200",
        portionCount: 10,
        cause: "spoilage",
        source: "text",
      },
      {
        outletId: ids.outletA,
        itemId: ids.nasi,
        loggedAt: new Date(`${sunday}T15:00:00+07:00`),
        weightKg: "2.000",
        portionCount: 10,
        cause: "over_prep",
        source: "text",
      },
    ]);

    const upsert = vi.fn(async () => undefined);
    const store = {
      upsert,
      inspect: vi.fn(async () => ({ items: [] })),
      delete: vi.fn(async () => undefined),
      search: vi.fn(async () => []),
    } as unknown as DeletableKnowledgeStore;
    const embeddingModel = {
      provider: "fake",
      modelId: "fake-embedding",
      dimensions: 3,
      embedTexts: vi.fn(async (texts: string[]) =>
        texts.map((text) => ({ document: text, vector: [0.1, 0.2, 0.3], dimensions: 3 })),
      ),
    } as unknown as EmbeddingModel;

    const { runId } = await runs.startManual({ outlet: ids.outletA, date: sunday });
    const worker = createPipelineWorker({
      db,
      servers: mcp.servers,
      redis: redis.redis,
      steps: defaultSteps({
        model: NO_ADJUSTMENTS_MODEL,
        knowledge: { store, embeddingModel },
      }),
    });

    try {
      let state = await readRun(db, runId);
      await expect
        .poll(
          async () => {
            state = await readRun(db, runId);
            return state.run.status;
          },
          { timeout: 10_000, interval: 50 },
        )
        .toBe("succeeded");

      const output = state.job("report").output as ReportOutput;
      expect(output.reports.map((r) => r.kind)).toEqual(["daily_brief", "weekly_report"]);

      const savedRows = await db.select().from(reports).where(eq(reports.runId, runId));
      expect(savedRows).toHaveLength(2);
      const weekly = savedRows.find((r) => r.kind === "weekly_report")!;
      expect(weekly.periodStart).toBe("2026-07-06");
      expect(weekly.periodEnd).toBe(sunday);
      expect(weekly.verifiedAt).toBeInstanceOf(Date);
      expect(weekly.ragIngestedAt).toBeInstanceOf(Date);
      expect(weekly.bodyMarkdown).toContain("## Ringkasan Waste Mingguan");
      expect(weekly.bodyMarkdown).toContain("## 5 Menu Prioritas untuk Diperbaiki");
      expect(upsert).toHaveBeenCalledTimes(1);

      const recheck = await verifyReportNumbers({
        report: {
          runId,
          outletId: ids.outletA,
          kind: "weekly_report",
          periodStart: weekly.periodStart,
          periodEnd: weekly.periodEnd,
          bodyText: weekly.bodyText,
          bodyMarkdown: weekly.bodyMarkdown,
          structuredData: weekly.structuredData as WeeklyReportData,
        },
        db,
        servers: mcp.servers,
      });
      expect(recheck).toEqual({ ok: true, mismatches: [], mismatchFields: [] });
    } finally {
      await worker.stop();
    }
  });
});
