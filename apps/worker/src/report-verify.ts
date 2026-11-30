import type { McpServer } from "@anvia/core/mcp";
import { callMcpTool } from "@sisaku/agents";
import { forecasts, recommendations, type PipelineStep } from "@sisaku/db";
import type { ComputeCo2eInput, ComputeCo2eOutput } from "@sisaku/impact-mcp";
import type { QueryWasteInput, QueryWasteOutput } from "@sisaku/kitchen-mcp";
import { eq } from "drizzle-orm";
import type { WasteSpike } from "./analyze";
import type { IngestGap } from "./ingest";
import type { Db } from "./runs";

export type DailyBriefSpike = WasteSpike;

export type DailyBriefRecommendation = {
  readonly recommendation_id: string;
  readonly forecast_id: string;
  readonly item_id: string;
  readonly item_name: string;
  readonly prep_qty: number;
  readonly usual_prep_qty: number;
  readonly change_pct: number | null;
  readonly confidence: number | null;
  readonly requires_approval: boolean;
  readonly status: "pending" | "approved" | "rejected" | "not_required";
  readonly reason: string;
};

export type DailyBriefData = {
  readonly kind: "daily_brief";
  readonly outlet_id: string;
  readonly outlet_name: string;
  readonly business_date: string;
  readonly target_date: string;
  readonly waste: {
    readonly entries: number;
    readonly weight_kg: number;
    readonly cost_idr: number;
    readonly co2e_kg_estimate: number;
    readonly co2e_production_kg: number;
    readonly co2e_landfill_kg: number;
    readonly emission_sources: readonly string[];
    readonly uncovered_categories: ReadonlyArray<{
      readonly food_category: string;
      readonly waste_kg: number;
      readonly entries: number;
    }>;
    readonly estimate_note: string;
  };
  readonly spikes: readonly DailyBriefSpike[];
  readonly recommendations: readonly DailyBriefRecommendation[];
  readonly pending_approval_count: number;
  readonly degraded_steps: ReadonlyArray<{
    readonly step: PipelineStep;
    readonly notice: string;
  }>;
  readonly gaps: readonly IngestGap[];
};

export type VerifiableReport = {
  readonly runId: string;
  readonly outletId: string;
  readonly kind: "daily_brief";
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bodyText: string;
  readonly bodyMarkdown: string;
  readonly structuredData: DailyBriefData;
};

export type ReportVerificationResult = {
  readonly ok: boolean;
  readonly mismatches: readonly string[];
  /** Field-only labels safe to include in step errors / Lens traces (ADR 0017). */
  readonly mismatchFields: readonly string[];
};

export function formatIdr(amount: number): string {
  return `Rp ${Math.round(amount).toLocaleString("id-ID")}`;
}

export function formatKg(kg: number): string {
  return `${kg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg`;
}

export function formatCo2e(kg: number): string {
  return `${kg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg CO₂e`;
}

export function formatConfidencePct(confidence: number): string {
  return `${Math.round(confidence * 100)}%`;
}

export function formatChangePct(changePct: number | null): string {
  if (changePct === null) return "baru";
  return `${changePct > 0 ? "+" : ""}${changePct.toLocaleString("id-ID", { maximumFractionDigits: 1 })}%`;
}

function parseIndonesianNumber(raw: string): number {
  const normalized = raw.replaceAll(".", "").replace(",", ".");
  return Number(normalized);
}

function closeEnough(actual: number, expected: number, tolerance: number): boolean {
  return Math.abs(actual - expected) <= tolerance;
}

/**
 * Checks that every unit-anchored metric rendered in `text` (Rp, kg CO₂e, kg, porsi, entri, hari,
 * %, item) matches one of the verified structured values, and that every required formatted metric
 * is present. Excludes free-text explanation/reason lines so narrative prose does not false-positive.
 */
function verifyRenderedText(
  label: "bodyText" | "bodyMarkdown",
  text: string,
  data: DailyBriefData,
  recordMismatch: (field: string, detail: string) => void,
): void {
  const requiredTokens: Array<{ field: string; token: string }> = [
    { field: `${label}.waste.cost_idr`, token: formatIdr(data.waste.cost_idr) },
    { field: `${label}.waste.weight_kg`, token: formatKg(data.waste.weight_kg) },
    { field: `${label}.waste.entries`, token: `${data.waste.entries} entri` },
    { field: `${label}.waste.co2e_kg_estimate`, token: formatCo2e(data.waste.co2e_kg_estimate) },
  ];

  for (const spike of data.spikes) {
    requiredTokens.push(
      { field: `${label}.spikes.waste_kg`, token: formatKg(spike.waste_kg) },
      { field: `${label}.spikes.average_kg`, token: formatKg(spike.average_kg) },
      { field: `${label}.spikes.days_counted`, token: `dari ${spike.days_counted} hari` },
    );
  }

  for (const rec of data.recommendations) {
    requiredTokens.push({
      field: `${label}.recommendations.prep_qty`,
      token: `${rec.prep_qty} porsi`,
    });
    if (rec.confidence !== null) {
      requiredTokens.push({
        field: `${label}.recommendations.confidence`,
        token: formatConfidencePct(rec.confidence),
      });
    }
  }

  if (data.pending_approval_count > 0) {
    requiredTokens.push({
      field: `${label}.pending_approval_count`,
      token: `${data.pending_approval_count} item`,
    });
  }

  for (const { field, token } of requiredTokens) {
    if (!text.includes(token)) {
      recordMismatch(field, `${label} missing expected ${field} token "${token}"`);
    }
  }

  const allowedIdr = [Math.round(data.waste.cost_idr)];
  const allowedCo2e = [data.waste.co2e_kg_estimate];
  const allowedKg = [
    data.waste.weight_kg,
    ...data.waste.uncovered_categories.map((u) => u.waste_kg),
    ...data.spikes.flatMap((s) => [s.waste_kg, s.average_kg]),
  ];
  const allowedPorsi = data.recommendations.flatMap((r) => [r.prep_qty, r.usual_prep_qty]);
  const allowedEntries = [data.waste.entries];
  const allowedDays = data.spikes.map((s) => s.days_counted);
  const allowedPendingItems = [data.pending_approval_count];
  const allowedPercentages = [
    30, // approval threshold literal ">30%"
    ...data.recommendations.flatMap((r) => {
      const vals: number[] = [];
      if (r.confidence !== null) vals.push(Math.round(r.confidence * 100));
      if (r.change_pct !== null) vals.push(r.change_pct);
      return vals;
    }),
  ];

  // Strip all user- and LLM-authored free-text values (longest first) before scanning unit-anchored
  // numbers so menu item names like "Ayam Utuh 7 kg" or multiline explanations never false-positive.
  const freeTextValues = [
    data.outlet_name,
    data.waste.estimate_note,
    ...data.waste.emission_sources,
    ...data.waste.uncovered_categories.map((u) => u.food_category),
    ...data.spikes.flatMap((s) => [s.item_name, s.explanation.evidence?.trim() ?? ""]),
    ...data.recommendations.flatMap((r) => [r.item_name, r.reason]),
  ]
    .filter((v) => v.length > 0)
    .sort((a, b) => b.length - a.length);

  let metricLines = text;
  for (const freeText of freeTextValues) {
    metricLines = metricLines.replaceAll(freeText, "");
  }

  for (const match of metricLines.matchAll(/Rp\s+([0-9][0-9.]*)/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedIdr.some((expected) => closeEnough(val, expected, 1))) {
      recordMismatch(`${label}.idr`, `${label} contains unverified IDR amount "Rp ${match[1]}"`);
    }
  }

  for (const match of metricLines.matchAll(/([0-9][0-9.,]*)\s+kg\s+CO₂e/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedCo2e.some((expected) => closeEnough(val, expected, 0.02))) {
      recordMismatch(
        `${label}.co2e`,
        `${label} contains unverified CO₂e amount "${match[1]} kg CO₂e"`,
      );
    }
  }

  for (const match of metricLines.matchAll(/([0-9][0-9.,]*)\s+kg(?!\s+CO₂e)/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedKg.some((expected) => closeEnough(val, expected, 0.02))) {
      recordMismatch(`${label}.kg`, `${label} contains unverified weight "${match[1]} kg"`);
    }
  }

  for (const match of metricLines.matchAll(/([0-9][0-9.]*)\s+porsi/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedPorsi.some((expected) => closeEnough(val, expected, 0))) {
      recordMismatch(
        `${label}.porsi`,
        `${label} contains unverified portion count "${match[1]} porsi"`,
      );
    }
  }

  for (const match of metricLines.matchAll(/([0-9][0-9.]*)\s+entri/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedEntries.some((expected) => closeEnough(val, expected, 0))) {
      recordMismatch(
        `${label}.entries`,
        `${label} contains unverified entry count "${match[1]} entri"`,
      );
    }
  }

  for (const match of metricLines.matchAll(/dari\s+([0-9][0-9.]*)\s+hari/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedDays.some((expected) => closeEnough(val, expected, 0))) {
      recordMismatch(
        `${label}.days_counted`,
        `${label} contains unverified day count "dari ${match[1]} hari"`,
      );
    }
  }

  for (const match of metricLines.matchAll(/Menunggu persetujuan:\s+([0-9][0-9.]*)\s+item/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedPendingItems.some((expected) => closeEnough(val, expected, 0))) {
      recordMismatch(
        `${label}.pending_approval_count`,
        `${label} contains unverified pending item count "${match[1]} item"`,
      );
    }
  }

  for (const match of metricLines.matchAll(/([+-]?[0-9][0-9.,]*)%/g)) {
    const val = parseIndonesianNumber(match[1]!);
    if (!allowedPercentages.some((expected) => closeEnough(val, expected, 0.11))) {
      recordMismatch(`${label}.pct`, `${label} contains unverified percentage "${match[1]}%"`);
    }
  }
}

/**
 * Independently re-queries Postgres and MCP tools (`query_waste`, `compute_co2e`) for the report
 * window and verifies that every structured metric and rendered number in the report matches
 * live records (ADR 0022).
 */
export async function verifyReportNumbers({
  report,
  db,
  servers,
}: {
  report: VerifiableReport;
  db: Db;
  servers: readonly McpServer[];
}): Promise<ReportVerificationResult> {
  const mismatches: string[] = [];
  const mismatchFields = new Set<string>();
  const recordMismatch = (field: string, detail: string) => {
    mismatchFields.add(field);
    mismatches.push(detail);
  };

  const { structuredData: data } = report;

  const [freshWaste, freshWasteByItem, freshCo2e, freshRecs] = await Promise.all([
    callMcpTool<QueryWasteOutput>(servers, "query_waste", {
      filters: { outlet_id: report.outletId, from: report.periodStart, to: report.periodEnd },
      group_by: "none",
    } satisfies QueryWasteInput),
    callMcpTool<QueryWasteOutput>(servers, "query_waste", {
      filters: { outlet_id: report.outletId, from: report.periodStart, to: report.periodEnd },
      group_by: "item",
    } satisfies QueryWasteInput),
    callMcpTool<ComputeCo2eOutput>(servers, "compute_co2e", {
      filters: { outlet_id: report.outletId, from: report.periodStart, to: report.periodEnd },
    } satisfies ComputeCo2eInput),
    db
      .select({
        id: recommendations.id,
        forecastId: recommendations.forecastId,
        itemId: forecasts.itemId,
        prepQty: recommendations.prepQty,
        confidence: recommendations.confidence,
        status: recommendations.status,
      })
      .from(recommendations)
      .innerJoin(forecasts, eq(forecasts.id, recommendations.forecastId))
      .where(eq(recommendations.runId, report.runId)),
  ]);

  const wasteGroup = freshWaste.groups[0];
  const expectedWasteKg = wasteGroup?.waste_kg ?? 0;
  const expectedCostIdr = wasteGroup?.cost_idr ?? 0;
  const expectedEntries = freshCo2e.totals.entries;

  if (!closeEnough(data.waste.weight_kg, expectedWasteKg, 0.01)) {
    recordMismatch(
      "waste.weight_kg",
      `waste.weight_kg mismatch: report=${data.waste.weight_kg}, db=${expectedWasteKg}`,
    );
  }
  if (!closeEnough(data.waste.cost_idr, expectedCostIdr, 1)) {
    recordMismatch(
      "waste.cost_idr",
      `waste.cost_idr mismatch: report=${data.waste.cost_idr}, db=${expectedCostIdr}`,
    );
  }
  if (data.waste.entries !== expectedEntries) {
    recordMismatch(
      "waste.entries",
      `waste.entries mismatch: report=${data.waste.entries}, db=${expectedEntries}`,
    );
  }
  if (!closeEnough(data.waste.co2e_kg_estimate, freshCo2e.totals.total_kg_co2e, 0.01)) {
    recordMismatch(
      "waste.co2e_kg_estimate",
      `waste.co2e_kg_estimate mismatch: report=${data.waste.co2e_kg_estimate}, db=${freshCo2e.totals.total_kg_co2e}`,
    );
  }
  if (!closeEnough(data.waste.co2e_production_kg, freshCo2e.totals.production_kg_co2e, 0.01)) {
    recordMismatch(
      "waste.co2e_production_kg",
      `waste.co2e_production_kg mismatch: report=${data.waste.co2e_production_kg}, db=${freshCo2e.totals.production_kg_co2e}`,
    );
  }
  if (!closeEnough(data.waste.co2e_landfill_kg, freshCo2e.totals.landfill_kg_co2e, 0.01)) {
    recordMismatch(
      "waste.co2e_landfill_kg",
      `waste.co2e_landfill_kg mismatch: report=${data.waste.co2e_landfill_kg}, db=${freshCo2e.totals.landfill_kg_co2e}`,
    );
  }

  // Verify uncovered food categories against fresh compute_co2e
  const freshUncoveredByCategory = new Map(
    freshCo2e.uncovered.map((u) => [u.food_category, u] as const),
  );
  if (data.waste.uncovered_categories.length !== freshCo2e.uncovered.length) {
    recordMismatch(
      "waste.uncovered_categories",
      `waste.uncovered_categories length mismatch: report=${data.waste.uncovered_categories.length}, db=${freshCo2e.uncovered.length}`,
    );
  } else {
    for (const u of data.waste.uncovered_categories) {
      const fresh = freshUncoveredByCategory.get(u.food_category);
      if (!fresh || !closeEnough(u.waste_kg, fresh.waste_kg, 0.01) || u.entries !== fresh.entries) {
        recordMismatch(
          "waste.uncovered_categories",
          `waste.uncovered_categories(${u.food_category}) mismatch`,
        );
      }
    }
  }

  // Verify each reported spike's business-date waste_kg against fresh query_waste(group_by: "item")
  const freshItemWasteById = new Map(
    freshWasteByItem.groups
      .filter((g): g is typeof g & { item_id: string } => Boolean(g.item_id))
      .map((g) => [g.item_id, g.waste_kg] as const),
  );
  for (const spike of data.spikes) {
    const dbItemWasteKg = freshItemWasteById.get(spike.item_id);
    if (dbItemWasteKg === undefined || !closeEnough(spike.waste_kg, dbItemWasteKg, 0.01)) {
      recordMismatch(
        "spikes.waste_kg",
        `spike(${spike.item_id}).waste_kg mismatch: report=${spike.waste_kg}, db=${dbItemWasteKg ?? "missing"}`,
      );
    }
  }

  const freshRecById = new Map(freshRecs.map((row) => [row.id, row]));
  if (data.recommendations.length !== freshRecs.length) {
    recordMismatch(
      "recommendations.length",
      `recommendations.length mismatch: report=${data.recommendations.length}, db=${freshRecs.length}`,
    );
  }

  let freshPendingCount = 0;
  for (const row of freshRecs) {
    if (row.status === "pending") freshPendingCount += 1;
  }
  if (data.pending_approval_count !== freshPendingCount) {
    recordMismatch(
      "pending_approval_count",
      `pending_approval_count mismatch: report=${data.pending_approval_count}, db=${freshPendingCount}`,
    );
  }

  for (const rec of data.recommendations) {
    const dbRec = freshRecById.get(rec.recommendation_id);
    if (!dbRec) {
      recordMismatch(
        "recommendations.id",
        `recommendation ${rec.recommendation_id} not found in db`,
      );
      continue;
    }
    if (rec.prep_qty !== dbRec.prepQty) {
      recordMismatch(
        "recommendations.prep_qty",
        `recommendation(${rec.recommendation_id}).prep_qty mismatch: report=${rec.prep_qty}, db=${dbRec.prepQty}`,
      );
    }
    if (rec.status !== dbRec.status) {
      recordMismatch(
        "recommendations.status",
        `recommendation(${rec.recommendation_id}).status mismatch: report=${rec.status}, db=${dbRec.status}`,
      );
    }
    if (rec.confidence !== null && dbRec.confidence !== null) {
      if (!closeEnough(rec.confidence, dbRec.confidence, 0.01)) {
        recordMismatch(
          "recommendations.confidence",
          `recommendation(${rec.recommendation_id}).confidence mismatch: report=${rec.confidence}, db=${dbRec.confidence}`,
        );
      }
    } else if (rec.confidence !== dbRec.confidence) {
      recordMismatch(
        "recommendations.confidence",
        `recommendation(${rec.recommendation_id}).confidence null mismatch: report=${rec.confidence}, db=${dbRec.confidence}`,
      );
    }
  }

  verifyRenderedText("bodyText", report.bodyText, data, recordMismatch);
  verifyRenderedText("bodyMarkdown", report.bodyMarkdown, data, recordMismatch);

  return {
    ok: mismatches.length === 0,
    mismatches,
    mismatchFields: Array.from(mismatchFields),
  };
}
