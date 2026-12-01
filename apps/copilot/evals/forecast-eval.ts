import type { CompletionModel } from "@anvia/core";
import { defineMetric, EvalOutcome, runEvalCli, type EvalReporter } from "@anvia/core/evals";
import type { AgentObservabilityOptions, AgentObserver } from "@anvia/core/observability";
import {
  callMcpTool,
  FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
  forecastAdjustorInstructionsFingerprint,
} from "@sisaku/agents";
import { outlets } from "@sisaku/db";
import type { GetMenuOutput, GetSalesOutput } from "@sisaku/kitchen-mcp";
import { addDays } from "@sisaku/shared";
import { fallbackForecastFor, forecastFor, type ForecastResult } from "@sisaku/worker";
import { STEP_ATTEMPTS } from "@sisaku/worker/queue";
import type { EvalEnvironment } from "./environment";
import {
  FORECAST_BAR,
  mapes,
  scoreForecasts,
  type ItemDay,
  type ItemScore,
  type OverallScore,
} from "./forecast-metrics";

export const FORECAST_DATASET = "forecast";
/** Per attempt, like a Copilot case; the nightly step allows 5 minutes. */
export const FORECAST_TIMEOUT_MS = 90_000;
/** Outlet-days forecast at the same time; each only reads the database. */
export const FORECAST_CONCURRENCY = 4;
/** Longest value printed per case; the JSON result keeps everything. */
const PRINT_MAX_LENGTH = 300;
/** Allows for floating point when comparing a day's MAPEs. */
const EPSILON = 1e-9;

/** One case: one outlet's forecast for one held-out day. */
export type ForecastCaseInput = {
  outlet_id: string;
  outlet: string;
  location: string | null;
  timezone: string;
  date: string;
};

/** What a case did, as the JSON result keeps it. */
export type ForecastDayRecord = {
  /** The case id: the outlet's name in kebab case and the date. */
  id: string;
  date: string;
  outlet: string;
  /** Pass when the forecast did no worse than the statistical baseline that day. */
  outcome: "pass" | "fail" | "invalid";
  reason?: string;
  llm_called: boolean;
  adjusted_count: number;
  attempts: number;
  /** Every attempt failed, so the step's fallback (plain baselines) was scored. */
  degraded: boolean;
  errors: string[];
  /** Each LLM adjustment, with what actually sold that day. */
  adjustments: {
    item_name: string;
    baseline_qty: number;
    adjusted_qty: number;
    actual: number;
    reason: string;
  }[];
  trace_id?: string;
};

/** What the target returns for a case: its record so far, its item-days, and its Lens trace. */
export type ForecastDayOutput = {
  record: Omit<ForecastDayRecord, "id" | "outcome" | "reason" | "trace_id">;
  item_days: ItemDay[];
  trace?: { traceId: string; observationId?: string };
};

/** The forecast and its statistical baseline over only the item-days the LLM was asked about. */
export type LlmDaysScore = {
  forecast_mape: number | null;
  statistical_mape: number | null;
  scored: number;
};

export type ForecastSuiteReport = {
  name: typeof FORECAST_DATASET;
  bar: number;
  model: string;
  instructions_version: string;
  instructions_fingerprint: string;
  held_out: { from: string; to: string; days: number };
  /**
   * The run's verdict: the overall bar is met and no case is invalid. Like a Copilot turn error,
   * a day the model never answered counts against the run.
   */
  passed: boolean;
  overall: OverallScore;
  /** Outlet-days where the adjustment did no harm; not part of the bar. */
  cases: { passed: number; total: number };
  /** Null when no held-out day called the LLM. */
  llm_days: LlmDaysScore | null;
  items: ItemScore[];
  days: ForecastDayRecord[];
};

const pct = (value: number | null) => (value === null ? "n/a" : `${(100 * value).toFixed(1)}%`);

/**
 * A day's forecast MAPE, the score Lens shows per case. It passes when the forecast did no worse
 * than the step's statistical baseline: the LLM adjustment did no harm. Days with no LLM call
 * always pass; a day whose adjustment failed every attempt is invalid. The 15% bar is over the
 * whole run, not here.
 */
export const forecastDayMetric = defineMetric<
  ForecastCaseInput,
  ForecastDayOutput,
  number,
  undefined,
  "mape"
>({
  name: "mape",
  direction: "lower_is_better",
  dataType: "NUMERIC",
  evaluate({ output }) {
    // Like a Copilot turn error: a model that never answered must not pass as a harmless day.
    if (output.record.degraded) {
      return EvalOutcome.invalid(
        `the adjustment failed on every attempt: ${output.record.errors.at(-1) ?? "unknown error"}`,
      );
    }
    const day = mapes(output.item_days);
    const { forecast_mape: f, statistical_mape: s, last_week_mape: l } = day;
    if (f === null || s === null) return EvalOutcome.invalid("nothing sold that day");
    const comment = `forecast ${pct(f)} vs statistical ${pct(s)}, last week ${pct(l)}`;
    return f <= s + EPSILON ? EvalOutcome.pass(f, { comment }) : EvalOutcome.fail(f, { comment });
  },
});

function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  return dates;
}

const kebab = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Forwards to Lens and keeps the trace of the run it started, so the case's score joins it. */
export function capturingTrace(
  inner: AgentObserver,
  output: { trace?: ForecastDayOutput["trace"] },
) {
  const observer: AgentObserver = {
    async startRun(args) {
      const run = await inner.startRun(args);
      if (run?.trace?.traceId) {
        const { traceId, observationId } = run.trace;
        output.trace = { traceId, ...(observationId ? { observationId } : {}) };
      }
      return run;
    },
  };
  return observer;
}

export type ForecastEvalOptions = {
  env: EvalEnvironment;
  model: CompletionModel;
  /** Lens, when configured: traces every adjustor call and receives every case's score. */
  lens?:
    | {
        observer: AgentObserver;
        reporters: readonly EvalReporter<ForecastCaseInput, ForecastDayOutput, unknown>[];
      }
    | undefined;
  /** Receives every case's outcome as text, for the terminal; nothing is printed without it. */
  print?: (text: string) => void;
  /** Things to tell the user that do not change a score, such as Lens failing. */
  warn?: (warning: string) => void;
};

/**
 * Runs the Forecast step for each held-out day at every outlet as a case, as the nightly run the
 * evening before would (business date = the day before), and scores what it would store against
 * what sold. The step reads only sales before the day it forecasts, so the seeded held-out sales
 * never leak into it. Like the pipeline, an adjustment that fails `STEP_ATTEMPTS` times is
 * replaced by the step's fallback. No weather server is connected, so only calendar days call the
 * LLM. Each case gets a MAPE score (`forecastDayMetric`); the run is held to the 15% bar over all
 * cases' item-days together. With Lens, each adjustor call is traced and each score sent with its
 * trace; a failing Lens is reported through `warn` and never changes a score.
 */
export async function runForecastEval({
  env,
  model,
  lens,
  print,
  warn = () => undefined,
}: ForecastEvalOptions): Promise<ForecastSuiteReport> {
  let lensFailures = 0;
  const { from, to } = env.heldOut;
  const dates = datesBetween(from, to);
  const outletRows = await env.db
    .select({
      id: outlets.id,
      name: outlets.name,
      location: outlets.location,
      timezone: outlets.timezone,
    })
    .from(outlets)
    .orderBy(outlets.name);

  // Each outlet's menu names and sales, read once: what sold, and on the same weekday before.
  const lookups = new Map<
    string,
    { names: Map<string, string>; soldOn: (itemId: string, day: string) => number }
  >();
  for (const outlet of outletRows) {
    const menu = await callMcpTool<GetMenuOutput>(env.servers, "get_menu", {
      outlet_id: outlet.id,
    });
    const sold = await callMcpTool<GetSalesOutput>(env.servers, "get_sales", {
      outlet_id: outlet.id,
      from: addDays(from, -7),
      to,
    });
    const soldByKey = new Map(sold.rows.map((r) => [`${r.item_id}|${r.date}`, r.qty_sold]));
    lookups.set(outlet.id, {
      names: new Map(menu.items.map((i) => [i.id, i.name])),
      soldOn: (itemId, day) => soldByKey.get(`${itemId}|${day}`) ?? 0,
    });
  }

  const cases = outletRows.flatMap((outlet) =>
    dates.map((date) => ({
      id: `${kebab(outlet.name)}-${date}`,
      input: {
        outlet_id: outlet.id,
        outlet: outlet.name,
        location: outlet.location,
        timezone: outlet.timezone,
        date,
      } satisfies ForecastCaseInput,
      metadata: { area: outlet.name },
    })),
  );

  async function target(
    input: ForecastCaseInput,
    testCase: { id: string },
  ): Promise<ForecastDayOutput> {
    const { names, soldOn } = lookups.get(input.outlet_id)!;
    const output: { trace?: ForecastDayOutput["trace"] } = {};
    const observability: AgentObservabilityOptions | undefined = lens
      ? {
          observers: { lens: capturingTrace(lens.observer, output) },
          primaryTrace: "lens",
          errorPolicy: "ignore",
          onObserverError: () => {
            lensFailures++;
          },
        }
      : undefined;
    const run = {
      id: `eval-${testCase.id}`,
      outletId: input.outlet_id,
      location: input.location,
      timezone: input.timezone,
      businessDate: addDays(input.date, -1),
    };
    const errors: string[] = [];
    let result: ForecastResult | undefined;
    let attempts = 0;
    while (!result && attempts < STEP_ATTEMPTS) {
      attempts++;
      try {
        result = await forecastFor(
          { model, log: () => undefined },
          {
            run,
            servers: env.servers,
            signal: AbortSignal.timeout(FORECAST_TIMEOUT_MS),
            trace: {
              tags: ["eval", FORECAST_DATASET],
              metadata: {
                eval_dataset: FORECAST_DATASET,
                eval_case: testCase.id,
                instructions_version: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
                model: model.modelId,
              },
            },
            ...(observability ? { observability } : {}),
          },
        );
      } catch (error) {
        errors.push(errorMessage(error));
      }
    }
    const degraded = !result;
    result ??= await fallbackForecastFor({ run, servers: env.servers });

    const adjustments: ForecastDayRecord["adjustments"] = [];
    const item_days: ItemDay[] = [];
    for (const row of result.rows) {
      const item_name = names.get(row.itemId) ?? row.itemId;
      const actual = soldOn(row.itemId, input.date);
      if (row.reason && !degraded) {
        adjustments.push({
          item_name,
          baseline_qty: row.baselineQty,
          adjusted_qty: row.adjustedQty,
          actual,
          reason: row.reason,
        });
      }
      item_days.push({
        outlet: input.outlet,
        item_id: row.itemId,
        item_name,
        date: input.date,
        actual,
        forecast: row.adjustedQty,
        statistical: row.baselineQty,
        last_week: soldOn(row.itemId, addDays(input.date, -7)),
      });
    }
    return {
      record: {
        date: input.date,
        outlet: input.outlet,
        llm_called: result.output.llm_called,
        adjusted_count: result.output.adjusted_count,
        attempts,
        degraded,
        errors,
        adjustments,
      },
      item_days,
      ...(output.trace ? { trace: output.trace } : {}),
    };
  }

  // `exitCode` stays unset: Anvia's exit code fails on any failed case, ours follows the bar.
  const result = await runEvalCli({
    name: FORECAST_DATASET,
    cases,
    target,
    metrics: [forecastDayMetric],
    concurrency: FORECAST_CONCURRENCY,
    caseTimeoutMs: STEP_ATTEMPTS * FORECAST_TIMEOUT_MS + 30_000,
    trace: (r: { output?: ForecastDayOutput | undefined }) => r.output?.trace,
    reporters: lens?.reporters ?? [],
    reporterErrorPolicy: "collect",
    format: print ? "pretty" : "quiet",
    maxValueLength: PRINT_MAX_LENGTH,
    ...(print ? { output: { stdout: print } } : {}),
  });

  const itemDays: ItemDay[] = [];
  const llmItemDays: ItemDay[] = [];
  const days: ForecastDayRecord[] = [];
  for (const r of result.results) {
    // Every case must finish: the bar is over all of them, so a missing day is no score at all.
    if (!r.output) {
      throw new Error(
        `Forecast case ${r.case.id} did not finish: ${errorMessage(r.targetError ?? "timeout")}`,
      );
    }
    const outcome = r.metrics[0]?.outcome;
    const reason =
      outcome?.outcome === "invalid" ? outcome.reason : (outcome?.comment ?? undefined);
    days.push({
      id: r.case.id,
      ...r.output.record,
      outcome: r.outcome,
      ...(reason ? { reason } : {}),
      ...(r.output.trace ? { trace_id: r.output.trace.traceId } : {}),
    });
    itemDays.push(...r.output.item_days);
    if (r.output.record.llm_called) llmItemDays.push(...r.output.item_days);
  }

  // A model that failed everywhere (a wrong model id, a bad key) measured nothing: setup error.
  const asked = days.filter((d) => d.llm_called || d.degraded);
  const failed = asked.filter((d) => d.degraded);
  if (failed.length > 0 && failed.length === asked.length) {
    throw new Error(
      `The forecast adjustor failed on all ${failed.length} outlet-days it was asked about: ${failed[0]!.errors.at(-1) ?? "unknown error"}`,
    );
  }
  if (lensFailures > 0) {
    warn(`forecast: Lens failed ${lensFailures} time(s); scores are unaffected`);
  }
  if (result.reporterErrors.length > 0) {
    warn(`forecast: Lens did not receive ${result.reporterErrors.length} score(s)`);
  }
  const { items, overall } = scoreForecasts(itemDays);
  const llm = mapes(llmItemDays);
  return {
    name: FORECAST_DATASET,
    bar: FORECAST_BAR,
    model: model.modelId,
    instructions_version: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
    instructions_fingerprint: forecastAdjustorInstructionsFingerprint(),
    held_out: { from, to, days: dates.length },
    passed: overall.passed && days.every((d) => d.outcome !== "invalid"),
    overall,
    cases: { passed: days.filter((d) => d.outcome === "pass").length, total: days.length },
    llm_days:
      llmItemDays.length === 0
        ? null
        : {
            forecast_mape: llm.forecast_mape,
            statistical_mape: llm.statistical_mape,
            scored: llm.scored,
          },
    items,
    days,
  };
}

/** The forecast eval's score as plain text: the bar, the adjustment's effect, then each item. */
export function formatForecastText(report: ForecastSuiteReport): string {
  const { overall } = report;
  const invalid = report.days.filter((d) => d.outcome === "invalid").length;
  const verdict = !overall.passed
    ? "FAIL"
    : invalid > 0
      ? `FAIL: ${invalid} invalid case(s), a day the model never answered`
      : "PASS";
  const better =
    overall.improvement === null
      ? "last week is perfect"
      : `${(100 * overall.improvement).toFixed(0)}% better`;
  const lines = [
    `forecast: MAPE ${pct(overall.forecast_mape)} vs same weekday last week ${pct(overall.last_week_mape)} → ${better}, bar ${report.bar * 100}% → ${verdict}`,
    `  statistical baseline ${pct(overall.statistical_mape)} before LLM adjustment (not part of the bar)`,
  ];
  if (report.llm_days) {
    const { forecast_mape: f, statistical_mape: s } = report.llm_days;
    const effect = f === null || s === null ? "" : f < s ? " → helped" : f > s ? " → HURT" : "";
    lines.push(
      `  on the ${report.llm_days.scored} item-days the LLM was asked about: adjusted ${pct(f)}, statistical ${pct(s)}${effect}`,
    );
  }
  lines.push(
    `  ${overall.scored} item-days scored over ${report.held_out.days} days (${report.held_out.from} to ${report.held_out.to}), ${overall.skipped} skipped with no sales`,
  );
  lines.push(
    `  outlet-days where the adjustment did no harm: ${report.cases.passed}/${report.cases.total} (not part of the bar)`,
  );
  const degraded = report.days.filter((d) => d.degraded).length;
  if (degraded > 0) {
    lines.push(`  LLM adjustment failed on ${degraded} outlet-day(s); plain baselines were scored`);
  }
  for (const item of report.items) {
    const label = `${item.outlet} / ${item.item_name}`;
    lines.push(
      `  ${label.padEnd(40)} forecast ${pct(item.forecast_mape).padStart(6)}  last week ${pct(item.last_week_mape).padStart(6)}`,
    );
  }
  for (const day of report.days) {
    if (day.outcome !== "pass") lines.push(`  ✗ ${day.id}: ${day.reason ?? day.outcome}`);
  }
  return lines.join("\n");
}
