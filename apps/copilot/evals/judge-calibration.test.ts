import { describe, expect, it } from "vitest";
import { calibrationCases } from "./calibration-cases";
import { CLAIM_JUDGE_VERSION } from "./claim-judge";
import { formatCalibrationText, runJudgeCalibration } from "./judge-calibration";
import { JudgeModel } from "./testing";

/** A judge that marks the text unsupported exactly when `flags` says so. */
const judgeFlagging = (flags: (text: string) => boolean) =>
  new JudgeModel((prompt) => {
    const text = prompt.split("Text to check:\n")[1] ?? "";
    return {
      claims: [{ claim: text, supported: !flags(text), reason: "scripted" }],
    };
  });

const unfaithfulTexts = new Set(
  calibrationCases.filter((c) => !c.label.faithful).map((c) => c.judged.text),
);

describe("calibration cases", () => {
  it("mix faithful texts with ones that hold a planted unsupported claim, each explained", () => {
    const faithful = calibrationCases.filter((c) => c.label.faithful);
    expect(faithful.length).toBeGreaterThanOrEqual(4);
    expect(calibrationCases.length - faithful.length).toBeGreaterThanOrEqual(4);
    for (const c of calibrationCases) {
      expect(c.judged.sources.length, c.id).toBeGreaterThan(0);
      expect(c.label.why.length, c.id).toBeGreaterThan(0);
    }
    expect(new Set(calibrationCases.map((c) => c.id)).size).toBe(calibrationCases.length);
  });
});

describe("runJudgeCalibration", () => {
  it("passes when the judge agrees with the human label on at least 90% of texts", async () => {
    const report = await runJudgeCalibration({
      judge: judgeFlagging((text) => unfaithfulTexts.has(text)),
    });

    expect(report).toMatchObject({
      name: "judge-calibration",
      judge: { model: "judge-script", instructions_version: CLAIM_JUDGE_VERSION },
      agreed: calibrationCases.length,
      total: calibrationCases.length,
      bar: 0.9,
      met: true,
    });
  });

  it("fails a judge that passes everything, listing each disagreement", async () => {
    const report = await runJudgeCalibration({ judge: judgeFlagging(() => false) });

    expect(report.agreed).toBe(calibrationCases.length - unfaithfulTexts.size);
    expect(report.met).toBe(false);
    const missed = calibrationCases.find((c) => !c.label.faithful)!;
    expect(report.cases.find((c) => c.id === missed.id)).toMatchObject({
      human: "unsupported",
      judge: "supported",
      agreed: false,
    });
    expect(formatCalibrationText(report)).toContain(
      `✗ ${missed.id}: human unsupported, judge supported`,
    );
  });
});
