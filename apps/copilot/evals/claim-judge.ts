import { createHash } from "node:crypto";
import type { CompletionModel } from "@anvia/core";
import { EvalOutcome, llmJudge, type EvalMetric } from "@anvia/core/evals";
import * as z from "zod";

/**
 * Version of the claim judge's instructions (#64). Bump it on every change to the instructions
 * or the prompt, and re-run the calibration set (`judge-calibration.ts`) before trusting a score.
 */
export const CLAIM_JUDGE_VERSION = "2026-12-01.2";

export const CLAIM_JUDGE_INSTRUCTIONS = `You check whether a short text written by an AI agent is supported by the data that agent was given. The text goes into a report for a commercial kitchen in Indonesia; the data is the tool results and prompt the agent saw.

Split the text into atomic factual claims: one fact each (a quantity, a comparison, a cause, an event). For each claim decide whether the data supports it:
- supported: the data states it, or it follows by plain reading of the data, such as comparing two numbers the data gives or the simple arithmetic a claim implies ("12 sold against 30 prepped, so most was left over"). A number rounded from one in the data (3.2 for 3.24) is supported.
- not supported: the data does not state it, contradicts it, or it needs facts the data does not give (weather, events, customer behaviour, staff actions), or a number that is not in the data.
The data may include the agent's own instructions. Use their definitions and background rules (what counts as a sales drop, "How demand moves" guidance) as data, but judge only whether each claim is true to the data, not whether the text follows the agent's writing or process rules. Hedged wording ("may", "likely") does not make an unsupported claim supported.
Item names, dates and identifiers alone are not claims. If the text makes no factual claim, submit an empty list.

Give each claim a short reason naming the data that supports it, or what is missing.`;

/**
 * The first 16 hex characters of the SHA-256 of the instructions and the prompt template (the
 * prompt with placeholders), recorded with every result: an edit to either changes it. A test pins
 * it to `CLAIM_JUDGE_VERSION`.
 */
export function claimJudgeFingerprint(): string {
  const template = claimJudgePrompt({ text: "<text>", sources: ["<source>"] });
  return createHash("sha256")
    .update(`${CLAIM_JUDGE_INSTRUCTIONS}\n\n${template}`)
    .digest("hex")
    .slice(0, 16);
}

export const claimVerdict = z.object({
  claims: z.array(
    z.object({
      claim: z.string(),
      supported: z.boolean(),
      reason: z.string(),
    }),
  ),
});

export type ClaimVerdict = z.infer<typeof claimVerdict>;

/** What the judge reads: the model-written text, and the data it was written from. */
export type JudgedText = {
  text: string;
  /** Each tool result or prompt the writer saw, as text. */
  sources: readonly string[];
};

/** Whether the judge found every claim supported: a text with no claim is supported. */
export const allSupported = (verdict: ClaimVerdict) => verdict.claims.every((c) => c.supported);

/** What every result records about the judge (#64): its model, version and fingerprint. */
export function claimJudgeInfo(model: CompletionModel) {
  return {
    model: model.modelId,
    instructions_version: CLAIM_JUDGE_VERSION,
    instructions_fingerprint: claimJudgeFingerprint(),
  };
}

/** Supported claims and all claims in a verdict. */
export function claimTally(verdict: ClaimVerdict): { supported: number; total: number } {
  return {
    supported: verdict.claims.filter((c) => c.supported).length,
    total: verdict.claims.length,
  };
}

/** The judge's prompt for one text: the data first, then the text to check. */
export function claimJudgePrompt({ text, sources }: JudgedText): string {
  return [
    "Data the agent was given:",
    ...sources.map((source, i) => `--- source ${i + 1} ---\n${source}`),
    "--- end of data ---",
    "",
    "Text to check:",
    text,
  ].join("\n");
}

/**
 * Claim faithfulness (#64): an LLM judge splits a model-written text into claims and marks each
 * supported or not by its data. A case passes when every claim is supported; its score is the
 * verdict, so the run can count supported claims over all claims.
 */
export function claimJudgeMetric<Input, Output>({
  model,
  select,
}: {
  model: CompletionModel;
  select: (output: Output) => JudgedText;
}): EvalMetric<Input, Output, ClaimVerdict, unknown, "claims"> {
  const judge = llmJudge<Input, Output, ClaimVerdict, unknown, "claims">({
    name: "claims",
    model,
    schema: claimVerdict,
    instructions: CLAIM_JUDGE_INSTRUCTIONS,
    prompt: ({ output }) => claimJudgePrompt(select(output)),
    passes: allSupported,
  });
  return {
    ...judge,
    // `llmJudge` writes no comment, and Lens and the terminal show a score's comment.
    async evaluate(args) {
      // Nothing written, nothing to judge: a judge given no text may judge the data instead.
      if (select(args.output).text.trim() === "") {
        return EvalOutcome.pass({ claims: [] }, { comment: "no text to check" });
      }
      const outcome = await judge.evaluate(args);
      if (outcome.outcome === "invalid" || !outcome.score) return outcome;
      return { ...outcome, comment: explainVerdict(outcome.score) };
    },
  };
}

/** Longest comment Lens takes on a score. */
const MAX_COMMENT_LENGTH = 2000;

/** The verdict as text: the tally, then each claim with the judge's reason. */
export function explainVerdict(verdict: ClaimVerdict): string {
  if (verdict.claims.length === 0) return "no claims to check";
  const { supported, total } = claimTally(verdict);
  const text = [
    `${supported}/${total} claims supported`,
    ...verdict.claims.map((c) => `${c.supported ? "✓" : "✗"} ${c.claim}: ${c.reason}`),
  ].join("\n");
  return text.length <= MAX_COMMENT_LENGTH ? text : `${text.slice(0, MAX_COMMENT_LENGTH - 1)}…`;
}
