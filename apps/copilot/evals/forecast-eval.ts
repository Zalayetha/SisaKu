import type { CompletionModel } from "@anvia/core";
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

/** Per attempt, like a Copilot case; the nightly step allows 5 minutes. */
export const FORECAST_TIMEOUT_MS = 90_000;

/** One outlet's forecast for one held-out day, as the JSON result keeps it. */
export type ForecastDayRecord = {
  date: string;
  outlet: string;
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
};

/** The forecast and its statistical baseline over only the item-days the LLM was asked about. */
export type LlmDaysScore = {
  forecast_mape: number | null;
  statistical_mape: number | null;
  scored: number;
};

export type ForecastSuiteReport = {
  name: "forecast";
  bar: number;
  model: string;
  instructions_version: string;
  instructions_fingerprint: string;
  held_out: { from: string; to: string; days: number };
  overall: OverallScore;
  /** Null when no held-out day called the LLM. */
  llm_days: LlmDaysScore | null;
  items: ItemScore[];
  days: ForecastDayRecord[];
};

function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  return dates;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs the Forecast step for each held-out day at every outlet, as the nightly run the evening
 * before would (business date = the day before), and scores what it would store against what
 * sold. The step reads only sales before the day it forecasts, so the seeded held-out sales never
 * leak into it. Like the pipeline, an adjustment that fails `STEP_ATTEMPTS` times is replaced by
 * the step's fallback. No weather server is connected, so only calendar days call the LLM.
 * With Lens, each adjustor call is traced with the eval's metadata; a failing Lens is ignored and
 * reported through `warn`, so it never changes a score.
 */
export async function runForecastEval({
  env,
  model,
  lens,
  warn = () => undefined,
}: {
  env: EvalEnvironment;
  model: CompletionModel;
  lens?: { observer: AgentObserver } | undefined;
  warn?: (warning: string) => void;
}): Promise<ForecastSuiteReport> {
  let lensFailures = 0;
  const observability: AgentObservabilityOptions | undefined = lens
    ? {
        observers: { lens: lens.observer },
        primaryTrace: "lens",
        errorPolicy: "ignore",
        onObserverError: () => {
          lensFailures++;
        },
      }
    : undefined;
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

  const itemDays: ItemDay[] = [];
  const llmItemDays: ItemDay[] = [];
  const days: ForecastDayRecord[] = [];
  for (const outlet of outletRows) {
    const menu = await callMcpTool<GetMenuOutput>(env.servers, "get_menu", {
      outlet_id: outlet.id,
    });
    const names = new Map(menu.items.map((i) => [i.id, i.name]));
    const sold = await callMcpTool<GetSalesOutput>(env.servers, "get_sales", {
      outlet_id: outlet.id,
      from: addDays(from, -7),
      to,
    });
    const soldByKey = new Map(sold.rows.map((r) => [`${r.item_id}|${r.date}`, r.qty_sold]));
    const soldOn = (itemId: string, day: string) => soldByKey.get(`${itemId}|${day}`) ?? 0;

    for (const date of dates) {
      const run = {
        id: `eval-${outlet.id}-${date}`,
        outletId: outlet.id,
        location: outlet.location,
        timezone: outlet.timezone,
        businessDate: addDays(date, -1),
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
                tags: ["eval", "forecast"],
                metadata: {
                  eval_dataset: "forecast",
                  eval_case: `${outlet.name} ${date}`,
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
      for (const row of result.rows) {
        const item_name = names.get(row.itemId) ?? row.itemId;
        if (row.reason && !degraded) {
          adjustments.push({
            item_name,
            baseline_qty: row.baselineQty,
            adjusted_qty: row.adjustedQty,
            actual: soldOn(row.itemId, date),
            reason: row.reason,
          });
        }
        const itemDay: ItemDay = {
          outlet: outlet.name,
          item_id: row.itemId,
          item_name,
          date,
          actual: soldOn(row.itemId, date),
          forecast: row.adjustedQty,
          statistical: row.baselineQty,
          last_week: soldOn(row.itemId, addDays(date, -7)),
        };
        itemDays.push(itemDay);
        if (result.output.llm_called) llmItemDays.push(itemDay);
      }
      days.push({
        date,
        outlet: outlet.name,
        llm_called: result.output.llm_called,
        adjusted_count: result.output.adjusted_count,
        attempts,
        degraded,
        errors,
        adjustments,
      });
    }
  }

  if (lensFailures > 0) {
    warn(`forecast: Lens failed ${lensFailures} time(s); scores are unaffected`);
  }
  const { items, overall } = scoreForecasts(itemDays);
  const llm = mapes(llmItemDays);
  return {
    name: "forecast",
    bar: FORECAST_BAR,
    model: model.modelId,
    instructions_version: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
    instructions_fingerprint: forecastAdjustorInstructionsFingerprint(),
    held_out: { from, to, days: dates.length },
    overall,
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

const pct = (value: number | null) => (value === null ? "n/a" : `${(100 * value).toFixed(1)}%`);

/** The forecast eval's score as plain text: the bar, the adjustment's effect, then each item. */
export function formatForecastText(report: ForecastSuiteReport): string {
  const { overall } = report;
  const verdict = overall.passed ? "PASS" : "FAIL";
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
  return lines.join("\n");
}
