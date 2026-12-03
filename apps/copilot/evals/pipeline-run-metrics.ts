import type { Usage } from "@anvia/core";
import { defineMetric, EvalOutcome } from "@anvia/core/evals";
import { PIPELINE_STEPS, type PipelineStep } from "@sisaku/db";

/**
 * gpt-6-luna's price in US dollars per million tokens, as the maintainer set it in Lens on
 * 2026-12-03. Cached input is billed at the input rate. A different model or price makes the
 * cost wrong: change these with it.
 */
export const PRICE_USD_PER_MILLION = { input: 0.11, cachedInput: 0.11, output: 0.55 } as const;

/** Model calls and tokens. `input` includes `cached_input`, as the OpenAI provider reports it. */
export type TokenUsage = {
  calls: number;
  input: number;
  cached_input: number;
  output: number;
};

export const NO_USAGE: TokenUsage = { calls: 0, input: 0, cached_input: 0, output: 0 };

/** `total` with one more completion's usage. */
export function addUsage(total: TokenUsage, usage: Usage): TokenUsage {
  return {
    calls: total.calls + 1,
    input: total.input + usage.inputTokens,
    cached_input: total.cached_input + usage.cachedInputTokens,
    output: total.output + usage.outputTokens,
  };
}

export function sumUsage(usages: readonly TokenUsage[]): TokenUsage {
  return usages.reduce(
    (a, b) => ({
      calls: a.calls + b.calls,
      input: a.input + b.input,
      cached_input: a.cached_input + b.cached_input,
      output: a.output + b.output,
    }),
    NO_USAGE,
  );
}

/** The usage's price in US dollars, at `PRICE_USD_PER_MILLION`. */
export function costUsd(usage: TokenUsage): number {
  const uncached = usage.input - usage.cached_input;
  const p = PRICE_USD_PER_MILLION;
  return (uncached * p.input + usage.cached_input * p.cachedInput + usage.output * p.output) / 1e6;
}

/** One step of a run as the eval records it. */
export type StepRecord = {
  step: PipelineStep;
  status: "succeeded" | "degraded" | "failed" | "not-run";
  error?: string;
  /** Wall time over all its attempts and its fallback. */
  duration_ms: number;
  usage: TokenUsage;
};

/** One menu item on the day forecast: what SisaKu said to prep, what the kitchen prepped, what sold. */
export type PrepLine = {
  item: string;
  cost_per_portion: number;
  /** The run's recommendation. */
  sisaku_prep: number;
  /** The kitchen's own prep log for the day, if it has one. */
  kitchen_prep: number | null;
  /** 0 when the item has no sales row that day. */
  sold: number;
};

/** Portions prepped over and under what sold, and the Rupiah of the portions over. */
export type PrepTally = { over_portions: number; under_portions: number; over_idr: number };

export type PrepComparison = {
  /** Items with both a recommendation and a kitchen prep log; the tallies cover only these. */
  items_compared: number;
  sisaku: PrepTally;
  kitchen: PrepTally;
  lines: PrepLine[];
};

function tally(lines: readonly PrepLine[], prepOf: (line: PrepLine) => number): PrepTally {
  let over_portions = 0;
  let under_portions = 0;
  let over_idr = 0;
  for (const line of lines) {
    const diff = prepOf(line) - line.sold;
    if (diff > 0) {
      over_portions += diff;
      over_idr += diff * line.cost_per_portion;
    } else under_portions -= diff;
  }
  return { over_portions, under_portions, over_idr: Math.round(over_idr) };
}

/**
 * SisaKu's prep against the kitchen's, both against what sold. Only items with both are tallied,
 * so the two sides cover the same items.
 */
export function comparePrep(lines: readonly PrepLine[]): PrepComparison {
  const both = lines.filter((l) => l.kitchen_prep !== null);
  return {
    items_compared: both.length,
    sisaku: tally(both, (l) => l.sisaku_prep),
    kitchen: tally(both, (l) => l.kitchen_prep!),
    lines: [...lines],
  };
}

/** What one pipeline run did, as the run eval (#143) checks it. */
export type PipelineRunOutput = {
  steps: StepRecord[];
  prep: PrepComparison;
};

/** Every step that did not succeed, as `<step> <status>: <error>`. */
export function unfinishedSteps(steps: readonly StepRecord[]): string[] {
  const byStep = new Map(steps.map((s) => [s.step, s]));
  return PIPELINE_STEPS.flatMap((step) => {
    const s = byStep.get(step);
    if (s?.status === "succeeded") return [];
    const status = s?.status ?? "not-run";
    return [`${step} ${status}${s?.error ? `: ${s.error}` : ""}`];
  });
}

/** Passes when every step of the run succeeded: none fell back, failed or was left unrun. */
export const runCompleteMetric = defineMetric<
  unknown,
  PipelineRunOutput,
  boolean,
  unknown,
  "run-complete"
>({
  name: "run-complete",
  evaluate({ output }) {
    const unfinished = unfinishedSteps(output.steps);
    if (unfinished.length > 0) return EvalOutcome.fail(false, { comment: unfinished.join("; ") });
    const usage = sumUsage(output.steps.map((s) => s.usage));
    return EvalOutcome.pass(true, {
      comment: `5/5 steps; ${usage.calls} model call(s), $${costUsd(usage).toFixed(4)}`,
    });
  },
});
