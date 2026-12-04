import { randomUUID } from "node:crypto";
import type { EmbeddingModel } from "@anvia/core/embeddings";
import { callMcpTool } from "@sisaku/agents";
import {
  agentRuns,
  forecasts,
  menuItems,
  NIGHTLY_PIPELINE_AGENT,
  outlets,
  pipelineJobResults,
  pipelineJobs,
  recommendations,
  REPORT_KINDS,
  reports,
  type PipelineStep,
  CAUSE_LABELS,
} from "@sisaku/db";
import type { ComputeCo2eInput, ComputeCo2eOutput } from "@sisaku/impact-mcp";
import type { QueryWasteInput, QueryWasteOutput } from "@sisaku/kitchen-mcp";
import { ingestReport, type DeletableKnowledgeStore } from "@sisaku/rag";
import { and, asc, desc, eq, gte, inArray, lt } from "drizzle-orm";
import * as z from "zod";
import { analyzeOutput, type AnalyzeOutput } from "./analyze";
import { FALLBACK_REASON, type ForecastOutput } from "./forecast";
import type { IngestOutput } from "./ingest";
import type { RecommendOutput } from "./recommend";
import {
  formatChangePct,
  formatCo2e,
  formatConfidencePct,
  formatIdr,
  formatKg,
  rankByCostThenWeight,
  verifyReportNumbers,
  type DailyBriefData,
  type DailyBriefRecommendation,
  type WeeklyReportCause,
  type WeeklyReportData,
  type WeeklyReportSpike,
  type WeeklyReportTopItem,
} from "./report-verify";
import { clipFreeText, escapeHtml, packHtmlParts, type HtmlSection } from "./report-html";
import type { StepDefinition } from "./steps";

export {
  verifyReportNumbers,
  type DailyBriefData,
  type DailyBriefRecommendation,
  type WeeklyReportCause,
  type WeeklyReportData,
  type WeeklyReportSpike,
  type WeeklyReportTopItem,
};

export type WeeklyWindow = {
  readonly from: string;
  readonly to: string;
  readonly isoWeek: string;
};

/** The day `offset` days from `date` (YYYY-MM-DD). */
function addDays(date: string, offset: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

/**
 * Returns the completed Monday–Sunday 7-day ISO week window when `businessDate` (already an
 * outlet-local `YYYY-MM-DD` date string) falls on Sunday, or `null` on Monday–Saturday.
 */
export function getCompletedWeeklyWindow(businessDate: string): WeeklyWindow | null {
  const sunday = new Date(`${businessDate}T00:00:00Z`);
  if (sunday.getUTCDay() !== 0) return null;

  const from = addDays(businessDate, -6);
  // ISO 8601 week year and week number are anchored to the week's Thursday (Sunday - 3 days).
  const thursday = new Date(sunday.getTime());
  thursday.setUTCDate(thursday.getUTCDate() - 3);
  const isoYear = thursday.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = new Date(Date.UTC(isoYear, 0, 4 - (jan4Day - 1)));
  const weekNumber =
    Math.floor((thursday.getTime() - week1Monday.getTime()) / (7 * 86_400_000)) + 1;

  return {
    from,
    to: businessDate,
    isoWeek: `${isoYear}-w${String(weekNumber).padStart(2, "0")}`,
  };
}

export const FORECAST_DEGRADED_NOTICE = FALLBACK_REASON;
export const ANALYZE_DEGRADED_NOTICE = "Investigasi lonjakan AI tidak tersedia hari ini";
const UNEXPLAINED_FALLBACK = "Belum dapat dijelaskan dari data yang tersedia.";

/** The Bahasa Indonesia rendering of impact-mcp's `ESTIMATE_NOTE`; the English one stays in structured data. */
export const ESTIMATE_NOTE_ID =
  "Estimasi dengan faktor default global (produksi: Our World in Data, TPA: IPCC), dihitung dari berat makanan matang. Bukan angka tersertifikasi.";

/**
 * A short label for the emission factor sources. Each factor's full source (one per food category,
 * repeating the landfill method) stays in structured data; the brief names the datasets once.
 * An unrecognised source is shown as written, so nothing is hidden.
 */
export function summarizeEmissionSources(sources: readonly string[]): string {
  const labels = new Set<string>();
  for (const source of sources) {
    // Only the seeded factors' exact format is shortened (emission_factors.csv, ADR 0011).
    const seeded =
      source.includes("Our World in Data ghg-per-kg-poore (Poore & Nemecek 2018)") &&
      source.includes("IPCC 2019 Refinement");
    if (seeded) {
      labels.add("Our World in Data (Poore & Nemecek 2018) untuk produksi");
      labels.add("IPCC 2019 Refinement untuk emisi TPA");
    } else {
      labels.add(source);
    }
  }
  return [...labels].join("; ");
}

/** A cause code as the reader sees it; a code with no label (such as "other") becomes "Lainnya". */
export function causeLabel(cause: string): string {
  return (CAUSE_LABELS as Record<string, string>)[cause] ?? "Lainnya";
}

/** Renders a section's per-item reasons, printing a reason once when every item shares it. */
function sharedReason(reasons: readonly string[]): string | undefined {
  const distinct = new Set(reasons.map((r) => r.trim()));
  return reasons.length > 1 && distinct.size === 1 ? [...distinct][0] : undefined;
}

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

type RenderedReport = { bodyText: string; bodyMarkdown: string; bodyHtml: string[] };

/** A spike's explanation as the reader sees it, with a fallback when Analyze could not explain it. */
function spikeEvidence(spike: { explanation: { evidence?: string | null | undefined } }): string {
  const evidence = spike.explanation.evidence?.trim();
  return evidence && evidence.length > 0 ? evidence : UNEXPLAINED_FALLBACK;
}

/** The quiet italic footer: emission factor sources and the CO₂e estimate note. */
function htmlFooter(emissionSources: readonly string[]): HtmlSection {
  const lines: string[] = [];
  if (emissionSources.length > 0) {
    lines.push(`Sumber faktor emisi: ${escapeHtml(summarizeEmissionSources(emissionSources))}`);
  }
  lines.push(`Catatan: ${escapeHtml(ESTIMATE_NOTE_ID)}`);
  return { blocks: [`<i>${lines.join("\n")}</i>`] };
}

function htmlUncoveredLine(
  uncovered: ReadonlyArray<{ food_category: string; waste_kg: number }>,
): string[] {
  if (uncovered.length === 0) return [];
  const list = uncovered
    .map((u) => `${escapeHtml(u.food_category)} (<b>${formatKg(u.waste_kg)}</b>)`)
    .join(", ");
  return [`Tanpa faktor emisi (tidak termasuk CO₂e): ${list}`];
}

function renderDailyBriefHtml(data: DailyBriefData): string[] {
  const header = [
    `<b>${escapeHtml(`Ringkasan Pagi — ${data.outlet_name}`)}</b>`,
    `<i>Tanggal data: ${data.business_date} · Rencana prep: ${data.target_date}</i>`,
  ].join("\n");
  const sections: HtmlSection[] = [];

  const notices: string[] = [];
  if (data.gaps.some((g) => g.type === "no_waste_logged")) {
    notices.push(
      "• Belum ada catatan waste untuk kemarin. Mohon catat waste kemarin melalui Kitchen Copilot agar laporan akurat.",
    );
  }
  for (const degraded of data.degraded_steps) notices.push(`• ${escapeHtml(degraded.notice)}`);
  if (notices.length > 0) sections.push({ heading: "⚠️ <b>Catatan Penting</b>", blocks: notices });

  sections.push({
    heading: "🗑️ <b>Waste Kemarin</b>",
    blocks: [
      `Biaya: <b>${formatIdr(data.waste.cost_idr)}</b>`,
      `Berat: <b>${formatKg(data.waste.weight_kg)}</b> (${data.waste.entries} entri)`,
      `CO₂e: <b>${formatCo2e(data.waste.co2e_kg_estimate)}</b> (estimasi)`,
      ...htmlUncoveredLine(data.waste.uncovered_categories),
    ],
  });

  sections.push({
    heading: "📈 <b>Lonjakan Waste</b>",
    spaced: true,
    blocks:
      data.spikes.length === 0
        ? ["Tidak ada lonjakan waste kemarin."]
        : data.spikes.map(
            (spike) =>
              `<b>${escapeHtml(spike.item_name)}</b>: <b>${formatKg(spike.waste_kg)}</b> (rata-rata <b>${formatKg(spike.average_kg)}</b> dari ${spike.days_counted} hari)\n<i>${escapeHtml(clipFreeText(spikeEvidence(spike)))}</i>`,
          ),
  });

  const recBlocks: string[] = [];
  if (data.recommendations.length === 0) {
    recBlocks.push("Belum ada rekomendasi prep untuk hari ini.");
  } else {
    const commonReason = sharedReason(data.recommendations.map((r) => r.reason));
    if (commonReason !== undefined) {
      recBlocks.push(`<i>Alasan (semua item): ${escapeHtml(clipFreeText(commonReason))}</i>`);
    }
    for (const rec of data.recommendations) {
      const details = [`biasa <b>${rec.usual_prep_qty} porsi</b>`, formatChangePct(rec.change_pct)];
      if (rec.confidence !== null) {
        details.push(`keyakinan ${formatConfidencePct(rec.confidence)}`);
      }
      const lines = [
        `<b>${escapeHtml(rec.item_name)}</b>: <b>${rec.prep_qty} porsi</b>${rec.requires_approval ? " 🔔 perlu persetujuan" : ""}`,
        details.join(" · "),
      ];
      if (commonReason === undefined) lines.push(`<i>${escapeHtml(clipFreeText(rec.reason))}</i>`);
      recBlocks.push(lines.join("\n"));
    }
    if (data.pending_approval_count > 0) {
      recBlocks.push(
        `⏳ Menunggu persetujuan: ${data.pending_approval_count} item (perubahan &gt;30%).`,
      );
    }
  }
  sections.push({
    heading: `🍳 <b>Rekomendasi Prep (${data.target_date})</b>`,
    spaced: true,
    blocks: recBlocks,
  });

  sections.push(htmlFooter(data.waste.emission_sources));
  return packHtmlParts(header, sections);
}

function renderDailyBrief(data: DailyBriefData): RenderedReport {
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
    wasteLines.push(
      `- Sumber faktor emisi: ${summarizeEmissionSources(data.waste.emission_sources)}`,
    );
  }
  if (data.waste.uncovered_categories.length > 0) {
    const uncoveredList = data.waste.uncovered_categories
      .map((u) => `${u.food_category} (${formatKg(u.waste_kg)})`)
      .join(", ");
    wasteLines.push(`- Kategori tanpa faktor emisi (tidak termasuk CO₂e): ${uncoveredList}`);
  }
  wasteLines.push(`- Catatan: ${ESTIMATE_NOTE_ID}`);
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
    const commonReason = sharedReason(data.recommendations.map((r) => r.reason));
    if (commonReason !== undefined) recLines.push(`Alasan (semua item): ${commonReason}`);
    for (const rec of data.recommendations) {
      const conf =
        rec.confidence !== null ? `, keyakinan ${formatConfidencePct(rec.confidence)}` : "";
      const approvalTag = rec.requires_approval ? " [perlu persetujuan]" : "";
      recLines.push(
        `- ${rec.item_name}: ${rec.prep_qty} porsi (biasa ${rec.usual_prep_qty} porsi, ${formatChangePct(rec.change_pct)}${conf})${approvalTag}`,
      );
      if (commonReason === undefined) recLines.push(`  Alasan: ${rec.reason}`);
    }
    if (data.pending_approval_count > 0) {
      recLines.push(`Menunggu persetujuan: ${data.pending_approval_count} item (perubahan >30%).`);
    }
  }
  sections.push({ heading: `Rekomendasi Prep (${data.target_date})`, lines: recLines });

  return {
    ...formatReportDocument(title, subtitle, sections),
    bodyHtml: renderDailyBriefHtml(data),
  };
}

function formatReportDocument(
  title: string,
  subtitle: string,
  sections: readonly ReportSection[],
): { bodyText: string; bodyMarkdown: string } {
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

function renderWeeklyReportHtml(data: WeeklyReportData): string[] {
  const header = [
    `<b>${escapeHtml(`Laporan Mingguan Pemilik — ${data.outlet_name}`)}</b>`,
    `<i>Periode: ${data.period_start} s.d. ${data.period_end} (${data.iso_week})</i>`,
  ].join("\n");
  const sections: HtmlSection[] = [];

  sections.push({
    heading: "🗑️ <b>Waste Minggu Ini</b>",
    blocks: [
      `Biaya: <b>${formatIdr(data.waste.cost_idr)}</b>`,
      `Berat: <b>${formatKg(data.waste.weight_kg)}</b> (${data.waste.entries} entri)`,
      `CO₂e: <b>${formatCo2e(data.waste.co2e_kg_estimate)}</b> (estimasi)`,
      ...htmlUncoveredLine(data.waste.uncovered_categories),
    ],
  });

  sections.push({
    heading: "🎯 <b>5 Menu Prioritas untuk Diperbaiki</b>",
    spaced: true,
    blocks:
      data.top_items.length === 0
        ? ["Tidak ada catatan waste pada minggu ini."]
        : data.top_items.map((item, idx) => {
            const uncovered = item.co2e_uncovered ? " (kategori belum tercakup faktor emisi)" : "";
            return [
              `<b>${idx + 1}. ${escapeHtml(item.item_name)}</b>`,
              `<b>${formatIdr(item.cost_idr)}</b> · <b>${formatKg(item.waste_kg)}</b> · <b>${formatCo2e(item.co2e_kg_estimate)}</b> (estimasi)${uncovered} · Penyebab utama: ${escapeHtml(causeLabel(item.primary_cause))}`,
            ].join("\n");
          }),
  });

  sections.push({
    heading: "🔁 <b>Penyebab Waste Berulang</b>",
    blocks:
      data.recurring_causes.length === 0
        ? ["Tidak ada penyebab waste tercatat pada minggu ini."]
        : data.recurring_causes.map(
            (cause) =>
              `• ${escapeHtml(causeLabel(cause.cause))}: <b>${formatIdr(cause.cost_idr)}</b> (<b>${formatKg(cause.waste_kg)}</b>)`,
          ),
  });

  sections.push({
    heading: "📈 <b>Lonjakan Waste Minggu Ini</b>",
    spaced: true,
    blocks:
      data.spikes.length === 0
        ? ["Tidak ada lonjakan waste yang tercatat pada minggu ini."]
        : data.spikes.map(
            (spike) =>
              `<b>${escapeHtml(spike.item_name)}</b> (${spike.business_date}): <b>${formatKg(spike.waste_kg)}</b> (rata-rata <b>${formatKg(spike.average_kg)}</b> dari ${spike.days_counted} hari)\n<i>${escapeHtml(clipFreeText(spikeEvidence(spike)))}</i>`,
          ),
  });

  sections.push(htmlFooter(data.waste.emission_sources));
  return packHtmlParts(header, sections);
}

function renderWeeklyReport(data: WeeklyReportData): RenderedReport {
  const title = `Laporan Mingguan Pemilik — ${data.outlet_name}`;
  const subtitle = `Periode: ${data.period_start} s.d. ${data.period_end} (${data.iso_week})`;
  const sections: ReportSection[] = [];

  const wasteLines: string[] = [
    `- Total biaya waste 7 hari: ${formatIdr(data.waste.cost_idr)}`,
    `- Total berat waste 7 hari: ${formatKg(data.waste.weight_kg)} (${data.waste.entries} entri)`,
    `- Estimasi CO₂e 7 hari: ${formatCo2e(data.waste.co2e_kg_estimate)} (estimasi)`,
  ];
  if (data.waste.emission_sources.length > 0) {
    wasteLines.push(
      `- Sumber faktor emisi: ${summarizeEmissionSources(data.waste.emission_sources)}`,
    );
  }
  if (data.waste.uncovered_categories.length > 0) {
    const uncoveredList = data.waste.uncovered_categories
      .map((u) => `${u.food_category} (${formatKg(u.waste_kg)})`)
      .join(", ");
    wasteLines.push(`- Kategori tanpa faktor emisi (tidak termasuk CO₂e): ${uncoveredList}`);
  }
  wasteLines.push(`- Catatan: ${ESTIMATE_NOTE_ID}`);
  sections.push({ heading: "Ringkasan Waste Mingguan", lines: wasteLines });

  const topItemLines: string[] = [];
  if (data.top_items.length === 0) {
    topItemLines.push("- Tidak ada catatan waste pada minggu ini.");
  } else {
    for (const [idx, item] of data.top_items.entries()) {
      const uncoveredTag = item.co2e_uncovered ? " (kategori belum tercakup faktor emisi)" : "";
      topItemLines.push(
        `${idx + 1}. ${item.item_name}: ${formatIdr(item.cost_idr)} | ${formatKg(item.waste_kg)} | Estimasi CO₂e: ${formatCo2e(item.co2e_kg_estimate)} (estimasi)${uncoveredTag} | Penyebab utama: ${causeLabel(item.primary_cause)}`,
      );
    }
  }
  sections.push({ heading: "5 Menu Prioritas untuk Diperbaiki", lines: topItemLines });

  const causeLines: string[] = [];
  if (data.recurring_causes.length === 0) {
    causeLines.push("- Tidak ada penyebab waste tercatat pada minggu ini.");
  } else {
    for (const cause of data.recurring_causes) {
      causeLines.push(
        `- ${causeLabel(cause.cause)}: ${formatIdr(cause.cost_idr)} (${formatKg(cause.waste_kg)})`,
      );
    }
  }
  sections.push({ heading: "Penyebab Waste Berulang", lines: causeLines });

  const spikeLines: string[] = [];
  if (data.spikes.length === 0) {
    spikeLines.push("- Tidak ada lonjakan waste yang tercatat pada minggu ini.");
  } else {
    for (const spike of data.spikes) {
      const evidence =
        spike.explanation.evidence && spike.explanation.evidence.trim().length > 0
          ? spike.explanation.evidence.trim()
          : UNEXPLAINED_FALLBACK;
      spikeLines.push(
        `- [${spike.business_date}] ${spike.item_name}: ${formatKg(spike.waste_kg)} (rata-rata ${formatKg(spike.average_kg)} dari ${spike.days_counted} hari)`,
        `  Penjelasan: ${evidence}`,
      );
    }
  }
  sections.push({ heading: "Lonjakan Waste Minggu Ini", lines: spikeLines });

  return {
    ...formatReportDocument(title, subtitle, sections),
    bodyHtml: renderWeeklyReportHtml(data),
  };
}

export type ReportKnowledge = {
  readonly store: DeletableKnowledgeStore;
  readonly embeddingModel: EmbeddingModel;
  readonly log?: ((message: string, error?: unknown) => void) | undefined;
};

export type CreateReportStepOptions = {
  /** Optional Qdrant + embedding model for indexing Sunday weekly reports (ADR 0021, ADR 0022). */
  readonly knowledge?: ReportKnowledge | undefined;
};

/**
 * Generates and deterministically verifies the daily brief (and Sunday weekly owner report) in
 * fixed code, persisting rows into `reports` via `onSave` and indexing weekly reports into Qdrant
 * post-commit via `afterSave`. Never sends Telegram messages (ADR 0017, ADR 0022).
 */
export function createReportStep(
  options: CreateReportStepOptions = {},
): StepDefinition<ReportOutput> {
  return {
    name: "report",
    output: reportOutput,
    async run({ run, db, outputs, servers, onSave, afterSave }) {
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

      const { bodyText, bodyMarkdown, bodyHtml } = renderDailyBrief(dailyData);

      const verification = await verifyReportNumbers({
        report: {
          runId: run.id,
          outletId: run.outletId,
          kind: "daily_brief",
          periodStart: run.businessDate,
          periodEnd: run.businessDate,
          bodyText,
          bodyMarkdown,
          bodyHtml,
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

      const dailyReportId = randomUUID();
      const dailyVerifiedAt = new Date();
      const savedRows: Array<typeof reports.$inferInsert> = [
        {
          id: dailyReportId,
          runId: run.id,
          outletId: run.outletId,
          kind: "daily_brief",
          businessDate: run.businessDate,
          periodStart: run.businessDate,
          periodEnd: run.businessDate,
          bodyMarkdown,
          bodyText,
          bodyHtml,
          structuredData: dailyData,
          verifiedAt: dailyVerifiedAt,
          ragIngestedAt: null,
        },
      ];
      const summaries: ReportSummary[] = [
        {
          report_id: dailyReportId,
          kind: "daily_brief",
          business_date: run.businessDate,
          period_start: run.businessDate,
          period_end: run.businessDate,
          verified_at: dailyVerifiedAt.toISOString(),
        },
      ];

      const weekWindow = getCompletedWeeklyWindow(run.businessDate);
      if (weekWindow) {
        const weeklyFilters = {
          outlet_id: run.outletId,
          from: weekWindow.from,
          to: weekWindow.to,
        };
        const [weeklyWaste, weeklyWasteByItem, weeklyWasteByCause, weeklyCo2e, priorAnalyzeRows] =
          await Promise.all([
            callMcpTool<QueryWasteOutput>(servers, "query_waste", {
              filters: weeklyFilters,
              group_by: "none",
            } satisfies QueryWasteInput),
            callMcpTool<QueryWasteOutput>(servers, "query_waste", {
              filters: weeklyFilters,
              group_by: "item",
            } satisfies QueryWasteInput),
            callMcpTool<QueryWasteOutput>(servers, "query_waste", {
              filters: weeklyFilters,
              group_by: "cause",
            } satisfies QueryWasteInput),
            callMcpTool<ComputeCo2eOutput>(servers, "compute_co2e", {
              filters: weeklyFilters,
            } satisfies ComputeCo2eInput),
            db
              .select({
                businessDate: agentRuns.businessDate,
                output: pipelineJobResults.output,
              })
              .from(pipelineJobResults)
              .innerJoin(pipelineJobs, eq(pipelineJobs.id, pipelineJobResults.jobId))
              .innerJoin(agentRuns, eq(agentRuns.id, pipelineJobs.runId))
              .where(
                and(
                  eq(agentRuns.outletId, run.outletId),
                  eq(agentRuns.agent, NIGHTLY_PIPELINE_AGENT),
                  eq(agentRuns.status, "succeeded"),
                  gte(agentRuns.businessDate, weekWindow.from),
                  lt(agentRuns.businessDate, run.businessDate),
                  eq(pipelineJobs.step, "analyze"),
                  inArray(pipelineJobs.status, ["succeeded", "degraded"]),
                ),
              )
              .orderBy(asc(agentRuns.businessDate), desc(agentRuns.startedAt)),
          ]);

        const topRawItems = rankByCostThenWeight(
          weeklyWasteByItem.groups.filter(
            (g): g is typeof g & { item_id: string; item_name: string } =>
              Boolean(g.item_id) && Boolean(g.item_name),
          ),
          (g) => `${g.item_name}\0${g.item_id}`,
        ).slice(0, 5);

        const topItems: WeeklyReportTopItem[] = await Promise.all(
          topRawItems.map(async (item) => {
            const [itemCo2e, itemCauses] = await Promise.all([
              callMcpTool<ComputeCo2eOutput>(servers, "compute_co2e", {
                filters: { ...weeklyFilters, item_id: item.item_id },
              } satisfies ComputeCo2eInput),
              callMcpTool<QueryWasteOutput>(servers, "query_waste", {
                filters: { ...weeklyFilters, item_id: item.item_id },
                group_by: "cause",
              } satisfies QueryWasteInput),
            ]);
            const rankedItemCauses = rankByCostThenWeight(
              itemCauses.groups.filter((g): g is typeof g & { cause: string } => Boolean(g.cause)),
              (g) => g.cause,
            );
            return {
              item_id: item.item_id,
              item_name: item.item_name,
              cost_idr: item.cost_idr,
              waste_kg: item.waste_kg,
              co2e_kg_estimate: itemCo2e.totals.total_kg_co2e,
              primary_cause: rankedItemCauses[0]?.cause ?? "other",
              co2e_uncovered: itemCo2e.uncovered.length > 0 && itemCo2e.by_category.length === 0,
            };
          }),
        );

        const recurringCauses: WeeklyReportCause[] = rankByCostThenWeight(
          weeklyWasteByCause.groups.filter((g): g is typeof g & { cause: string } =>
            Boolean(g.cause),
          ),
          (g) => g.cause,
        ).map((g) => ({
          cause: g.cause,
          cost_idr: g.cost_idr,
          waste_kg: g.waste_kg,
          portions: g.portions,
        }));

        // Collect the latest Analyze spikes for each prior day in the week, plus Sunday's current
        // run, then refresh each spike's `waste_kg` from live per-date `query_waste` so late-night
        // (22:00-23:59) or backdated waste entries never cause stale-snapshot mismatches.
        const seenDates = new Set<string>([run.businessDate]);
        const rawWeeklySpikes: WeeklyReportSpike[] = analyze.spikes.map((spike) => ({
          ...spike,
          business_date: run.businessDate,
        }));
        for (const row of priorAnalyzeRows) {
          if (!row.businessDate || seenDates.has(row.businessDate)) continue;
          seenDates.add(row.businessDate);
          const parsed = analyzeOutput.safeParse(row.output);
          if (!parsed.success) continue;
          for (const spike of parsed.data.spikes) {
            rawWeeklySpikes.push({ ...spike, business_date: row.businessDate });
          }
        }

        const spikeDates = Array.from(new Set(rawWeeklySpikes.map((s) => s.business_date)));
        const liveWasteByDate = new Map(
          await Promise.all(
            spikeDates.map(async (date) => {
              const dayWaste = await callMcpTool<QueryWasteOutput>(servers, "query_waste", {
                filters: { outlet_id: run.outletId, from: date, to: date },
                group_by: "item",
              } satisfies QueryWasteInput);
              const byItem = new Map(
                dayWaste.groups
                  .filter((g): g is typeof g & { item_id: string } => Boolean(g.item_id))
                  .map((g) => [g.item_id, g.waste_kg] as const),
              );
              return [date, byItem] as const;
            }),
          ),
        );

        const weeklySpikes: WeeklyReportSpike[] = [];
        for (const spike of rawWeeklySpikes) {
          const liveWasteKg = liveWasteByDate.get(spike.business_date)?.get(spike.item_id);
          if (liveWasteKg === undefined) continue;
          weeklySpikes.push({ ...spike, waste_kg: liveWasteKg });
        }

        weeklySpikes.sort((a, b) => {
          if (b.waste_kg !== a.waste_kg) return b.waste_kg - a.waste_kg;
          if (a.business_date !== b.business_date)
            return a.business_date.localeCompare(b.business_date);
          return a.item_name.localeCompare(b.item_name);
        });

        const weeklyWasteGroup = weeklyWaste.groups[0];
        const weeklyEmissionSources = Array.from(
          new Set(weeklyCo2e.by_category.map((c) => c.source)),
        );

        const weeklyData: WeeklyReportData = {
          kind: "weekly_report",
          outlet_id: run.outletId,
          outlet_name: outletName,
          business_date: run.businessDate,
          period_start: weekWindow.from,
          period_end: weekWindow.to,
          iso_week: weekWindow.isoWeek,
          waste: {
            entries: weeklyCo2e.totals.entries,
            weight_kg: weeklyWasteGroup?.waste_kg ?? 0,
            cost_idr: weeklyWasteGroup?.cost_idr ?? 0,
            co2e_kg_estimate: weeklyCo2e.totals.total_kg_co2e,
            co2e_production_kg: weeklyCo2e.totals.production_kg_co2e,
            co2e_landfill_kg: weeklyCo2e.totals.landfill_kg_co2e,
            emission_sources: weeklyEmissionSources,
            uncovered_categories: weeklyCo2e.uncovered,
            estimate_note: weeklyCo2e.note,
          },
          top_items: topItems,
          recurring_causes: recurringCauses,
          spikes: weeklySpikes,
        };

        const weeklyRendered = renderWeeklyReport(weeklyData);

        const weeklyVerification = await verifyReportNumbers({
          report: {
            runId: run.id,
            outletId: run.outletId,
            kind: "weekly_report",
            periodStart: weekWindow.from,
            periodEnd: weekWindow.to,
            bodyText: weeklyRendered.bodyText,
            bodyMarkdown: weeklyRendered.bodyMarkdown,
            bodyHtml: weeklyRendered.bodyHtml,
            structuredData: weeklyData,
          },
          db,
          servers,
        });

        if (!weeklyVerification.ok) {
          // ADR 0017: never put business names or numbers in step errors (sent to Lens).
          throw new Error(
            `Weekly report failed deterministic verification (${weeklyVerification.mismatches.length} mismatch(es): ${weeklyVerification.mismatchFields.join(", ")})`,
          );
        }

        const weeklyReportId = randomUUID();
        const weeklyVerifiedAt = new Date();
        savedRows.push({
          id: weeklyReportId,
          runId: run.id,
          outletId: run.outletId,
          kind: "weekly_report",
          businessDate: run.businessDate,
          periodStart: weekWindow.from,
          periodEnd: weekWindow.to,
          bodyMarkdown: weeklyRendered.bodyMarkdown,
          bodyText: weeklyRendered.bodyText,
          bodyHtml: weeklyRendered.bodyHtml,
          structuredData: weeklyData,
          verifiedAt: weeklyVerifiedAt,
          ragIngestedAt: null,
        });
        summaries.push({
          report_id: weeklyReportId,
          kind: "weekly_report",
          business_date: run.businessDate,
          period_start: weekWindow.from,
          period_end: weekWindow.to,
          verified_at: weeklyVerifiedAt.toISOString(),
        });

        const knowledge = options.knowledge;
        if (knowledge && afterSave) {
          const warn =
            knowledge.log ??
            ((message: string, error?: unknown) => console.warn(message, error ?? ""));
          const isoWeek = weekWindow.isoWeek;
          const markdown = weeklyRendered.bodyMarkdown;
          afterSave(async () => {
            try {
              await ingestReport({
                store: knowledge.store,
                embeddingModel: knowledge.embeddingModel,
                outletId: run.outletId,
                reportId: isoWeek,
                markdown,
              });
              await db
                .update(reports)
                .set({ ragIngestedAt: new Date() })
                .where(eq(reports.id, weeklyReportId));
            } catch (error) {
              warn(
                `Failed to ingest weekly report ${isoWeek} for outlet ${run.outletId} into Qdrant`,
                error,
              );
            }
          });
        }
      }

      onSave(async (tx) => {
        await tx.delete(reports).where(eq(reports.runId, run.id));
        await tx.insert(reports).values(savedRows);
      });

      return { reports: summaries };
    },
  };
}
