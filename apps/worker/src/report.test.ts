import type { McpServer } from "@anvia/core/mcp";
import type { ComputeCo2eOutput } from "@sisaku/impact-mcp";
import type { QueryWasteOutput } from "@sisaku/kitchen-mcp";
import { describe, expect, it, vi } from "vitest";
import type { AnalyzeOutput } from "./analyze";
import type { ForecastOutput } from "./forecast";
import type { IngestOutput } from "./ingest";
import type { RecommendOutput } from "./recommend";
import {
  ANALYZE_DEGRADED_NOTICE,
  createReportStep,
  FORECAST_DEGRADED_NOTICE,
  verifyReportNumbers,
  type DailyBriefData,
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
  deletedReports: unknown[];
  insertedReports: Record<string, unknown>[];
};

function makeFakeDb(state: FakeDbState): { db: Db; tx: Tx } {
  // Each select call in report.ts / report-verify.ts targets one of:
  // outlets (by id), pipeline_jobs (by runId), or recommendations joined with forecasts & menu_items.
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

  const db = { select: vi.fn(selectImpl) } as unknown as Db;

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
  };

  return {
    context,
    dbState,
    async flushSaves() {
      for (const write of saves) {
        await write(tx);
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
