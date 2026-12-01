import type { CompletionModel, CompletionRequest } from "@anvia/core";
import { defineMetric, EvalOutcome, runEvalCli, type EvalReporter } from "@anvia/core/evals";
import type { AgentObservabilityOptions, AgentObserver } from "@anvia/core/observability";
import {
  FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
  investigateSpike,
  SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
} from "@sisaku/agents";
import { outlets } from "@sisaku/db";
import { addDays } from "@sisaku/shared";
import { findSpikes, forecastFor } from "@sisaku/worker";
import { STEP_ATTEMPTS } from "@sisaku/worker/queue";
import { confirmed } from "./calibration-cases";
import { claimJudgeInfo, claimJudgeMetric, claimTally, type ClaimVerdict } from "./claim-judge";
import type { EvalEnvironment } from "./environment";
import { faithfulnessCases, type FaithfulnessCase } from "./faithfulness-cases";
import { capturingTrace } from "./lens";
import { numbersIn, unmatchedNumbers } from "./report-numbers";

export const FAITHFULNESS_DATASET = "report-faithfulness";
/** Every number in model-written report text must come from its data (#64). */
export const NUMBERS_BAR = 1;
/** Supported claims over all claims (#64). */
export const CLAIMS_BAR = 0.9;
/** A spike investigation makes up to 6 model requests, then the judge one. */
export const FAITHFULNESS_TIMEOUT_MS = 180_000;
export const FAITHFULNESS_CONCURRENCY = 4;
const PRINT_MAX_LENGTH = 300;
const EPSILON = 1e-9;

/** What a case's writer produced, and what it was given. */
export type FaithfulnessOutput = {
  /** The model-written text the report would carry; empty when the model wrote none. */
  text: string;
  /** The writer's prompt and tool results, as text: the data its numbers must come from. */
  sources: string[];
  /**
   * The writer's instructions. The judge reads them (the forecast adjustor's demand guidance is
   * there), but they are no source of numbers: rule numbers and call limits would excuse invented
   * small numbers.
   */
  instructions: string;
  trace?: { traceId: string; observationId?: string };
};

/** One case as the JSON result keeps it. */
export type FaithfulnessCaseRecord = {
  id: string;
  kind: FaithfulnessCase["kind"];
  outlet: string;
  date: string;
  item?: string;
  outcome: "pass" | "fail" | "invalid";
  reason?: string;
  text: string;
  sources: string[];
  instructions: string;
  unmatched_numbers: string[];
  claims: ClaimVerdict["claims"];
  trace_id?: string;
};

export type FaithfulnessReport = {
  name: typeof FAITHFULNESS_DATASET;
  /** The model that wrote the text, as the pipeline runs it (`LLM_MODEL_ID`). */
  writer_model: string;
  judge: ReturnType<typeof claimJudgeInfo> & {
    /** Whether the maintainer confirmed the calibration labels; until then claims are provisional. */
    labels_confirmed: boolean;
  };
  /** The instructions versions of the agents whose text was checked. */
  writers: { spike_investigator: string; forecast_adjustor: string };
  /** Cases whose every number comes from their data. */
  numbers: { passed: number; total: number; bar: number; met: boolean };
  /** Supported claims over all claims, across every case. */
  claims: { supported: number; total: number; share: number; bar: number; met: boolean };
  /**
   * Cases where the model wrote no text (an unexplained spike, or no forecast adjustment), so
   * nothing was checked. Not a failure, since that is a valid answer, but an answer that failed to
   * parse looks the same, so they are listed.
   */
  no_text: string[];
  /** Both bars met, and no case invalid. */
  passed: boolean;
  cases: FaithfulnessCaseRecord[];
};

/** A request's prompt and tool results: the data the writer read. */
function requestSources(request: CompletionRequest | undefined): string[] {
  if (!request) return [];
  const sources: string[] = [];
  for (const message of request.chatHistory) {
    if (message.role === "user") {
      sources.push(
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result") continue;
        const { output } = part;
        const value =
          output.type === "text" || output.type === "error-text"
            ? output.value
            : JSON.stringify("value" in output ? output.value : output);
        sources.push(`${part.toolName} result: ${value}`);
      }
    }
  }
  return sources;
}

/** `model`, keeping its last request: its history holds every tool result the writer saw. */
function recording(model: CompletionModel) {
  const seen: { last?: CompletionRequest } = {};
  const wrapped = new Proxy(model, {
    get(target, property) {
      if (property === "completion") {
        return (request: CompletionRequest) => {
          seen.last = request;
          return target.completion(request);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    model: wrapped,
    sources: () => requestSources(seen.last),
    instructions: () => seen.last?.instructions ?? "",
  };
}

/** Why a case did not pass, from its two metrics; undefined when it passed. */
function failureReason(
  numbers: EvalOutcome<number> | undefined,
  claims: EvalOutcome<ClaimVerdict> | undefined,
  verdict: ClaimVerdict | undefined,
): string | undefined {
  const reasons: string[] = [];
  if (numbers?.outcome === "invalid") reasons.push(numbers.reason);
  else if (numbers?.outcome === "fail") reasons.push(numbers.comment ?? "numbers failed");
  if (claims?.outcome === "invalid") reasons.push(claims.reason);
  else if (claims?.outcome === "fail" && verdict) {
    const unsupported = verdict.claims.filter((c) => !c.supported).map((c) => c.claim);
    reasons.push(`unsupported: ${unsupported.join(" | ")}`);
  }
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

const numbersMetric = defineMetric<
  FaithfulnessCase,
  FaithfulnessOutput,
  number,
  unknown,
  "numbers"
>({
  name: "numbers",
  direction: "lower_is_better",
  dataType: "NUMERIC",
  evaluate({ output }) {
    const unmatched = unmatchedNumbers(output.text, output.sources);
    if (unmatched.length > 0) {
      return EvalOutcome.fail(unmatched.length, {
        comment: `numbers not in its data: ${unmatched.join(", ")}`,
      });
    }
    // Lens and the terminal show the comment, so a pass says what was checked too.
    const count = numbersIn(output.text).length;
    const comment =
      count === 0
        ? "no numbers to check"
        : `${count} number${count === 1 ? "" : "s"}, all in its data`;
    return EvalOutcome.pass(0, { comment });
  },
});

export type FaithfulnessEvalOptions = {
  env: EvalEnvironment;
  /** The model the pipeline's agents write with. */
  writer: CompletionModel;
  /** The model that judges claims. */
  judge: CompletionModel;
  /** Defaults to every case in `faithfulness-cases.ts`. */
  cases?: readonly FaithfulnessCase[];
  lens?:
    | {
        observer: AgentObserver;
        reporters: readonly EvalReporter<FaithfulnessCase, FaithfulnessOutput, unknown>[];
      }
    | undefined;
  print?: (text: string) => void;
  warn?: (warning: string) => void;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Report faithfulness (#64): regenerates the model-written text that reports carry verbatim, a
 * spike investigator's evidence or a forecast adjustor's reasons, from the seeded mock data, then
 * checks every number in it against the data the writer saw (code, 100% of cases) and has an LLM
 * judge mark each claim supported or not (90% of all claims). The fixed-code report around that
 * text is verified at runtime by `verifyReportNumbers` (ADR 0022).
 */
export async function runFaithfulnessEval({
  env,
  writer,
  judge,
  cases = faithfulnessCases,
  lens,
  print,
  warn = () => undefined,
}: FaithfulnessEvalOptions): Promise<FaithfulnessReport> {
  const outletRows = await env.db
    .select({
      id: outlets.id,
      name: outlets.name,
      location: outlets.location,
      timezone: outlets.timezone,
    })
    .from(outlets);
  const outletNamed = (name: string) => {
    const outlet = outletRows.find((o) => o.name === name);
    if (!outlet) throw new Error(`${name} is not in the mock data`);
    return outlet;
  };
  let lensFailures = 0;

  async function target(input: FaithfulnessCase): Promise<FaithfulnessOutput> {
    const outlet = outletNamed(input.outlet);
    const output: { trace?: FaithfulnessOutput["trace"] } = {};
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
    const trace = {
      tags: ["eval", FAITHFULNESS_DATASET],
      metadata: {
        eval_dataset: FAITHFULNESS_DATASET,
        eval_case: input.id,
        model: writer.modelId,
      },
    };
    const signal = AbortSignal.timeout(FAITHFULNESS_TIMEOUT_MS);
    const run = {
      id: `eval-${input.id}`,
      outletId: outlet.id,
      location: outlet.location,
      timezone: outlet.timezone,
      businessDate: input.kind === "spike" ? input.date : addDays(input.date, -1),
    };
    const spike =
      input.kind === "spike"
        ? (await findSpikes({ run, servers: env.servers })).spikes.find(
            (s) => s.item_name === input.item,
          )
        : undefined;
    if (input.kind === "spike" && !spike) {
      throw new Error(`${input.id}: no waste spike for ${input.item} on ${input.date}`);
    }

    /** One attempt of the writer: its text, and any data it set itself that the text may quote. */
    async function write(model: CompletionModel): Promise<{ text: string; own: string[] }> {
      if (spike) {
        const explanation = await investigateSpike({
          model,
          servers: env.servers,
          outletId: outlet.id,
          timezone: outlet.timezone,
          spike: { ...spike, business_date: input.date },
          trace,
          ...(observability ? { observability } : {}),
          abortSignal: signal,
        });
        return { text: explanation.evidence?.trim() ?? "", own: [] };
      }
      const { rows } = await forecastFor(
        { model, log: () => undefined },
        { run, servers: env.servers, signal, trace, ...(observability ? { observability } : {}) },
      );
      const adjusted = rows.filter((r) => r.model !== "baseline" && r.reason);
      // The report shows one "Alasan" per item; the same reason is checked once.
      const reasons = [...new Set(adjusted.map((r) => r.reason!.trim()))];
      return {
        text: reasons.join("\n"),
        // A reason may quote the quantity its adjustment set, which is in no prompt.
        own: adjusted.map((r) => `Adjusted quantity: adjusted_qty=${r.adjustedQty}`),
      };
    }

    // Like the pipeline, which retries a step STEP_ATTEMPTS times, a failed writer gets retries;
    // only a writer that never answers makes the case invalid.
    let lastError: unknown;
    for (let attempt = 1; attempt <= STEP_ATTEMPTS; attempt++) {
      const recorded = recording(writer);
      try {
        const { text, own } = await write(recorded.model);
        return {
          text,
          sources: [...recorded.sources(), ...own],
          instructions: recorded.instructions(),
          ...(output.trace ? { trace: output.trace } : {}),
        };
      } catch (error) {
        lastError = error;
        if (signal.aborted) break;
      }
    }
    throw lastError;
  }

  // `exitCode` stays unset: Anvia's exit code fails on any failed case, ours follows the bars.
  const result = await runEvalCli({
    name: FAITHFULNESS_DATASET,
    cases: cases.map((c) => ({ id: c.id, input: c, metadata: { area: c.kind } })),
    target,
    metrics: [
      numbersMetric,
      claimJudgeMetric<FaithfulnessCase, FaithfulnessOutput>({
        model: judge,
        select: (o) => ({
          text: o.text,
          sources: o.instructions ? [o.instructions, ...o.sources] : o.sources,
        }),
      }),
    ],
    concurrency: FAITHFULNESS_CONCURRENCY,
    caseTimeoutMs: FAITHFULNESS_TIMEOUT_MS + 30_000,
    trace: (r: { output?: FaithfulnessOutput | undefined }) => r.output?.trace,
    reporters: lens?.reporters ?? [],
    reporterErrorPolicy: "collect",
    format: print ? "pretty" : "quiet",
    maxValueLength: PRINT_MAX_LENGTH,
    ...(print ? { output: { stdout: print } } : {}),
  });

  const records: FaithfulnessCaseRecord[] = [];
  let numbersPassed = 0;
  let supported = 0;
  let total = 0;
  for (const r of result.results) {
    const numbers = r.metrics.find((m) => m.metricName === "numbers")?.outcome;
    const claims = r.metrics.find((m) => m.metricName === "claims")?.outcome;
    const verdict =
      claims && claims.outcome !== "invalid" ? (claims.score as ClaimVerdict) : undefined;
    if (numbers?.outcome === "pass") numbersPassed++;
    if (verdict) {
      const tally = claimTally(verdict);
      supported += tally.supported;
      total += tally.total;
    }
    const reason =
      r.targetStatus === "failed"
        ? `the writer did not answer: ${errorMessage(r.targetError)}`
        : failureReason(numbers, claims as EvalOutcome<ClaimVerdict> | undefined, verdict);
    records.push({
      id: r.case.id,
      kind: r.case.input.kind,
      outlet: r.case.input.outlet,
      date: r.case.input.date,
      ...(r.case.input.kind === "spike" ? { item: r.case.input.item } : {}),
      outcome: r.outcome,
      ...(reason ? { reason } : {}),
      text: r.output?.text ?? "",
      sources: r.output?.sources ?? [],
      instructions: r.output?.instructions ?? "",
      unmatched_numbers: r.output ? unmatchedNumbers(r.output.text, r.output.sources) : [],
      claims: verdict?.claims ?? [],
      ...(r.output?.trace ? { trace_id: r.output.trace.traceId } : {}),
    });
  }

  if (lensFailures > 0) {
    warn(`${FAITHFULNESS_DATASET}: Lens failed ${lensFailures} time(s); scores are unaffected`);
  }
  if (result.reporterErrors.length > 0) {
    warn(`${FAITHFULNESS_DATASET}: Lens did not receive ${result.reporterErrors.length} score(s)`);
  }
  const share = total === 0 ? 1 : supported / total;
  const numbersMet = numbersPassed / records.length >= NUMBERS_BAR - EPSILON;
  const claimsMet = share >= CLAIMS_BAR - EPSILON;
  return {
    name: FAITHFULNESS_DATASET,
    writer_model: writer.modelId,
    judge: { ...claimJudgeInfo(judge), labels_confirmed: confirmed },
    writers: {
      spike_investigator: SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
      forecast_adjustor: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
    },
    numbers: { passed: numbersPassed, total: records.length, bar: NUMBERS_BAR, met: numbersMet },
    claims: { supported, total, share, bar: CLAIMS_BAR, met: claimsMet },
    no_text: records.filter((c) => c.outcome !== "invalid" && c.text === "").map((c) => c.id),
    passed: numbersMet && claimsMet && records.every((c) => c.outcome !== "invalid"),
    cases: records,
  };
}

const percent = (share: number) => `${(100 * share).toFixed(0)}%`;
const verdict = (met: boolean) => (met ? "PASS" : "FAIL");

/** The run's score as plain text: both bars, then every case that did not pass. */
export function formatFaithfulnessText(report: FaithfulnessReport): string {
  const { numbers, claims } = report;
  const invalid = report.cases.filter((c) => c.outcome === "invalid").length;
  const lines = [
    `${report.name}: numbers ${numbers.passed}/${numbers.total} (${percent(numbers.passed / numbers.total)}), bar ${percent(numbers.bar)} → ${verdict(numbers.met)}; claims ${claims.supported}/${claims.total} (${percent(claims.share)}), bar ${percent(claims.bar)} → ${verdict(claims.met)}${invalid > 0 ? `; ${invalid} invalid case(s) → FAIL` : ""}`,
    `  judge ${report.judge.model}, instructions ${report.judge.instructions_version} (${report.judge.instructions_fingerprint})${report.judge.labels_confirmed ? "" : "; calibration labels not yet confirmed, so the claim score provisional"}`,
  ];
  if (report.no_text.length > 0) {
    lines.push(
      `  ${report.no_text.length} case(s) with no model text, so nothing checked: ${report.no_text.join(", ")}`,
    );
  }
  for (const c of report.cases) {
    if (c.outcome !== "pass") lines.push(`  ✗ ${c.id}: ${c.reason ?? c.outcome}`);
  }
  return lines.join("\n");
}
