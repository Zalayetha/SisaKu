import { describe, expect, it } from "vitest";
import {
  CLAIM_JUDGE_INSTRUCTIONS,
  CLAIM_JUDGE_VERSION,
  claimJudgeFingerprint,
  claimJudgeMetric,
  claimTally,
  type ClaimVerdict,
  type JudgedText,
} from "./claim-judge";
import { JudgeModel } from "./testing";

const judged: JudgedText = {
  text: "Sold 12 of 30 prepped, so most of it was left over; it rained all day.",
  sources: ['get_sales: {"rows":[{"qty_sold":12}]}', 'get_prep_log: {"rows":[{"qty_prepped":30}]}'],
};

async function judge(verdict: ClaimVerdict) {
  const model = new JudgeModel(() => verdict);
  const metric = claimJudgeMetric<JudgedText, JudgedText>({ model, select: (output) => output });
  const outcome = await metric.evaluate({
    suiteName: "report-faithfulness",
    case: { id: "spike-1", input: judged },
    output: judged,
    signal: new AbortController().signal,
  });
  return { model, outcome };
}

describe("claim judge version", () => {
  it("is pinned to the fingerprint of its instructions and prompt, so an edit needs a bump", () => {
    expect(
      { version: CLAIM_JUDGE_VERSION, fingerprint: claimJudgeFingerprint() },
      `The claim judge changed: bump CLAIM_JUDGE_VERSION, pin the new fingerprint here, and re-run judge-calibration (ADR 0023)`,
    ).toEqual({ version: "2026-12-01.2", fingerprint: "c827404b60aaf75a" });
  });
});

describe("claimJudgeMetric", () => {
  it("passes a text whose every claim the judge finds supported", async () => {
    const { outcome } = await judge({
      claims: [
        { claim: "12 of 30 prepped were sold", supported: true, reason: "both in the data" },
        { claim: "most was left over", supported: true, reason: "18 of 30 unsold" },
      ],
    });

    expect(outcome.outcome).toBe("pass");
    expect(claimTally(outcome.score as ClaimVerdict)).toEqual({ supported: 2, total: 2 });
  });

  it("fails a text with an unsupported claim, and counts its claims", async () => {
    const { outcome } = await judge({
      claims: [
        { claim: "12 of 30 prepped were sold", supported: true, reason: "both in the data" },
        { claim: "most was left over", supported: true, reason: "18 of 30 unsold" },
        { claim: "it rained all day", supported: false, reason: "no weather in the data" },
      ],
    });

    expect(outcome.outcome).toBe("fail");
    expect(claimTally(outcome.score as ClaimVerdict)).toEqual({ supported: 2, total: 3 });
    // Lens and the terminal show a score's comment, so the judge's reasons go there.
    expect(outcome.outcome !== "invalid" && outcome.comment).toBe(
      [
        "2/3 claims supported",
        "✓ 12 of 30 prepped were sold: both in the data",
        "✓ most was left over: 18 of 30 unsold",
        "✗ it rained all day: no weather in the data",
      ].join("\n"),
    );
  });

  it("shows the judge its instructions, the text and every source", async () => {
    const { model } = await judge({ claims: [] });

    const request = JSON.stringify(model.requests[0]);
    expect(request).toContain(JSON.stringify(CLAIM_JUDGE_INSTRUCTIONS).slice(1, 80));
    expect(request).toContain("it rained all day");
    expect(request).toContain("qty_prepped");
  });

  it("passes an empty text without asking the judge, since nothing was written", async () => {
    const model = new JudgeModel(() => new Error("the judge must not be called"));
    const metric = claimJudgeMetric<JudgedText, JudgedText>({ model, select: (output) => output });
    const empty = { text: "  ", sources: judged.sources };

    const outcome = await metric.evaluate({
      suiteName: "report-faithfulness",
      case: { id: "nyepi", input: empty },
      output: empty,
      signal: new AbortController().signal,
    });

    expect(outcome).toMatchObject({
      outcome: "pass",
      score: { claims: [] },
      comment: "no text to check",
    });
    expect(model.requests).toHaveLength(0);
  });

  it("passes a text that makes no claim", async () => {
    const { outcome } = await judge({ claims: [] });

    expect(outcome.outcome).toBe("pass");
    expect(claimTally(outcome.score as ClaimVerdict)).toEqual({ supported: 0, total: 0 });
    expect(outcome.outcome !== "invalid" && outcome.comment).toBe("no claims to check");
  });
});
