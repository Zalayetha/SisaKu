import type { EmbeddingModel } from "@anvia/core/embeddings";
import type { McpServer } from "@anvia/core/mcp";
import type { ComputeCo2eOutput } from "@sisaku/impact-mcp";
import type { QueryWasteOutput } from "@sisaku/kitchen-mcp";
import type { DeletableKnowledgeStore } from "@sisaku/rag";
import { describe, expect, it, vi } from "vitest";
import type { AnalyzeOutput } from "./analyze";
import type { ForecastOutput } from "./forecast";
import type { IngestOutput } from "./ingest";
import type { RecommendOutput } from "./recommend";
import {
  ANALYZE_DEGRADED_NOTICE,
  createReportStep,
  FORECAST_DEGRADED_NOTICE,
  ESTIMATE_NOTE_ID,
  getCompletedWeeklyWindow,
  summarizeEmissionSources,
  verifyReportNumbers,
  type DailyBriefData,
  type WeeklyReportData,
} from "./report";
import type { Db, Tx } from "./runs";
import type { StepContext } from "./steps";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const OUTLET_ID = "22222222-2222-4222-8222-222222222222";
const ITEM_NASI_ID = "33333333-3333-4333-8333-333333333333";
const ITEM_AYAM_ID = "44444444-4444-4444-8444-444444444444";
const FORECAST_NASI_ID = "55555555-5555-4555-8555-555555555555";
const FORECAST_AYAM_ID = "66666666-6666-4666-8666-666666666666";
const REC_NASI_ID = "77777777-7777-4777-8777-777777777777";
const REC_AYAM_ID = "88888888-8888-4888-8888-888888888888";

type FakeDbState = {
  outletName: string;
  jobStatuses: Array<{ step: string; status: string }>;
  recommendationRows: Array<{
    id: string;
    forecastId: string;
    itemId: string;
    itemName: string;
    prepQty: number;
    confidence: number | null;
    status: "pending" | "approved" | "rejected" | "not_required";
  }>;
  weeklyAnalyzeRows?: Array<{
    businessDate: string;
    output: unknown;
  }>;
  deletedReports: unknown[];
  insertedReports: Record<string, unknown>[];
  ragIngestedUpdates: Array<{ set: Record<string, unknown>; where: unknown }>;
};

function makeFakeDb(state: FakeDbState): { db: Db; tx: Tx } {
  // Each select call in report.ts / report-verify.ts targets one of:
  // outlets (by id), pipeline_jobs (by runId), weekly analyze outputs (businessDate + output),
  // or recommendations joined with forecasts & menu_items.
  const selectImpl = (fields?: Record<string, unknown>) => ({
    from: () => {
      const keys = fields ? Object.keys(fields) : [];
      const resolveRows = () => {
        if (keys.includes("name") && keys.length === 1) {
          return Promise.resolve([{ name: state.outletName }]);
        }
        if (keys.includes("step") && keys.includes("status")) {
          return Promise.resolve(state.jobStatuses);
        }
        if (keys.includes("businessDate") && keys.includes("output")) {
          return Promise.resolve(state.weeklyAnalyzeRows ?? []);
        }
        return Promise.resolve(state.recommendationRows);
      };
      const chain = {
        innerJoin: () => chain,
        where: () => {
          const result = resolveRows();
          return Object.assign(result, {
            orderBy: () => resolveRows(),
          });
        },
      };
      return chain;
    },
  });

  const db = {
    select: vi.fn(selectImpl),
    update: vi.fn(() => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn(async (where: unknown) => {
          state.ragIngestedUpdates.push({ set, where });
        }),
      })),
    })),
  } as unknown as Db;

  const tx = {
    delete: vi.fn(() => ({
      where: vi.fn(async (clause: unknown) => {
        state.deletedReports.push(clause);
        state.insertedReports.length = 0;
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async (rows: Record<string, unknown> | Record<string, unknown>[]) => {
        const list = Array.isArray(rows) ? rows : [rows];
        state.insertedReports.push(...list);
      }),
    })),
  } as unknown as Tx;

  return { db, tx };
}

function makeFakeServers(handlers: {
  query_waste: (args: Record<string, unknown>) => QueryWasteOutput;
  compute_co2e: (args: Record<string, unknown>) => ComputeCo2eOutput;
}): readonly McpServer[] {
  const server = {
    name: "fake-mcp",
    tools: [
      {
        mcp: { remoteName: "query_waste" },
        call: async (args: Record<string, unknown>) => ({
          content: [{ type: "text", text: JSON.stringify(handlers.query_waste(args)) }],
        }),
      },
      {
        mcp: { remoteName: "compute_co2e" },
        call: async (args: Record<string, unknown>) => ({
          content: [{ type: "text", text: JSON.stringify(handlers.compute_co2e(args)) }],
        }),
      },
    ],
  } as unknown as McpServer;
  return [server];
}

function makeBaseContext(overrides?: {
  businessDate?: string;
  ingest?: IngestOutput;
  analyze?: AnalyzeOutput;
  forecast?: ForecastOutput;
  recommend?: RecommendOutput;
  dbState?: Partial<FakeDbState>;
  queryWaste?: QueryWasteOutput;
  computeCo2e?: ComputeCo2eOutput;
}) {
  const businessDate = overrides?.businessDate ?? "2026-06-05";
  const targetDate = "2026-06-06";

  const dbState: FakeDbState = {
    outletName: "Warung Nusantara Kemang",
    jobStatuses: [
      { step: "ingest", status: "succeeded" },
      { step: "analyze", status: "succeeded" },
      { step: "forecast", status: "succeeded" },
      { step: "recommend", status: "succeeded" },
    ],
    recommendationRows: [
      {
        id: REC_NASI_ID,
        forecastId: FORECAST_NASI_ID,
        itemId: ITEM_NASI_ID,
        itemName: "Nasi Goreng Kampung",
        prepQty: 45,
        confidence: 0.9,
        status: "not_required",
      },
      {
        id: REC_AYAM_ID,
        forecastId: FORECAST_AYAM_ID,
        itemId: ITEM_AYAM_ID,
        itemName: "Ayam Bakar Madu",
        prepQty: 20,
        confidence: 0.75,
        status: "pending",
      },
    ],
    deletedReports: [],
    insertedReports: [],
    ragIngestedUpdates: [],
    ...overrides?.dbState,
  };

  const { db, tx } = makeFakeDb(dbState);

  const queryWaste: QueryWasteOutput = overrides?.queryWaste ?? {
    outlet_id: OUTLET_ID,
    from: businessDate,
    to: businessDate,
    timezone: "Asia/Jakarta",
    group_by: "none",
    groups: [{ waste_kg: 3.5, entries: 2, portions: 14, cost_idr: 210000 }],
  };

  const computeCo2e: ComputeCo2eOutput = overrides?.computeCo2e ?? {
    outlet_id: OUTLET_ID,
    from: businessDate,
    to: businessDate,
    timezone: "Asia/Jakarta",
    totals: {
      waste_kg: 3.5,
      entries: 2,
      production_kg_co2e: 15.2,
      landfill_kg_co2e: 3.97,
      total_kg_co2e: 19.17,
    },
    by_category: [
      {
        food_category: "chicken",
        waste_kg: 2.5,
        entries: 1,
        production_kg_co2e: 15.2,
        landfill_kg_co2e: 2.84,
        total_kg_co2e: 18.04,
        source: "Our World in Data / IPCC 2006",
      },
    ],
    uncovered: [{ food_category: "sauce", waste_kg: 1.0, entries: 1 }],
    note: "Estimate: global default factors, applied to cooked waste weight. Not a certified figure.",
  };

  const queryWasteByItem: QueryWasteOutput = {
    outlet_id: OUTLET_ID,
    from: businessDate,
    to: businessDate,
    timezone: "Asia/Jakarta",
    group_by: "item",
    groups:
      queryWaste.groups.length > 0
        ? [
            {
              item_id: ITEM_AYAM_ID,
              item_name: "Ayam Bakar Madu",
              waste_kg: 2.5,
              entries: 1,
              portions: 10,
              cost_idr: 150000,
            },
          ]
        : [],
  };

  const servers = makeFakeServers({
    query_waste: (args) => (args.group_by === "item" ? queryWasteByItem : queryWaste),
    compute_co2e: () => computeCo2e,
  });

  const ingest: IngestOutput = overrides?.ingest ?? {
    items_on_menu: 2,
    sales: { items: 2, portions: 60 },
    prep: { items: 2, portions: 74 },
    waste: { entries: 2, weight_kg: 3.5 },
    gaps: [],
  };

  const analyze: AnalyzeOutput = overrides?.analyze ?? {
    waste_by_item: [
      {
        item_id: ITEM_AYAM_ID,
        item_name: "Ayam Bakar Madu",
        waste_kg: 2.5,
        portions: 10,
        cost_idr: 150000,
      },
    ],
    waste_by_cause: [{ cause: "over_prep", waste_kg: 2.5, portions: 10, cost_idr: 150000 }],
    spikes: [
      {
        item_id: ITEM_AYAM_ID,
        item_name: "Ayam Bakar Madu",
        waste_kg: 2.5,
        average_kg: 0.8,
        days_counted: 10,
        investigated: true,
        explanation: {
          kind: "over_prep",
          evidence: "Prep 40 porsi saat penjualan turun menjadi 25 porsi (source: prep_logs).",
        },
      },
    ],
  };

  const forecast: ForecastOutput = overrides?.forecast ?? {
    target_date: targetDate,
    weather: null,
    calendar_events: [],
    llm_called: true,
    adjusted_count: 1,
    items: [
      {
        forecast_id: FORECAST_NASI_ID,
        item_id: ITEM_NASI_ID,
        low_confidence: false,
        history_days: 4,
      },
      {
        forecast_id: FORECAST_AYAM_ID,
        item_id: ITEM_AYAM_ID,
        low_confidence: false,
        history_days: 3,
      },
    ],
  };

  const recommend: RecommendOutput = overrides?.recommend ?? {
    target_date: targetDate,
    total_items: 2,
    pending_approval_count: 1,
    items: [
      {
        recommendation_id: REC_NASI_ID,
        forecast_id: FORECAST_NASI_ID,
        item_id: ITEM_NASI_ID,
        usual_prep_qty: 42,
        change_pct: 7.1,
        requires_approval: false,
        reason: "Rata-rata 4 minggu terakhir stabil",
      },
      {
        recommendation_id: REC_AYAM_ID,
        forecast_id: FORECAST_AYAM_ID,
        item_id: ITEM_AYAM_ID,
        usual_prep_qty: 35,
        change_pct: -42.9,
        requires_approval: true,
        reason: "Kurangi prep setelah lonjakan waste kemarin",
      },
    ],
  };

  const saves: Array<(tx: Tx) => Promise<void>> = [];
  const afterSaves: Array<() => Promise<void>> = [];
  const context: StepContext = {
    run: {
      id: RUN_ID,
      outletId: OUTLET_ID,
      location: "Jakarta",
      timezone: "Asia/Jakarta",
      businessDate,
    },
    db,
    outputs: { ingest, analyze, forecast, recommend },
    servers,
    trace: {} as StepContext["trace"],
    observability: {} as StepContext["observability"],
    signal: new AbortController().signal,
    onSave(write) {
      saves.push(write);
    },
    afterSave(work) {
      afterSaves.push(work);
    },
  };

  return {
    context,
    dbState,
    async flushSaves() {
      for (const write of saves) {
        await write(tx);
      }
      for (const work of afterSaves) {
        await work();
      }
    },
  };
}

describe("createReportStep — daily brief", () => {
  it("generates a verified Bahasa Indonesia daily brief with CO2e estimate, spikes, and prep recommendations and persists idempotently via onSave", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    const step = createReportStep();

    const output = await step.run(context);
    await flushSaves();

    expect(output.reports).toHaveLength(1);
    expect(output.reports[0]?.kind).toBe("daily_brief");
    expect(output.reports[0]?.business_date).toBe("2026-06-05");
    expect(output.reports[0]?.period_start).toBe("2026-06-05");
    expect(output.reports[0]?.period_end).toBe("2026-06-05");
    expect(output.reports[0]?.verified_at).toBeTruthy();

    expect(dbState.deletedReports).toHaveLength(1);
    expect(dbState.insertedReports).toHaveLength(1);

    const saved = dbState.insertedReports[0]!;
    expect(saved.kind).toBe("daily_brief");
    expect(saved.verifiedAt).toBeInstanceOf(Date);

    const bodyText = String(saved.bodyText);
    const bodyMarkdown = String(saved.bodyMarkdown);
    const data = saved.structuredData as DailyBriefData;

    expect(bodyText).toContain("Warung Nusantara Kemang");
    expect(bodyText).toContain("Rp 210.000");
    expect(bodyText).toContain("3,5 kg");
    expect(bodyText).toContain("19,17 kg CO₂e");
    expect(bodyText.toLowerCase()).toContain("estimasi");
    expect(bodyText).toContain("Our World in Data / IPCC 2006");
    expect(bodyText).toContain("sauce");
    expect(bodyText).toContain("Ayam Bakar Madu");
    expect(bodyText).toContain("Prep 40 porsi saat penjualan turun menjadi 25 porsi");
    expect(bodyText).toContain("45 porsi");
    expect(bodyText).toContain("20 porsi");
    expect(bodyText).toContain("90%");
    expect(bodyText).toContain("75%");
    expect(bodyMarkdown).toContain("## ");
    expect(data.waste.co2e_kg_estimate).toBe(19.17);
    expect(data.pending_approval_count).toBe(1);
  });

  it("prints a reason once when every recommendation shares it, and each reason otherwise", async () => {
    const shared = "Eid al-Fitr reduces city outlet demand as customers travel.";
    const { context, dbState, flushSaves } = makeBaseContext({
      recommend: {
        target_date: "2026-06-06",
        total_items: 2,
        pending_approval_count: 1,
        items: [
          {
            recommendation_id: REC_NASI_ID,
            forecast_id: FORECAST_NASI_ID,
            item_id: ITEM_NASI_ID,
            usual_prep_qty: 42,
            change_pct: 7.1,
            requires_approval: false,
            reason: shared,
          },
          {
            recommendation_id: REC_AYAM_ID,
            forecast_id: FORECAST_AYAM_ID,
            item_id: ITEM_AYAM_ID,
            usual_prep_qty: 35,
            change_pct: -42.9,
            requires_approval: true,
            reason: shared,
          },
        ],
      },
    });
    await createReportStep().run(context);
    await flushSaves();

    const bodyText = String(dbState.insertedReports[0]!.bodyText);
    expect(bodyText).toContain(`Alasan (semua item): ${shared}`);
    expect(bodyText.split(shared)).toHaveLength(2);
    expect(bodyText).not.toContain("  Alasan:");
    expect(bodyText).toContain(`- Catatan: ${ESTIMATE_NOTE_ID}`);

    const distinct = makeBaseContext();
    await createReportStep().run(distinct.context);
    await distinct.flushSaves();
    const distinctText = String(distinct.dbState.insertedReports[0]!.bodyText);
    expect(distinctText).toContain("  Alasan: Rata-rata 4 minggu terakhir stabil");
    expect(distinctText).toContain("  Alasan: Kurangi prep setelah lonjakan waste kemarin");
    expect(distinctText).not.toContain("Alasan (semua item)");
  });

  it("includes degraded-step notices when Forecast or Analyze degraded to fallback", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      dbState: {
        jobStatuses: [
          { step: "ingest", status: "succeeded" },
          { step: "analyze", status: "degraded" },
          { step: "forecast", status: "degraded" },
          { step: "recommend", status: "succeeded" },
        ],
      },
    });
    const step = createReportStep();

    await step.run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    const bodyText = String(saved.bodyText);
    const bodyMarkdown = String(saved.bodyMarkdown);
    const data = saved.structuredData as DailyBriefData;

    expect(bodyText).toContain(FORECAST_DEGRADED_NOTICE);
    expect(bodyText).toContain(ANALYZE_DEGRADED_NOTICE);
    expect(bodyMarkdown).toContain(FORECAST_DEGRADED_NOTICE);
    expect(data.degraded_steps.map((d) => d.step)).toEqual(["analyze", "forecast"]);
  });

  it("prompts the manager to log waste when Ingest recorded a no_waste_logged gap with zero waste", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      ingest: {
        items_on_menu: 2,
        sales: { items: 2, portions: 60 },
        prep: { items: 2, portions: 60 },
        waste: { entries: 0, weight_kg: 0 },
        gaps: [{ type: "no_waste_logged" }],
      },
      analyze: { waste_by_item: [], waste_by_cause: [], spikes: [] },
      queryWaste: {
        outlet_id: OUTLET_ID,
        from: "2026-06-05",
        to: "2026-06-05",
        timezone: "Asia/Jakarta",
        group_by: "none",
        groups: [],
      },
      computeCo2e: {
        outlet_id: OUTLET_ID,
        from: "2026-06-05",
        to: "2026-06-05",
        timezone: "Asia/Jakarta",
        totals: {
          waste_kg: 0,
          entries: 0,
          production_kg_co2e: 0,
          landfill_kg_co2e: 0,
          total_kg_co2e: 0,
        },
        by_category: [],
        uncovered: [],
        note: "Estimate: global default factors.",
      },
    });
    const step = createReportStep();

    await step.run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    const bodyText = String(saved.bodyText);
    expect(bodyText).toContain("Belum ada catatan waste");
    expect(bodyText).toContain("Rp 0");
    expect(bodyText).toContain("0 kg CO₂e");
  });

  it("fails verifyReportNumbers when structured metrics or rendered text numbers disagree with live DB/MCP data", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    const step = createReportStep();

    await step.run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    const validData = saved.structuredData as DailyBriefData;
    const validText = String(saved.bodyText);
    const validMarkdown = String(saved.bodyMarkdown);

    // 1. Tamper with rendered IDR and portion count in bodyText
    const tamperedTextResult = await verifyReportNumbers({
      report: {
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        periodStart: "2026-06-05",
        periodEnd: "2026-06-05",
        bodyText: validText.replace("Rp 210.000", "Rp 999.000").replace("45 porsi", "450 porsi"),
        bodyMarkdown: validMarkdown,
        structuredData: validData,
      },
      db: context.db,
      servers: context.servers,
    });
    expect(tamperedTextResult.ok).toBe(false);
    expect(tamperedTextResult.mismatches.some((m) => m.includes("Rp 999.000"))).toBe(true);
    expect(tamperedTextResult.mismatches.some((m) => m.includes("450 porsi"))).toBe(true);

    // 2. Tamper with structured CO2e and cost_idr
    const tamperedDataResult = await verifyReportNumbers({
      report: {
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        periodStart: "2026-06-05",
        periodEnd: "2026-06-05",
        bodyText: validText,
        bodyMarkdown: validMarkdown,
        structuredData: {
          ...validData,
          waste: { ...validData.waste, cost_idr: 500000, co2e_kg_estimate: 99.99 },
          recommendations: validData.recommendations.map((r) =>
            r.recommendation_id === REC_NASI_ID ? { ...r, status: "approved" as const } : r,
          ),
        },
      },
      db: context.db,
      servers: context.servers,
    });
    expect(tamperedDataResult.ok).toBe(false);
    expect(tamperedDataResult.mismatches.some((m) => m.includes("waste.cost_idr mismatch"))).toBe(
      true,
    );
    expect(
      tamperedDataResult.mismatches.some((m) => m.includes("waste.co2e_kg_estimate mismatch")),
    ).toBe(true);
    expect(tamperedDataResult.mismatchFields).toContain("recommendations.status");
  });

  it("throws a safe error without business names or numbers and does not persist when live MCP re-query disagrees", async () => {
    let noneWasteCalls = 0;
    const { context, dbState, flushSaves } = makeBaseContext();
    const flakyServers = makeFakeServers({
      query_waste: (args) => {
        if (args.group_by === "item") {
          return {
            outlet_id: OUTLET_ID,
            from: "2026-06-05",
            to: "2026-06-05",
            timezone: "Asia/Jakarta",
            group_by: "item",
            groups: [
              {
                item_id: ITEM_AYAM_ID,
                item_name: "Ayam Bakar Madu",
                waste_kg: 2.5,
                entries: 1,
                portions: 10,
                cost_idr: 150000,
              },
            ],
          };
        }
        noneWasteCalls += 1;
        return {
          outlet_id: OUTLET_ID,
          from: "2026-06-05",
          to: "2026-06-05",
          timezone: "Asia/Jakarta",
          group_by: "none",
          // Second call (re-query in verifier) returns a different cost_idr
          groups: [
            {
              waste_kg: 3.5,
              entries: 2,
              portions: 14,
              cost_idr: noneWasteCalls === 1 ? 210000 : 350000,
            },
          ],
        };
      },
      compute_co2e: () => ({
        outlet_id: OUTLET_ID,
        from: "2026-06-05",
        to: "2026-06-05",
        timezone: "Asia/Jakarta",
        totals: {
          waste_kg: 3.5,
          entries: 2,
          production_kg_co2e: 15.2,
          landfill_kg_co2e: 3.97,
          total_kg_co2e: 19.17,
        },
        by_category: [],
        uncovered: [],
        note: "Estimate: global default factors.",
      }),
    });

    const step = createReportStep();
    let caught: Error | undefined;
    try {
      await step.run({ ...context, servers: flakyServers });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toMatch(/failed deterministic verification/i);
    expect(caught?.message).toContain("waste.cost_idr");
    expect(caught?.message).not.toContain("210000");
    expect(caught?.message).not.toContain("350000");
    expect(caught?.message).not.toContain("Ayam");
    expect(caught?.message).not.toContain("Warung");

    await flushSaves();
    expect(dbState.insertedReports).toHaveLength(0);
  });

  it("renders a clean Bahasa Indonesia fallback when an unexplained spike has no evidence string", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      analyze: {
        waste_by_item: [
          {
            item_id: ITEM_AYAM_ID,
            item_name: "Ayam Bakar Madu",
            waste_kg: 2.5,
            portions: 10,
            cost_idr: 150000,
          },
        ],
        waste_by_cause: [{ cause: "over_prep", waste_kg: 2.5, portions: 10, cost_idr: 150000 }],
        spikes: [
          {
            item_id: ITEM_AYAM_ID,
            item_name: "Ayam Bakar Madu",
            waste_kg: 2.5,
            average_kg: 0.8,
            days_counted: 10,
            investigated: false,
            explanation: { kind: "unexplained" },
          },
        ],
      },
    });
    const step = createReportStep();

    await step.run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    expect(String(saved.bodyText)).not.toContain("undefined");
    expect(String(saved.bodyMarkdown)).not.toContain("undefined");
    expect(String(saved.bodyText)).toContain("Belum dapat dijelaskan");
  });

  it("replaces the prior report row idempotently when the Report step is retried for the same run", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    const step = createReportStep();

    const first = await step.run(context);
    await flushSaves();
    expect(dbState.insertedReports).toHaveLength(1);

    const second = await step.run(context);
    await flushSaves();
    expect(dbState.deletedReports.length).toBeGreaterThanOrEqual(2);
    expect(dbState.insertedReports).toHaveLength(1);
    expect(dbState.insertedReports[0]?.id).toBe(second.reports[0]?.report_id);
    expect(second.reports[0]?.report_id).not.toBe(first.reports[0]?.report_id);
  });

  it("fails verifyReportNumbers when rendered entry count, day count, percentage, or pending count is tampered", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    const step = createReportStep();

    await step.run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    const validData = saved.structuredData as DailyBriefData;
    const validText = String(saved.bodyText);
    const validMarkdown = String(saved.bodyMarkdown);

    const tampered = await verifyReportNumbers({
      report: {
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        periodStart: "2026-06-05",
        periodEnd: "2026-06-05",
        bodyText: validText
          .replace("2 entri", "9 entri")
          .replace("dari 10 hari", "dari 99 hari")
          .replace("90%", "12%")
          .replace("Menunggu persetujuan: 1 item", "Menunggu persetujuan: 8 item"),
        bodyMarkdown: validMarkdown,
        structuredData: validData,
      },
      db: context.db,
      servers: context.servers,
    });

    expect(tampered.ok).toBe(false);
    expect(tampered.mismatchFields).toContain("bodyText.entries");
    expect(tampered.mismatchFields).toContain("bodyText.days_counted");
    expect(tampered.mismatchFields).toContain("bodyText.pct");
    expect(tampered.mismatchFields).toContain("bodyText.pending_approval_count");
  });

  it("does not false-positive when outlet names, menu item names, or multiline explanations contain unit-bearing numbers", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      dbState: {
        outletName: "Dapur Hemat Rp 15.000 (Diskon 50%)",
        recommendationRows: [
          {
            id: REC_NASI_ID,
            forecastId: FORECAST_NASI_ID,
            itemId: ITEM_NASI_ID,
            itemName: "Ayam Utuh 7 kg",
            prepQty: 45,
            confidence: 0.9,
            status: "not_required",
          },
          {
            id: REC_AYAM_ID,
            forecastId: FORECAST_AYAM_ID,
            itemId: ITEM_AYAM_ID,
            itemName: "Paket Rp 25.000 (5 porsi)",
            prepQty: 20,
            confidence: 0.75,
            status: "pending",
          },
        ],
      },
      analyze: {
        waste_by_item: [
          {
            item_id: ITEM_AYAM_ID,
            item_name: "Paket Rp 25.000 (5 porsi)",
            waste_kg: 2.5,
            portions: 10,
            cost_idr: 150000,
          },
        ],
        waste_by_cause: [{ cause: "over_prep", waste_kg: 2.5, portions: 10, cost_idr: 150000 }],
        spikes: [
          {
            item_id: ITEM_AYAM_ID,
            item_name: "Paket Rp 25.000 (5 porsi)",
            waste_kg: 2.5,
            average_kg: 0.8,
            days_counted: 10,
            investigated: true,
            explanation: {
              kind: "over_prep",
              evidence: "Baris 1: prep 40 porsi.\nBaris 2: sisa 9 kg senilai Rp 120.000 (80%).",
            },
          },
        ],
      },
    });

    const step = createReportStep();
    const output = await step.run(context);
    await flushSaves();

    expect(output.reports).toHaveLength(1);
    expect(dbState.insertedReports).toHaveLength(1);
    expect(String(dbState.insertedReports[0]?.bodyText)).toContain("Ayam Utuh 7 kg");
  });
});

describe("createReportStep — Telegram HTML", () => {
  it("persists the daily brief as a formatted Telegram HTML message", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    await createReportStep().run(context);
    await flushSaves();

    const parts = dbState.insertedReports[0]!.bodyHtml as string[];
    expect(parts).toHaveLength(1);
    const html = parts[0]!;

    expect(html.startsWith("<b>Ringkasan Pagi — Warung Nusantara Kemang</b>\n")).toBe(true);
    expect(html).toContain("<i>Tanggal data: 2026-06-05 · Rencana prep: 2026-06-06</i>");
    expect(html).toContain("🗑️ <b>Waste Kemarin</b>");
    expect(html).toContain("Biaya: <b>Rp 210.000</b>");
    expect(html).toContain("Berat: <b>3,5 kg</b> (2 entri)");
    expect(html).toContain("CO₂e: <b>19,17 kg CO₂e</b> (estimasi)");
    expect(html).toContain("📈 <b>Lonjakan Waste</b>");
    expect(html).toContain(
      "<b>Ayam Bakar Madu</b>: <b>2,5 kg</b> (rata-rata <b>0,8 kg</b> dari 10 hari)\n<i>Prep 40 porsi saat penjualan turun menjadi 25 porsi (source: prep_logs).</i>",
    );
    expect(html).toContain("🍳 <b>Rekomendasi Prep (2026-06-06)</b>");
    expect(html).toContain(
      "<b>Ayam Bakar Madu</b>: <b>20 porsi</b> 🔔 perlu persetujuan\nbiasa <b>35 porsi</b> · -42,9% · keyakinan 75%\n<i>Kurangi prep setelah lonjakan waste kemarin</i>",
    );
    expect(html).toContain(
      "⏳ Menunggu persetujuan: 1 item (perubahan >30%).".replace(">", "&gt;"),
    );
    // The CO₂e note and emission sources sit in a quiet italic footer at the end.
    expect(html.trimEnd().endsWith(`${ESTIMATE_NOTE_ID}</i>`)).toBe(true);
    expect(html).toContain("<i>Sumber faktor emisi: Our World in Data / IPCC 2006");
    expect(html).not.toContain(" | ");
  });

  it("escapes outlet names, item names and explanations so Telegram shows them as written", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      dbState: {
        outletName: "Dapur <Bu> Sri & Co",
        recommendationRows: [
          {
            id: REC_NASI_ID,
            forecastId: FORECAST_NASI_ID,
            itemId: ITEM_NASI_ID,
            itemName: "Nasi <b>Goreng</b>",
            prepQty: 45,
            confidence: 0.9,
            status: "not_required",
          },
        ],
      },
      analyze: {
        waste_by_item: [],
        waste_by_cause: [],
        spikes: [
          {
            item_id: ITEM_AYAM_ID,
            item_name: "Ayam & Sambal",
            waste_kg: 2.5,
            average_kg: 0.8,
            days_counted: 10,
            investigated: true,
            explanation: { kind: "over_prep", evidence: "Prep < penjualan? Tidak: prep > 40." },
          },
        ],
      },
    });
    await createReportStep().run(context);
    await flushSaves();

    const html = (dbState.insertedReports[0]!.bodyHtml as string[]).join("\n\n");
    expect(html).toContain("<b>Ringkasan Pagi — Dapur &lt;Bu&gt; Sri &amp; Co</b>");
    expect(html).toContain("<b>Nasi &lt;b&gt;Goreng&lt;/b&gt;</b>");
    expect(html).toContain("<b>Ayam &amp; Sambal</b>");
    expect(html).toContain("<i>Prep &lt; penjualan? Tidak: prep &gt; 40.</i>");
  });

  it("splits a long brief into messages under 4096 characters, only between whole items", async () => {
    const count = 40;
    const ids = Array.from({ length: count }, (_, i) => {
      const n = String(i).padStart(12, "0");
      return {
        rec: `77777777-7777-4777-8777-${n}`,
        forecast: `55555555-5555-4555-8555-${n}`,
        item: `33333333-3333-4333-8333-${n}`,
        name: `Menu ${String(i).padStart(2, "0")}`,
      };
    });
    const { context, dbState, flushSaves } = makeBaseContext({
      dbState: {
        recommendationRows: ids.map((id, i) => ({
          id: id.rec,
          forecastId: id.forecast,
          itemId: id.item,
          itemName: id.name,
          prepQty: 20 + i,
          confidence: 0.8,
          status: "not_required" as const,
        })),
      },
      recommend: {
        target_date: "2026-06-06",
        total_items: count,
        pending_approval_count: 0,
        items: ids.map((id, i) => ({
          recommendation_id: id.rec,
          forecast_id: id.forecast,
          item_id: id.item,
          usual_prep_qty: 20 + i,
          change_pct: 0,
          requires_approval: false,
          reason: `Alasan panjang untuk ${id.name}: `.padEnd(160, "penjualan stabil "),
        })),
      },
    });
    await createReportStep().run(context);
    await flushSaves();

    const parts = dbState.insertedReports[0]!.bodyHtml as string[];
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(4096);
      for (const tag of ["b", "i"]) {
        expect(part.split(`<${tag}>`).length).toBe(part.split(`</${tag}>`).length);
      }
    }
    expect(parts[0]!.startsWith("<b>Ringkasan Pagi")).toBe(true);
    // Every recommendation appears exactly once, in order, across the messages.
    const all = parts.join("\n\n");
    const positions = ids.map((id) => all.indexOf(`<b>${id.name}</b>`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // A continued section repeats its heading.
    expect(parts.filter((p) => p.includes("🍳 <b>Rekomendasi Prep")).length).toBeGreaterThan(1);
  });

  it("clips a very long explanation so every message fits, and the clipped brief still verifies", async () => {
    const longEvidence = "Prep 40 porsi saat penjualan turun menjadi 25 porsi. ".repeat(120);
    const { context, dbState, flushSaves } = makeBaseContext({
      analyze: {
        waste_by_item: [],
        waste_by_cause: [],
        spikes: [
          {
            item_id: ITEM_AYAM_ID,
            item_name: "Ayam Bakar Madu",
            waste_kg: 2.5,
            average_kg: 0.8,
            days_counted: 10,
            investigated: true,
            explanation: { kind: "over_prep", evidence: longEvidence },
          },
        ],
      },
    });
    await createReportStep().run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    const parts = saved.bodyHtml as string[];
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(4096);
    expect(parts.join("")).toContain("…</i>");
    expect(parts.join("")).not.toContain(longEvidence.trim());
    // The plain-text body keeps the full explanation.
    expect(String(saved.bodyText)).toContain(longEvidence.trim());
  });

  it("puts every Rupiah, kilogram and portion figure in bold", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    await createReportStep().run(context);
    await flushSaves();

    const html = (dbState.insertedReports[0]!.bodyHtml as string[]).join("\n\n");
    expect(html).toContain("(rata-rata <b>0,8 kg</b> dari 10 hari)");
    expect(html).toContain("biasa <b>35 porsi</b>");
    expect(html).toContain("Tanpa faktor emisi (tidak termasuk CO₂e): sauce (<b>1 kg</b>)");
  });

  it("fails verifyReportNumbers when a number in the HTML body is tampered", async () => {
    const { context, dbState, flushSaves } = makeBaseContext();
    await createReportStep().run(context);
    await flushSaves();

    const saved = dbState.insertedReports[0]!;
    const report = {
      runId: RUN_ID,
      outletId: OUTLET_ID,
      kind: "daily_brief" as const,
      periodStart: "2026-06-05",
      periodEnd: "2026-06-05",
      bodyText: String(saved.bodyText),
      bodyMarkdown: String(saved.bodyMarkdown),
      structuredData: saved.structuredData as DailyBriefData,
    };
    const parts = saved.bodyHtml as string[];

    const valid = await verifyReportNumbers({
      report: { ...report, bodyHtml: parts },
      db: context.db,
      servers: context.servers,
    });
    expect(valid.ok).toBe(true);

    const tampered = await verifyReportNumbers({
      report: {
        ...report,
        bodyHtml: parts.map((p) =>
          p
            .replace("<b>Rp 210.000</b>", "<b>Rp 999.000</b>")
            .replace("<b>45 porsi</b>", "<b>4 porsi</b>"),
        ),
      },
      db: context.db,
      servers: context.servers,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.mismatchFields).toContain("bodyHtml.idr");
    expect(tampered.mismatchFields).toContain("bodyHtml.porsi");
  });
});

describe("summarizeEmissionSources", () => {
  const seeded = (product: string) =>
    `Production: Our World in Data ghg-per-kg-poore (Poore & Nemecek 2018) product "${product}" per kg raw product. Landfill: 1.134 = DOC 0.15 x ... (IPCC 2019 Refinement Vol 5 Ch 3); see docs/decision/0011.`;

  it("names the seeded datasets once however many food categories cite them", () => {
    expect(summarizeEmissionSources([seeded("Rice"), seeded("Eggs"), seeded("Tofu")])).toBe(
      "Our World in Data (Poore & Nemecek 2018) untuk produksi; IPCC 2019 Refinement untuk emisi TPA",
    );
  });

  it("keeps any other source as written, once", () => {
    expect(
      summarizeEmissionSources([
        seeded("Rice"),
        "Our World in Data / IPCC 2006",
        "Our World in Data / IPCC 2006",
      ]),
    ).toBe(
      "Our World in Data (Poore & Nemecek 2018) untuk produksi; IPCC 2019 Refinement untuk emisi TPA; Our World in Data / IPCC 2006",
    );
  });
});

describe("getCompletedWeeklyWindow", () => {
  it("returns null on non-Sunday business dates and computes Mon-Sun ISO week across year boundaries", () => {
    expect(getCompletedWeeklyWindow("2026-11-28")).toBeNull(); // Saturday
    expect(getCompletedWeeklyWindow("2026-11-30")).toBeNull(); // Monday
    expect(getCompletedWeeklyWindow("2026-11-29")).toEqual({
      from: "2026-11-23",
      to: "2026-11-29",
      isoWeek: "2026-w48",
    });
    expect(getCompletedWeeklyWindow("2026-01-04")).toEqual({
      from: "2025-12-29",
      to: "2026-01-04",
      isoWeek: "2026-w01",
    });
    expect(getCompletedWeeklyWindow("2027-01-03")).toEqual({
      from: "2026-12-28",
      to: "2027-01-03",
      isoWeek: "2026-w53",
    });
  });
});

describe("createReportStep — weekly owner report", () => {
  const SUNDAY = "2026-11-29";
  const WEEK_START = "2026-11-23";
  const ITEM_SOTO_ID = "99999999-9999-4999-8999-999999999991";
  const ITEM_RENDANG_ID = "99999999-9999-4999-8999-999999999992";
  const ITEM_GADO_ID = "99999999-9999-4999-8999-999999999993";
  const ITEM_SATE_ID = "99999999-9999-4999-8999-999999999994";

  function makeSundayServers() {
    const itemStats = [
      {
        item_id: ITEM_RENDANG_ID,
        item_name: "Rendang Sapi",
        waste_kg: 4.0,
        entries: 4,
        portions: 16,
        cost_idr: 400000,
        co2e: 62.5,
        primaryCause: "spoilage",
      },
      // Tie on cost_idr (300000) with Ayam Bakar Madu: higher waste_kg (5.0 > 3.0) must rank higher.
      {
        item_id: ITEM_SOTO_ID,
        item_name: "Soto Betawi",
        waste_kg: 5.0,
        entries: 3,
        portions: 20,
        cost_idr: 300000,
        co2e: 21.0,
        primaryCause: "over_prep",
      },
      {
        item_id: ITEM_AYAM_ID,
        item_name: "Ayam Bakar Madu",
        waste_kg: 3.0,
        entries: 3,
        portions: 12,
        cost_idr: 300000,
        co2e: 18.5,
        primaryCause: "over_prep",
      },
      {
        item_id: ITEM_SATE_ID,
        item_name: "Sate Ayam",
        waste_kg: 2.2,
        entries: 2,
        portions: 11,
        cost_idr: 220000,
        co2e: 12.1,
        primaryCause: "plate_waste",
      },
      {
        item_id: ITEM_NASI_ID,
        item_name: "Nasi Goreng Kampung",
        waste_kg: 2.0,
        entries: 2,
        portions: 10,
        cost_idr: 150000,
        co2e: 6.4,
        primaryCause: "over_prep",
      },
      // 6th item — should be excluded from Top 5
      {
        item_id: ITEM_GADO_ID,
        item_name: "Gado-Gado",
        waste_kg: 1.0,
        entries: 1,
        portions: 5,
        cost_idr: 50000,
        co2e: 2.0,
        primaryCause: "expired",
      },
    ];

    return makeFakeServers({
      query_waste: (args) => {
        const filters = args.filters as {
          from: string;
          to: string;
          item_id?: string;
        };
        const groupBy = args.group_by as "none" | "item" | "cause" | "day";
        const isWeekly = filters.from === WEEK_START && filters.to === SUNDAY;

        if (!isWeekly) {
          if (groupBy === "item") {
            if (filters.from === "2026-11-25" && filters.to === "2026-11-25") {
              return {
                outlet_id: OUTLET_ID,
                from: filters.from,
                to: filters.to,
                timezone: "Asia/Jakarta",
                group_by: "item",
                groups: [
                  {
                    item_id: ITEM_RENDANG_ID,
                    item_name: "Rendang Sapi",
                    waste_kg: 2.1,
                    entries: 1,
                    portions: 8,
                    cost_idr: 210000,
                  },
                ],
              };
            }
            return {
              outlet_id: OUTLET_ID,
              from: filters.from,
              to: filters.to,
              timezone: "Asia/Jakarta",
              group_by: "item",
              groups: [
                {
                  item_id: ITEM_AYAM_ID,
                  item_name: "Ayam Bakar Madu",
                  waste_kg: 2.5,
                  entries: 1,
                  portions: 10,
                  cost_idr: 150000,
                },
              ],
            };
          }
          return {
            outlet_id: OUTLET_ID,
            from: filters.from,
            to: filters.to,
            timezone: "Asia/Jakarta",
            group_by: "none",
            groups: [{ waste_kg: 3.5, entries: 2, portions: 14, cost_idr: 210000 }],
          };
        }

        if (groupBy === "none") {
          return {
            outlet_id: OUTLET_ID,
            from: WEEK_START,
            to: SUNDAY,
            timezone: "Asia/Jakarta",
            group_by: "none",
            groups: [{ waste_kg: 17.2, entries: 15, portions: 74, cost_idr: 1420000 }],
          };
        }
        if (groupBy === "item") {
          return {
            outlet_id: OUTLET_ID,
            from: WEEK_START,
            to: SUNDAY,
            timezone: "Asia/Jakarta",
            group_by: "item",
            // Intentionally unsorted to prove deterministic ranking in report.ts
            groups: [
              itemStats[5]!,
              itemStats[2]!,
              itemStats[0]!,
              itemStats[4]!,
              itemStats[1]!,
              itemStats[3]!,
            ],
          };
        }
        if (groupBy === "cause" && filters.item_id) {
          const item = itemStats.find((i) => i.item_id === filters.item_id)!;
          return {
            outlet_id: OUTLET_ID,
            from: WEEK_START,
            to: SUNDAY,
            timezone: "Asia/Jakarta",
            group_by: "cause",
            groups: [
              {
                cause: item.primaryCause,
                waste_kg: item.waste_kg,
                entries: item.entries,
                portions: item.portions,
                cost_idr: item.cost_idr,
              },
            ],
          };
        }
        return {
          outlet_id: OUTLET_ID,
          from: WEEK_START,
          to: SUNDAY,
          timezone: "Asia/Jakarta",
          group_by: "cause",
          groups: [
            { cause: "over_prep", waste_kg: 10.0, entries: 8, portions: 42, cost_idr: 750000 },
            { cause: "spoilage", waste_kg: 4.0, entries: 4, portions: 16, cost_idr: 400000 },
            { cause: "plate_waste", waste_kg: 2.2, entries: 2, portions: 11, cost_idr: 220000 },
            { cause: "expired", waste_kg: 1.0, entries: 1, portions: 5, cost_idr: 50000 },
          ],
        };
      },
      compute_co2e: (args) => {
        const filters = args.filters as { from: string; to: string; item_id?: string };
        const isWeekly = filters.from === WEEK_START && filters.to === SUNDAY;
        if (!isWeekly) {
          return {
            outlet_id: OUTLET_ID,
            from: filters.from,
            to: filters.to,
            timezone: "Asia/Jakarta",
            totals: {
              waste_kg: 3.5,
              entries: 2,
              production_kg_co2e: 15.2,
              landfill_kg_co2e: 3.97,
              total_kg_co2e: 19.17,
            },
            by_category: [
              {
                food_category: "chicken",
                waste_kg: 2.5,
                entries: 1,
                production_kg_co2e: 15.2,
                landfill_kg_co2e: 2.84,
                total_kg_co2e: 18.04,
                source: "Our World in Data / IPCC 2006",
              },
            ],
            uncovered: [{ food_category: "sauce", waste_kg: 1.0, entries: 1 }],
            note: "Estimate: global default factors, applied to cooked waste weight. Not a certified figure.",
          };
        }
        if (filters.item_id) {
          const item = itemStats.find((i) => i.item_id === filters.item_id)!;
          return {
            outlet_id: OUTLET_ID,
            from: WEEK_START,
            to: SUNDAY,
            timezone: "Asia/Jakarta",
            totals: {
              waste_kg: item.waste_kg,
              entries: item.entries,
              production_kg_co2e: Number((item.co2e * 0.8).toFixed(2)),
              landfill_kg_co2e: Number((item.co2e * 0.2).toFixed(2)),
              total_kg_co2e: item.co2e,
            },
            by_category: [
              {
                food_category: "mixed",
                waste_kg: item.waste_kg,
                entries: item.entries,
                production_kg_co2e: Number((item.co2e * 0.8).toFixed(2)),
                landfill_kg_co2e: Number((item.co2e * 0.2).toFixed(2)),
                total_kg_co2e: item.co2e,
                source: "Our World in Data / IPCC 2006",
              },
            ],
            uncovered: [],
            note: "Estimate: global default factors, applied to cooked waste weight. Not a certified figure.",
          };
        }
        return {
          outlet_id: OUTLET_ID,
          from: WEEK_START,
          to: SUNDAY,
          timezone: "Asia/Jakarta",
          totals: {
            waste_kg: 17.2,
            entries: 15,
            production_kg_co2e: 100.5,
            landfill_kg_co2e: 22.0,
            total_kg_co2e: 122.5,
          },
          by_category: [
            {
              food_category: "beef",
              waste_kg: 4.0,
              entries: 4,
              production_kg_co2e: 55.0,
              landfill_kg_co2e: 7.5,
              total_kg_co2e: 62.5,
              source: "Our World in Data / IPCC 2006",
            },
          ],
          uncovered: [{ food_category: "sauce", waste_kg: 1.0, entries: 1 }],
          note: "Estimate: global default factors, applied to cooked waste weight. Not a certified figure.",
        };
      },
    });
  }

  it("generates both daily_brief and weekly_report on Sunday covering Mon-Sun with top 5 items, CO2e estimate, causes, and spikes", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      businessDate: SUNDAY,
      dbState: {
        weeklyAnalyzeRows: [
          {
            businessDate: "2026-11-25",
            output: {
              waste_by_item: [],
              waste_by_cause: [],
              spikes: [
                {
                  item_id: ITEM_RENDANG_ID,
                  item_name: "Rendang Sapi",
                  waste_kg: 2.1,
                  average_kg: 0.5,
                  days_counted: 12,
                  investigated: true,
                  explanation: {
                    kind: "spoilage",
                    evidence:
                      "Chiller suhu naik (chunk_id: storage-01, source_ref: recipes/storage.md).",
                  },
                },
              ],
            } satisfies AnalyzeOutput,
          },
        ],
      },
    });
    const sundayContext: StepContext = { ...context, servers: makeSundayServers() };

    const step = createReportStep();
    const output = await step.run(sundayContext);
    await flushSaves();

    expect(output.reports).toHaveLength(2);
    expect(output.reports.map((r) => r.kind)).toEqual(["daily_brief", "weekly_report"]);
    expect(output.reports[1]).toMatchObject({
      kind: "weekly_report",
      business_date: SUNDAY,
      period_start: WEEK_START,
      period_end: SUNDAY,
    });

    expect(dbState.insertedReports).toHaveLength(2);
    const weeklyRow = dbState.insertedReports.find((r) => r.kind === "weekly_report")!;
    expect(weeklyRow.verifiedAt).toBeInstanceOf(Date);
    expect(weeklyRow.ragIngestedAt).toBeNull();

    const weeklyData = weeklyRow.structuredData as WeeklyReportData;
    expect(weeklyData.iso_week).toBe("2026-w48");
    expect(weeklyData.top_items).toHaveLength(5);
    expect(weeklyData.top_items.map((i) => i.item_name)).toEqual([
      "Rendang Sapi",
      "Soto Betawi",
      "Ayam Bakar Madu",
      "Sate Ayam",
      "Nasi Goreng Kampung",
    ]);
    expect(weeklyData.top_items[0]).toMatchObject({
      cost_idr: 400000,
      waste_kg: 4.0,
      co2e_kg_estimate: 62.5,
      primary_cause: "spoilage",
    });

    const md = String(weeklyRow.bodyMarkdown);
    expect(md).toContain("## Ringkasan Waste Mingguan");
    expect(md).toContain("## 5 Menu Prioritas untuk Diperbaiki");
    expect(md).toContain("## Penyebab Waste Berulang");
    expect(md).toContain("## Lonjakan Waste Minggu Ini");
    expect(md).toContain("Rp 1.420.000");
    expect(md).toContain("17,2 kg");
    expect(md).toContain("122,5 kg CO₂e (estimasi)");
    expect(md).toContain("Our World in Data / IPCC 2006");
    expect(md).toContain("sauce (1 kg)");
    expect(md).toContain("chunk_id: storage-01");
    expect(md).not.toContain("Gado-Gado");
  });

  it("persists the weekly owner report as a formatted Telegram HTML message without pipes", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      businessDate: SUNDAY,
      dbState: {
        weeklyAnalyzeRows: [
          {
            businessDate: "2026-11-25",
            output: {
              waste_by_item: [],
              waste_by_cause: [],
              spikes: [
                {
                  item_id: ITEM_RENDANG_ID,
                  item_name: "Rendang Sapi",
                  waste_kg: 2.1,
                  average_kg: 0.5,
                  days_counted: 12,
                  investigated: true,
                  explanation: { kind: "spoilage", evidence: "Chiller suhu naik." },
                },
              ],
            } satisfies AnalyzeOutput,
          },
        ],
      },
    });
    await createReportStep().run({ ...context, servers: makeSundayServers() });
    await flushSaves();

    const weeklyRow = dbState.insertedReports.find((r) => r.kind === "weekly_report")!;
    const parts = weeklyRow.bodyHtml as string[];
    expect(parts).toHaveLength(1);
    const html = parts[0]!;

    expect(html.startsWith("<b>Laporan Mingguan Pemilik — Warung Nusantara Kemang</b>\n")).toBe(
      true,
    );
    expect(html).toContain(`<i>Periode: ${WEEK_START} s.d. ${SUNDAY} (2026-w48)</i>`);
    expect(html).toContain("🗑️ <b>Waste Minggu Ini</b>");
    expect(html).toContain("Biaya: <b>Rp 1.420.000</b>");
    expect(html).toContain("CO₂e: <b>122,5 kg CO₂e</b> (estimasi)");
    expect(html).toContain("🎯 <b>5 Menu Prioritas untuk Diperbaiki</b>");
    expect(html).toContain(
      "<b>1. Rendang Sapi</b>\n<b>Rp 400.000</b> · <b>4 kg</b> · <b>62,5 kg CO₂e</b> (estimasi) · Penyebab utama: Basi",
    );
    expect(html).toContain("🔁 <b>Penyebab Waste Berulang</b>");
    expect(html).toContain("📈 <b>Lonjakan Waste Minggu Ini</b>");
    expect(html).toContain(
      "<b>Rendang Sapi</b> (2026-11-25): <b>2,1 kg</b> (rata-rata <b>0,5 kg</b> dari 12 hari)\n<i>Chiller suhu naik.</i>",
    );
    expect(html.trimEnd().endsWith(`${ESTIMATE_NOTE_ID}</i>`)).toBe(true);
    expect(html).not.toContain(" | ");

    const tampered = await verifyReportNumbers({
      report: {
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "weekly_report",
        periodStart: WEEK_START,
        periodEnd: SUNDAY,
        bodyText: String(weeklyRow.bodyText),
        bodyMarkdown: String(weeklyRow.bodyMarkdown),
        bodyHtml: [html.replace("<b>Rp 400.000</b>", "<b>Rp 401.000</b>")],
        structuredData: weeklyRow.structuredData as WeeklyReportData,
      },
      db: context.db,
      servers: makeSundayServers(),
    });
    expect(tampered.mismatchFields).toContain("bodyHtml.idr");
  });

  it("fails verifyReportNumbers when weekly structured metrics, top-5 rank/cause, or rendered Markdown numbers are tampered", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({ businessDate: SUNDAY });
    const servers = makeSundayServers();
    const sundayContext: StepContext = { ...context, servers };

    const step = createReportStep();
    await step.run(sundayContext);
    await flushSaves();

    const weeklyRow = dbState.insertedReports.find((r) => r.kind === "weekly_report")!;
    const validData = weeklyRow.structuredData as WeeklyReportData;

    const tamperedData: WeeklyReportData = {
      ...validData,
      waste: { ...validData.waste, cost_idr: 9999999 },
      top_items: [
        { ...validData.top_items[0]!, primary_cause: "plate_waste", co2e_kg_estimate: 1.0 },
        ...validData.top_items.slice(1),
      ],
      spikes: validData.spikes.map((s, idx) => (idx === 0 ? { ...s, waste_kg: 99.0 } : s)),
    };

    const result = await verifyReportNumbers({
      report: {
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "weekly_report",
        periodStart: WEEK_START,
        periodEnd: SUNDAY,
        bodyText: String(weeklyRow.bodyText),
        bodyMarkdown: String(weeklyRow.bodyMarkdown).replace("Rp 1.420.000", "Rp 9.999.999"),
        structuredData: tamperedData,
      },
      db: context.db,
      servers,
    });

    expect(result.ok).toBe(false);
    expect(result.mismatchFields).toContain("waste.cost_idr");
    expect(result.mismatchFields).toContain("top_items.co2e_kg_estimate");
    expect(result.mismatchFields).toContain("top_items.primary_cause");
    expect(result.mismatchFields).toContain("spikes.waste_kg");
    expect(result.mismatchFields).toContain("bodyText.waste.cost_idr");
  });

  it("throws a safe ADR 0017 error without business names or numbers and persists nothing when 7-day live re-query disagrees", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({ businessDate: SUNDAY });
    let weeklyTotalCalls = 0;
    const baseServers = makeSundayServers();
    const baseQueryWaste = baseServers[0]!.tools.find((t) => t.mcp.remoteName === "query_waste")!;
    const baseComputeCo2e = baseServers[0]!.tools.find((t) => t.mcp.remoteName === "compute_co2e")!;

    const driftingServer = {
      name: "drifting-mcp",
      tools: [
        {
          mcp: { remoteName: "query_waste" },
          call: async (args: Record<string, unknown>) => {
            const filters = args.filters as { from: string; to: string };
            if (filters.from === WEEK_START && filters.to === SUNDAY && args.group_by === "none") {
              weeklyTotalCalls += 1;
              if (weeklyTotalCalls >= 2) {
                return {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        outlet_id: OUTLET_ID,
                        from: WEEK_START,
                        to: SUNDAY,
                        timezone: "Asia/Jakarta",
                        group_by: "none",
                        groups: [{ waste_kg: 99.9, entries: 15, portions: 74, cost_idr: 9999999 }],
                      }),
                    },
                  ],
                };
              }
            }
            return baseQueryWaste.call(args, {} as never);
          },
        },
        baseComputeCo2e,
      ],
    } as unknown as McpServer;

    const step = createReportStep();
    let caught: Error | undefined;
    try {
      await step.run({ ...context, servers: [driftingServer] });
    } catch (err) {
      caught = err as Error;
    }
    await flushSaves();

    expect(caught).toBeInstanceOf(Error);
    expect(caught!.message).toContain("waste.cost_idr");
    expect(caught!.message).toContain("waste.weight_kg");
    expect(caught!.message).not.toContain("Warung Nusantara");
    expect(caught!.message).not.toContain("9999999");
    expect(dbState.insertedReports).toHaveLength(0);
  });

  function makeFakeKnowledge(options?: { failUpsert?: Error }) {
    const upsert = vi.fn(async () => {
      if (options?.failUpsert) throw options.failUpsert;
    });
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
    const warn = vi.fn();
    return { knowledge: { store, embeddingModel, log: warn }, upsert, warn };
  }

  it("ingests the persisted weekly report into Qdrant weekly_reports via ingestReport with ISO week ID and records rag_ingested_at", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({ businessDate: SUNDAY });
    const { knowledge, upsert, warn } = makeFakeKnowledge();

    const step = createReportStep({ knowledge });
    const output = await step.run({ ...context, servers: makeSundayServers() });

    // Must not ingest before onSave commits
    expect(upsert).not.toHaveBeenCalled();

    await flushSaves();

    expect(output.reports).toHaveLength(2);
    expect(upsert).toHaveBeenCalledTimes(1);
    const upsertedDocs = (
      upsert.mock.calls[0] as unknown as [
        { documents: Array<{ id: string; metadata: Record<string, unknown> }> },
      ]
    )[0]!.documents;
    expect(upsertedDocs.length).toBeGreaterThanOrEqual(4);
    expect(upsertedDocs.every((d) => d.metadata.corpus === "weekly_reports")).toBe(true);
    expect(upsertedDocs.every((d) => d.metadata.outlet_id === OUTLET_ID)).toBe(true);
    expect(upsertedDocs.every((d) => d.metadata.is_shared === false)).toBe(true);
    expect(
      upsertedDocs.every((d) => String(d.metadata.source_ref).startsWith("2026-w48.md#")),
    ).toBe(true);

    expect(dbState.ragIngestedUpdates).toHaveLength(1);
    expect(dbState.ragIngestedUpdates[0]?.set.ragIngestedAt).toBeInstanceOf(Date);
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs a warning and keeps the weekly report persisted without failing when Qdrant/embedding throws", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({ businessDate: SUNDAY });
    const { knowledge, warn } = makeFakeKnowledge({
      failUpsert: new Error("Qdrant connection refused"),
    });

    const step = createReportStep({ knowledge });
    const output = await step.run({ ...context, servers: makeSundayServers() });
    await flushSaves();

    expect(output.reports).toHaveLength(2);
    expect(dbState.insertedReports).toHaveLength(2);
    expect(dbState.ragIngestedUpdates).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("2026-w48");
  });

  it("skips RAG ingestion cleanly on non-Sunday runs even when knowledge is configured", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({ businessDate: "2026-11-28" });
    const { knowledge, upsert } = makeFakeKnowledge();

    const step = createReportStep({ knowledge });
    const output = await step.run(context);
    await flushSaves();

    expect(output.reports).toHaveLength(1);
    expect(output.reports[0]?.kind).toBe("daily_brief");
    expect(upsert).not.toHaveBeenCalled();
    expect(dbState.ragIngestedUpdates).toHaveLength(0);
  });

  it("refreshes prior-day spike waste_kg from live per-date query_waste when late-night or backdated entries arrive after the 22:00 Analyze snapshot", async () => {
    const { context, dbState, flushSaves } = makeBaseContext({
      businessDate: SUNDAY,
      dbState: {
        weeklyAnalyzeRows: [
          {
            businessDate: "2026-11-25",
            output: {
              waste_by_item: [],
              waste_by_cause: [],
              spikes: [
                {
                  item_id: ITEM_RENDANG_ID,
                  item_name: "Rendang Sapi",
                  // Stale 22:00 snapshot value (1.5 kg); live query_waste for 2026-11-25 returns 2.1 kg
                  waste_kg: 1.5,
                  average_kg: 0.5,
                  days_counted: 12,
                  investigated: true,
                  explanation: {
                    kind: "spoilage",
                    evidence: "Chiller suhu naik (source_ref: recipes/storage.md).",
                  },
                },
                {
                  // Item whose waste entry was later reassigned/deleted (not present in live query)
                  item_id: ITEM_GADO_ID,
                  item_name: "Gado-Gado",
                  waste_kg: 1.2,
                  average_kg: 0.3,
                  days_counted: 10,
                  investigated: false,
                  explanation: { kind: "unexplained" },
                },
              ],
            } satisfies AnalyzeOutput,
          },
        ],
      },
    });

    const step = createReportStep();
    const output = await step.run({ ...context, servers: makeSundayServers() });
    await flushSaves();

    expect(output.reports).toHaveLength(2);
    const weeklyRow = dbState.insertedReports.find((r) => r.kind === "weekly_report")!;
    const weeklyData = weeklyRow.structuredData as WeeklyReportData;
    const wedSpike = weeklyData.spikes.find(
      (s) => s.business_date === "2026-11-25" && s.item_id === ITEM_RENDANG_ID,
    );
    expect(wedSpike?.waste_kg).toBe(2.1);
    expect(weeklyData.spikes.some((s) => s.item_id === ITEM_GADO_ID)).toBe(false);
    expect(String(weeklyRow.bodyMarkdown)).toContain("[2026-11-25] Rendang Sapi: 2,1 kg");
  });
});
