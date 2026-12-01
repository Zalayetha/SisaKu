import type { CompletionModel } from "@anvia/core";
import { defineMetric, EvalOutcome, runEvalCli, type EvalReporter } from "@anvia/core/evals";
import { calibrationCases, confirmed, type CalibrationCase } from "./calibration-cases";
import {
  CLAIM_JUDGE_VERSION,
  claimJudgeFingerprint,
  claimJudgeMetric,
  type ClaimVerdict,
  type JudgedText,
} from "./claim-judge";

export const CALIBRATION_DATASET = "judge-calibration";
/** Texts on which the judge must agree with the human label before its score is trusted. */
export const CALIBRATION_BAR = 0.9;
const EPSILON = 1e-9;
const PRINT_MAX_LENGTH = 300;

type Label = CalibrationCase["label"];
type Verdict = "supported" | "unsupported" | "invalid";

export type CalibrationCaseRecord = {
  id: string;
  human: "supported" | "unsupported";
  judge: Verdict;
  agreed: boolean;
  why: string;
  claims: ClaimVerdict["claims"];
  reason?: string;
};

export type CalibrationReport = {
  name: typeof CALIBRATION_DATASET;
  judge: { model: string; instructions_version: string; instructions_fingerprint: string };
  /** Whether the maintainer has reviewed the labels (`calibration-cases.ts`). */
  labels_confirmed: boolean;
  agreed: number;
  total: number;
  bar: number;
  met: boolean;
  cases: CalibrationCaseRecord[];
};

/**
 * Runs the claim judge over the hand-labelled calibration texts (#64) and counts the texts where
 * its verdict (every claim supported, or not) agrees with the human label.
 */
export async function runJudgeCalibration({
  judge,
  cases = calibrationCases,
  reporters = [],
  print,
}: {
  judge: CompletionModel;
  cases?: readonly CalibrationCase[];
  reporters?: readonly EvalReporter<JudgedText, JudgedText, unknown>[];
  print?: (text: string) => void;
}): Promise<CalibrationReport> {
  const judgeMetric = claimJudgeMetric<JudgedText, JudgedText>({
    model: judge,
    select: (output) => output,
  });
  const verdicts = new Map<string, ClaimVerdict>();
  const agrees = defineMetric<JudgedText, JudgedText, boolean, Label, "agrees">({
    name: "agrees",
    dataType: "BOOLEAN",
    async evaluate(args) {
      const inner = await judgeMetric.evaluate(args);
      if (inner.outcome === "invalid") return EvalOutcome.invalid(inner.reason);
      if (!inner.score) return EvalOutcome.invalid("the judge gave no verdict");
      verdicts.set(args.case.id, inner.score);
      const supported = inner.outcome === "pass";
      const human = args.case.expected!.faithful;
      const comment = `human ${human ? "supported" : "unsupported"}, judge ${supported ? "supported" : "unsupported"}`;
      return supported === human
        ? EvalOutcome.pass(true, { comment })
        : EvalOutcome.fail(false, { comment });
    },
  });

  const result = await runEvalCli({
    name: CALIBRATION_DATASET,
    cases: cases.map((c) => ({ id: c.id, input: c.judged, expected: c.label })),
    target: (input: JudgedText) => input,
    metrics: [agrees],
    concurrency: 4,
    reporters,
    reporterErrorPolicy: "collect",
    format: print ? "pretty" : "quiet",
    maxValueLength: PRINT_MAX_LENGTH,
    ...(print ? { output: { stdout: print } } : {}),
  });

  const records = result.results.map((r): CalibrationCaseRecord => {
    const label = r.case.expected!;
    const outcome = r.metrics[0]?.outcome;
    const verdict = verdicts.get(r.case.id);
    const judged: Verdict =
      !verdict || outcome?.outcome === "invalid"
        ? "invalid"
        : verdict.claims.every((c) => c.supported)
          ? "supported"
          : "unsupported";
    return {
      id: r.case.id,
      human: label.faithful ? "supported" : "unsupported",
      judge: judged,
      agreed: r.outcome === "pass",
      why: label.why,
      claims: verdict?.claims ?? [],
      ...(outcome?.outcome === "invalid" ? { reason: outcome.reason } : {}),
    };
  });
  const agreed = records.filter((r) => r.agreed).length;
  return {
    name: CALIBRATION_DATASET,
    judge: {
      model: judge.modelId,
      instructions_version: CLAIM_JUDGE_VERSION,
      instructions_fingerprint: claimJudgeFingerprint(),
    },
    labels_confirmed: confirmed,
    agreed,
    total: records.length,
    bar: CALIBRATION_BAR,
    met: agreed / records.length >= CALIBRATION_BAR - EPSILON,
    cases: records,
  };
}

/** The calibration as plain text: agreement against the bar, then every disagreement. */
export function formatCalibrationText(report: CalibrationReport): string {
  const lines = [
    `${report.name}: judge agrees with the human label on ${report.agreed}/${report.total} (${((100 * report.agreed) / report.total).toFixed(0)}%), bar ${report.bar * 100}% → ${report.met ? "PASS" : "FAIL"}`,
  ];
  if (!report.labels_confirmed) {
    lines.push("  labels not yet confirmed by the maintainer: the judge's score is provisional");
  }
  for (const c of report.cases) {
    if (!c.agreed) {
      lines.push(
        `  ✗ ${c.id}: human ${c.human}, judge ${c.judge}${c.reason ? ` (${c.reason})` : ""}`,
      );
    }
  }
  return lines.join("\n");
}
