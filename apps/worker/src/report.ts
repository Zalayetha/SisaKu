import { randomUUID } from "node:crypto";
import { callMcpTool } from "@sisaku/agents";
import {
  forecasts,
  menuItems,
  outlets,
  pipelineJobs,
  recommendations,
  REPORT_KINDS,
  reports,
  type PipelineStep,
} from "@sisaku/db";
import type { ComputeCo2eInput, ComputeCo2eOutput } from "@sisaku/impact-mcp";
import type { QueryWasteInput, QueryWasteOutput } from "@sisaku/kitchen-mcp";
import { and, asc, eq } from "drizzle-orm";
import * as z from "zod";
import type { AnalyzeOutput } from "./analyze";
import { FALLBACK_REASON, type ForecastOutput } from "./forecast";
import type { IngestOutput } from "./ingest";
import type { RecommendOutput } from "./recommend";
import {
  formatChangePct,
  formatCo2e,
  formatConfidencePct,
  formatIdr,
  formatKg,
  verifyReportNumbers,
  type DailyBriefData,
  type DailyBriefRecommendation,
} from "./report-verify";
import type { StepDefinition } from "./steps";

export { verifyReportNumbers, type DailyBriefData, type DailyBriefRecommendation };

export const FORECAST_DEGRADED_NOTICE = FALLBACK_REASON;
export const ANALYZE_DEGRADED_NOTICE = "Investigasi lonjakan AI tidak tersedia hari ini";
const UNEXPLAINED_FALLBACK = "Belum dapat dijelaskan dari data yang tersedia.";

export const reportSummary = z.object({
  report_id: z.uuid(),
  kind: z.enum(REPORT_KINDS),
  business_date: z.iso.date(),
  period_start: z.iso.date(),
  period_end: z.iso.date(),
  verified_at: z.string(),
});

/** Summary output of the Report step stored in `pipeline_job_results` (ADR 0017, ADR 0022). */
export const reportOutput = z.object({
  reports: z.array(reportSummary).min(1),
});

export type ReportSummary = z.infer<typeof reportSummary>;
export type ReportOutput = z.infer<typeof reportOutput>;

type ReportSection = {
  readonly heading: string;
  readonly lines: readonly string[];
};

function buildDegradedNotices(
  jobStatuses: ReadonlyArray<{ step: PipelineStep; status: string }>,
): Array<{ step: PipelineStep; notice: string }> {
  const notices: Array<{ step: PipelineStep; notice: string }> = [];
  for (const job of jobStatuses) {
    if (job.status !== "degraded") continue;
    if (job.step === "forecast") {
      notices.push({ step: "forecast", notice: FORECAST_DEGRADED_NOTICE });
    } else if (job.step === "analyze") {
      notices.push({ step: "analyze", notice: ANALYZE_DEGRADED_NOTICE });
    }
  }
  return notices;
}

function renderDailyBrief(data: DailyBriefData): { bodyText: string; bodyMarkdown: string } {
  const title = `Ringkasan Pagi — ${data.outlet_name}`;
  const subtitle = `Tanggal data: ${data.business_date} | Rencana prep: ${data.target_date}`;
  const sections: ReportSection[] = [];

  const hasNoWasteGap = data.gaps.some((g) => g.type === "no_waste_logged");
  if (hasNoWasteGap || data.degraded_steps.length > 0) {
    const lines: string[] = [];
    if (hasNoWasteGap) {
      lines.push(
        "- Belum ada catatan waste untuk kemarin. Mohon catat waste kemarin melalui Kitchen Copilot agar laporan akurat.",
      );
    }
    for (const degraded of data.degraded_steps) {
      lines.push(`- ${degraded.notice}`);
    }
    sections.push({ heading: "Catatan Penting", lines });
  }

  const wasteLines: string[] = [
    `- Total biaya: ${formatIdr(data.waste.cost_idr)}`,
    `- Total berat: ${formatKg(data.waste.weight_kg)} (${data.waste.entries} entri)`,
    `- Estimasi CO₂e: ${formatCo2e(data.waste.co2e_kg_estimate)} (estimasi)`,
  ];
  if (data.waste.emission_sources.length > 0) {
    wasteLines.push(`- Sumber faktor emisi: ${data.waste.emission_sources.join("; ")}`);
  }
  if (data.waste.uncovered_categories.length > 0) {
    const uncoveredList = data.waste.uncovered_categories
      .map((u) => `${u.food_category} (${formatKg(u.waste_kg)})`)
      .join(", ");
    wasteLines.push(`- Kategori tanpa faktor emisi (tidak termasuk CO₂e): ${uncoveredList}`);
  }
  wasteLines.push(`- Catatan: ${data.waste.estimate_note}`);
  sections.push({ heading: "Ringkasan Waste Kemarin", lines: wasteLines });

  const spikeLines: string[] = [];
  if (data.spikes.length === 0) {
    spikeLines.push("- Tidak ada lonjakan waste kemarin.");
  } else {
    for (const spike of data.spikes) {
      const evidence =
        spike.explanation.evidence && spike.explanation.evidence.trim().length > 0
          ? spike.explanation.evidence.trim()
          : UNEXPLAINED_FALLBACK;
      spikeLines.push(
        `- ${spike.item_name}: ${formatKg(spike.waste_kg)} (rata-rata ${formatKg(spike.average_kg)} dari ${spike.days_counted} hari)`,
        `  Penjelasan: ${evidence}`,
      );
    }
  }
  sections.push({ heading: "Lonjakan Waste", lines: spikeLines });

  const recLines: string[] = [];
  if (data.recommendations.length === 0) {
    recLines.push("- Belum ada rekomendasi prep untuk hari ini.");
  } else {
    for (const rec of data.recommendations) {
      const conf =
        rec.confidence !== null ? `, keyakinan ${formatConfidencePct(rec.confidence)}` : "";
      const approvalTag = rec.requires_approval ? " [perlu persetujuan]" : "";
      recLines.push(
        `- ${rec.item_name}: ${rec.prep_qty} porsi (biasa ${rec.usual_prep_qty} porsi, ${formatChangePct(rec.change_pct)}${conf})${approvalTag}`,
        `  Alasan: ${rec.reason}`,
      );
    }
    if (data.pending_approval_count > 0) {
      recLines.push(`Menunggu persetujuan: ${data.pending_approval_count} item (perubahan >30%).`);
    }
  }
  sections.push({ heading: `Rekomendasi Prep (${data.target_date})`, lines: recLines });

  const bodyText = [
    title,
    subtitle,
    ...sections.flatMap((section) => ["", `${section.heading}:`, ...section.lines]),
  ].join("\n");

  const bodyMarkdown = [
    `# ${title}`,
    subtitle,
    ...sections.flatMap((section) => ["", `## ${section.heading}`, ...section.lines]),
  ].join("\n");

  return { bodyText, bodyMarkdown };
}

/**
 * Generates and deterministically verifies the daily brief (and weekly report in #127) in fixed
 * code, persisting rows into `reports` via `onSave`. Never sends Telegram messages (ADR 0017, ADR 0022).
 */
export function createReportStep(): StepDefinition<ReportOutput> {
  return {
    name: "report",
    output: reportOutput,
    async run({ run, db, outputs, servers, onSave }) {
      const ingest = outputs.ingest as IngestOutput;
      const analyze = outputs.analyze as AnalyzeOutput;
      const forecast = outputs.forecast as ForecastOutput;
      const recommend = outputs.recommend as RecommendOutput;

      const [outletRows, jobRows, recRows, wasteQuery, co2e] = await Promise.all([
        db.select({ name: outlets.name }).from(outlets).where(eq(outlets.id, run.outletId)),
        db
          .select({ step: pipelineJobs.step, status: pipelineJobs.status })
          .from(pipelineJobs)
          .where(eq(pipelineJobs.runId, run.id)),
        db
          .select({
            id: recommendations.id,
            forecastId: recommendations.forecastId,
            itemId: forecasts.itemId,
            itemName: menuItems.name,
            prepQty: recommendations.prepQty,
            confidence: recommendations.confidence,
            status: recommendations.status,
          })
          .from(recommendations)
          .innerJoin(forecasts, eq(forecasts.id, recommendations.forecastId))
          .innerJoin(menuItems, eq(menuItems.id, forecasts.itemId))
          .where(eq(recommendations.runId, run.id))
          .orderBy(asc(menuItems.name), asc(recommendations.id)),
        callMcpTool<QueryWasteOutput>(servers, "query_waste", {
          filters: { outlet_id: run.outletId, from: run.businessDate, to: run.businessDate },
          group_by: "none",
        } satisfies QueryWasteInput),
        callMcpTool<ComputeCo2eOutput>(servers, "compute_co2e", {
          filters: { outlet_id: run.outletId, from: run.businessDate, to: run.businessDate },
        } satisfies ComputeCo2eInput),
      ]);

      const outletName = outletRows[0]?.name ?? run.outletId;
      const wasteGroup = wasteQuery.groups[0];
      const recSummaryById = new Map(recommend.items.map((item) => [item.recommendation_id, item]));

      const briefRecommendations: DailyBriefRecommendation[] = recRows.map((row) => {
        const summary = recSummaryById.get(row.id);
        return {
          recommendation_id: row.id,
          forecast_id: row.forecastId,
          item_id: row.itemId,
          item_name: row.itemName,
          prep_qty: row.prepQty,
          usual_prep_qty: summary?.usual_prep_qty ?? row.prepQty,
          change_pct: summary?.change_pct ?? null,
          confidence: row.confidence,
          requires_approval: summary?.requires_approval ?? row.status === "pending",
          status: row.status,
          reason: summary?.reason ?? "-",
        };
      });

      const emissionSources = Array.from(new Set(co2e.by_category.map((c) => c.source)));

      const dailyData: DailyBriefData = {
        kind: "daily_brief",
        outlet_id: run.outletId,
        outlet_name: outletName,
        business_date: run.businessDate,
        target_date: forecast.target_date,
        waste: {
          entries: co2e.totals.entries,
          weight_kg: wasteGroup?.waste_kg ?? 0,
          cost_idr: wasteGroup?.cost_idr ?? 0,
          co2e_kg_estimate: co2e.totals.total_kg_co2e,
          co2e_production_kg: co2e.totals.production_kg_co2e,
          co2e_landfill_kg: co2e.totals.landfill_kg_co2e,
          emission_sources: emissionSources,
          uncovered_categories: co2e.uncovered,
          estimate_note: co2e.note,
        },
        spikes: analyze.spikes,
        recommendations: briefRecommendations,
        pending_approval_count: briefRecommendations.filter((r) => r.status === "pending").length,
        degraded_steps: buildDegradedNotices(jobRows),
        gaps: ingest.gaps,
      };

      const { bodyText, bodyMarkdown } = renderDailyBrief(dailyData);

      const verification = await verifyReportNumbers({
        report: {
          runId: run.id,
          outletId: run.outletId,
          kind: "daily_brief",
          periodStart: run.businessDate,
          periodEnd: run.businessDate,
          bodyText,
          bodyMarkdown,
          structuredData: dailyData,
        },
        db,
        servers,
      });

      if (!verification.ok) {
        // ADR 0017: never put business names or numbers in step errors (sent to Lens).
        throw new Error(
          `Daily brief failed deterministic verification (${verification.mismatches.length} mismatch(es): ${verification.mismatchFields.join(", ")})`,
        );
      }

      const reportId = randomUUID();
      const verifiedAt = new Date();

      onSave(async (tx) => {
        await tx
          .delete(reports)
          .where(and(eq(reports.runId, run.id), eq(reports.kind, "daily_brief")));
        await tx.insert(reports).values({
          id: reportId,
          runId: run.id,
          outletId: run.outletId,
          kind: "daily_brief",
          businessDate: run.businessDate,
          periodStart: run.businessDate,
          periodEnd: run.businessDate,
          bodyMarkdown,
          bodyText,
          structuredData: dailyData,
          verifiedAt,
          ragIngestedAt: null,
        });
      });

      return {
        reports: [
          {
            report_id: reportId,
            kind: "daily_brief",
            business_date: run.businessDate,
            period_start: run.businessDate,
            period_end: run.businessDate,
            verified_at: verifiedAt.toISOString(),
          },
        ],
      };
    },
  };
}
