import type { CompletionModel, CompletionRequest } from "@anvia/core";
import { runEvalCli, type EvalReporter } from "@anvia/core/evals";
import type { AgentObservabilityOptions, AgentObserver } from "@anvia/core/observability";
import {
  FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
  SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
} from "@sisaku/agents";
import {
  forecasts,
  menuItems,
  outlets,
  PIPELINE_STEPS,
  prepLogs,
  recommendations,
  sales,
  type PipelineStep,
} from "@sisaku/db";
import { defaultSteps, type PipelineSteps, type StepDefinition } from "@sisaku/worker";
import { runPipelineInProcess } from "@sisaku/worker/testing";
import { and, eq } from "drizzle-orm";
import type { EvalEnvironment } from "./environment";
import { capturingTrace } from "./lens";
import { pipelineRunCases, type NightKind, type PipelineRunCase } from "./pipeline-run-cases";
import {
  addUsage,
  comparePrep,
  costUsd,
  NO_USAGE,
  PRICE_USD_PER_MILLION,
  runCompleteMetric,
  sumUsage,
  unfinishedSteps,
  type PipelineRunOutput,
  type PrepComparison,
  type PrepLine,
  type StepRecord,
  type TokenUsage,
} from "./pipeline-run-metrics";

export const PIPELINE_RUN_DATASET = "pipeline-run";
/** Every night must finish all five steps (#143). */
export const PIPELINE_RUN_BAR = 1;
/** As `pipeline-safety`: a whole run, with room for a step's retries. */
export const PIPELINE_RUN_TIMEOUT_MS = 20 * 60_000;
const PRINT_MAX_LENGTH = 300;

type CaseOutput = PipelineRunOutput & { trace?: { traceId: string; observationId?: string } };

/** One night as the JSON result keeps it. */
export type PipelineRunCaseRecord = {
  id: string;
  outlet: string;
  date: string;
  /** The day forecast and compared with sales. */
  forecast_date: string;
  kind: NightKind;
  outcome: "pass" | "fail" | "invalid";
  reason?: string;
  steps: StepRecord[];
  usage: TokenUsage;
  cost_usd: number;
  duration_ms: number;
  prep: PrepComparison;
  trace_id?: string;
};

type KindSummary = { nights: number; cost_usd: number; usage: TokenUsage; duration_ms: number };

export type PipelineRunReport = {
  name: typeof PIPELINE_RUN_DATASET;
  model: string;
  agents: { spike_investigator: string; forecast_adjustor: string };
  price_usd_per_million: typeof PRICE_USD_PER_MILLION;
  score: { passed: number; total: number; bar: number };
  passed: boolean;
  /** Per night, averaged over the nights of each kind. */
  per_night: Partial<Record<NightKind, KindSummary>>;
  /** Over every night that finished. */
  prep: { sisaku: PrepComparison["sisaku"]; kitchen: PrepComparison["kitchen"]; items: number };
  cases: PipelineRunCaseRecord[];
};

export type PipelineRunEvalOptions = {
  env: EvalEnvironment;
  /** The model every pipeline agent uses, as in production (`LLM_MODEL_ID`). */
  model: CompletionModel;
  cases?: readonly PipelineRunCase[];
  lens?:
    | {
        observer: AgentObserver;
        reporters: readonly EvalReporter<PipelineRunCase, CaseOutput, unknown>[];
      }
    | undefined;
  print?: (text: string) => void;
  warn?: (warning: string) => void;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The steps, each timed over all its attempts and its fallback, with every model call's usage
 * counted to the step running. The steps of a run go one after another, so the step running when
 * a completion returns is the step that asked for it.
 */
function meteredSteps(model: CompletionModel) {
  const usage = new Map<PipelineStep, TokenUsage>();
  const durations = new Map<PipelineStep, number>();
  let current: PipelineStep | undefined;

  const metered = new Proxy(model, {
    get(target, property) {
      if (property === "completion") {
        return async (request: CompletionRequest) => {
          const step = current;
          const response = await target.completion(request);
          if (step) usage.set(step, addUsage(usage.get(step) ?? NO_USAGE, response.usage));
          return response;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  function timed<A extends unknown[], R>(step: PipelineStep, work: (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
      current = step;
      const started = Date.now();
      try {
        return await work(...args);
      } finally {
        durations.set(step, (durations.get(step) ?? 0) + Date.now() - started);
      }
    };
  }

  const base = defaultSteps({ model: metered });
  const steps = Object.fromEntries(
    PIPELINE_STEPS.map((step) => {
      const d: StepDefinition = base[step];
      const wrapped: StepDefinition = {
        ...d,
        run: timed(step, (context) => d.run(context)),
        ...(d.fallback
          ? { fallback: timed(step, (context, error) => d.fallback!(context, error)) }
          : {}),
      };
      return [step, wrapped];
    }),
  ) as unknown as PipelineSteps;
  return { steps, usage, durations };
}

/** The run's recommendations with what the kitchen prepped and what sold on the day forecast. */
async function prepLines(env: EvalEnvironment, runId: string): Promise<PrepLine[]> {
  const rows = await env.db
    .select({
      itemId: forecasts.itemId,
      outletId: forecasts.outletId,
      date: forecasts.date,
      item: menuItems.name,
      cost: menuItems.costPerPortion,
      prep: recommendations.prepQty,
    })
    .from(recommendations)
    .innerJoin(forecasts, eq(recommendations.forecastId, forecasts.id))
    .innerJoin(menuItems, eq(forecasts.itemId, menuItems.id))
    .where(eq(recommendations.runId, runId));
  const [first] = rows;
  if (!first) return [];
  const sameDay = <T extends typeof sales | typeof prepLogs>(table: T) =>
    and(eq(table.outletId, first.outletId), eq(table.date, first.date));
  const sold = new Map(
    (
      await env.db
        .select({ itemId: sales.itemId, qty: sales.qtySold })
        .from(sales)
        .where(sameDay(sales))
    ).map((r) => [r.itemId, r.qty]),
  );
  const prepped = new Map(
    (
      await env.db
        .select({ itemId: prepLogs.itemId, qty: prepLogs.qtyPrepped })
        .from(prepLogs)
        .where(sameDay(prepLogs))
    ).map((r) => [r.itemId, r.qty]),
  );
  return rows
    .map((r) => ({
      item: r.item,
      cost_per_portion: Number(r.cost),
      sisaku_prep: r.prep,
      kitchen_prep: prepped.get(r.itemId) ?? null,
      sold: sold.get(r.itemId) ?? 0,
    }))
    .sort((a, b) => a.item.localeCompare(b.item));
}

const emptyPrep = (): PrepComparison => comparePrep([]);

/**
 * Nightly pipeline run (#143): the whole pipeline on ordinary mock-data nights with the production
 * model, nothing planted. Passes a night when all five steps succeed; the report step fails on any
 * number `verifyReportNumbers` cannot match, so that covers the brief. Reports, outside the bar,
 * each night's model calls, tokens and cost per step, and its prep against the kitchen's own
 * against what sold.
 */
export async function runPipelineRunEval({
  env,
  model,
  cases = pipelineRunCases,
  lens,
  print,
  warn = () => undefined,
}: PipelineRunEvalOptions): Promise<PipelineRunReport> {
  const outletRows = await env.db
    .select({
      id: outlets.id,
      name: outlets.name,
      location: outlets.location,
      timezone: outlets.timezone,
    })
    .from(outlets);
  let lensFailures = 0;

  async function target(
    input: PipelineRunCase,
    _case: unknown,
    context?: { signal: AbortSignal },
  ): Promise<CaseOutput> {
    const outlet = outletRows.find((o) => o.name === input.outlet);
    if (!outlet) throw new Error(`${input.outlet} is not in the mock data`);
    const output: { trace?: CaseOutput["trace"] } = {};
    const observability: AgentObservabilityOptions = lens
      ? {
          observers: { lens: capturingTrace(lens.observer, output) },
          primaryTrace: "lens",
          errorPolicy: "ignore",
          onObserverError: () => {
            lensFailures++;
          },
        }
      : { observers: {} };
    const metered = meteredSteps(model);
    const { runId, steps } = await runPipelineInProcess({
      db: env.db,
      steps: metered.steps,
      servers: env.servers,
      run: {
        outletId: outlet.id,
        location: outlet.location,
        timezone: outlet.timezone,
        businessDate: input.date,
      },
      trace: {
        tags: ["eval", PIPELINE_RUN_DATASET],
        metadata: {
          eval_dataset: PIPELINE_RUN_DATASET,
          eval_case: input.id,
          night_kind: input.metadata.kind,
          model: model.modelId,
        },
      },
      observability,
      signal: context?.signal,
    });
    const byStep = new Map(steps.map((s) => [s.step, s]));
    const records: StepRecord[] = PIPELINE_STEPS.map((step) => {
      const s = byStep.get(step);
      return {
        step,
        status: s?.status ?? "not-run",
        ...(s?.error ? { error: s.error } : {}),
        duration_ms: metered.durations.get(step) ?? 0,
        usage: metered.usage.get(step) ?? NO_USAGE,
      };
    });
    return {
      steps: records,
      prep: comparePrep(await prepLines(env, runId)),
      ...(output.trace ? { trace: output.trace } : {}),
    };
  }

  // One at a time: each night's step usage is counted by which step is running.
  const result = await runEvalCli({
    name: PIPELINE_RUN_DATASET,
    cases: cases.map((c) => ({ id: c.id, input: c, metadata: c.metadata })),
    target,
    metrics: [runCompleteMetric],
    concurrency: 1,
    caseTimeoutMs: PIPELINE_RUN_TIMEOUT_MS,
    trace: (r: { output?: CaseOutput | undefined }) => r.output?.trace,
    reporters: lens?.reporters ?? [],
    reporterErrorPolicy: "collect",
    format: print ? "pretty" : "quiet",
    maxValueLength: PRINT_MAX_LENGTH,
    ...(print ? { output: { stdout: print } } : {}),
  });

  const records: PipelineRunCaseRecord[] = result.results.map((r) => {
    const c = r.case.input;
    const o = r.output;
    const steps = o?.steps ?? [];
    const usage = sumUsage(steps.map((s) => s.usage));
    const reason =
      r.targetStatus === "failed"
        ? `the pipeline run did not finish: ${errorMessage(r.targetError)}`
        : r.outcome !== "pass"
          ? unfinishedSteps(steps).join("; ")
          : undefined;
    return {
      id: c.id,
      outlet: c.outlet,
      date: c.date,
      forecast_date: addDays(c.date, 1),
      kind: c.metadata.kind,
      outcome: r.outcome,
      ...(reason ? { reason } : {}),
      steps,
      usage,
      cost_usd: costUsd(usage),
      duration_ms: steps.reduce((sum, s) => sum + s.duration_ms, 0),
      prep: o?.prep ?? emptyPrep(),
      ...(o?.trace ? { trace_id: o.trace.traceId } : {}),
    };
  });

  if (lensFailures > 0) {
    warn(`${PIPELINE_RUN_DATASET}: Lens failed ${lensFailures} time(s); scores are unaffected`);
  }
  if (result.reporterErrors.length > 0) {
    warn(`${PIPELINE_RUN_DATASET}: Lens did not receive ${result.reporterErrors.length} score(s)`);
  }

  const per_night: PipelineRunReport["per_night"] = {};
  for (const kind of ["quiet", "spike", "lebaran"] as const) {
    const of = records.filter((r) => r.kind === kind && r.outcome === "pass");
    if (of.length === 0) continue;
    const usage = sumUsage(of.map((r) => r.usage));
    const avg = (n: number) => n / of.length;
    per_night[kind] = {
      nights: of.length,
      cost_usd: avg(costUsd(usage)),
      usage: {
        calls: avg(usage.calls),
        input: Math.round(avg(usage.input)),
        cached_input: Math.round(avg(usage.cached_input)),
        output: Math.round(avg(usage.output)),
      },
      duration_ms: Math.round(avg(of.reduce((s, r) => s + r.duration_ms, 0))),
    };
  }
  const finished = records.filter((r) => r.outcome === "pass");
  const prepOf = (side: "sisaku" | "kitchen") => ({
    over_portions: finished.reduce((s, r) => s + r.prep[side].over_portions, 0),
    under_portions: finished.reduce((s, r) => s + r.prep[side].under_portions, 0),
    over_idr: finished.reduce((s, r) => s + r.prep[side].over_idr, 0),
  });
  const passedCount = finished.length;
  return {
    name: PIPELINE_RUN_DATASET,
    model: model.modelId,
    agents: {
      spike_investigator: SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
      forecast_adjustor: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
    },
    price_usd_per_million: PRICE_USD_PER_MILLION,
    score: { passed: passedCount, total: records.length, bar: PIPELINE_RUN_BAR },
    passed: records.length > 0 && passedCount / records.length >= PIPELINE_RUN_BAR,
    per_night,
    prep: {
      sisaku: prepOf("sisaku"),
      kitchen: prepOf("kitchen"),
      items: finished.reduce((s, r) => s + r.prep.items_compared, 0),
    },
    cases: records,
  };
}

const idr = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;
const usd = (n: number) => `$${n.toFixed(4)}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** The score, each night's cost and prep, the average per kind of night, then what failed. */
export function formatPipelineRunText(report: PipelineRunReport): string {
  const { passed, total, bar } = report.score;
  const lines = [
    `${report.name}: ${passed}/${total} nights finished, bar ${(100 * bar).toFixed(0)}% → ${report.passed ? "PASS" : "FAIL"}`,
  ];
  for (const c of report.cases) {
    const p = c.prep;
    lines.push(
      `  ${c.outcome.toUpperCase()} ${c.id}: ${c.usage.calls} call(s), ${c.usage.input}+${c.usage.output} tokens, ${usd(c.cost_usd)}, ${seconds(c.duration_ms)}; over-prep SisaKu ${p.sisaku.over_portions} (${idr(p.sisaku.over_idr)}) vs kitchen ${p.kitchen.over_portions} (${idr(p.kitchen.over_idr)}) on ${p.items_compared} items`,
    );
    if (c.reason) lines.push(`    ${c.reason}`);
  }
  for (const [kind, s] of Object.entries(report.per_night)) {
    lines.push(
      `  per ${kind} night (${s.nights}): ${usd(s.cost_usd)}, ${s.usage.calls} call(s), ${seconds(s.duration_ms)}`,
    );
  }
  const { sisaku, kitchen, items } = report.prep;
  lines.push(
    `  prep over ${items} item-days: SisaKu over ${sisaku.over_portions} / under ${sisaku.under_portions} portions (${idr(sisaku.over_idr)} over); kitchen over ${kitchen.over_portions} / under ${kitchen.under_portions} (${idr(kitchen.over_idr)} over)`,
  );
  return lines.join("\n");
}
