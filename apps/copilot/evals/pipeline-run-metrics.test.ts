import { Usage } from "@anvia/core";
import { describe, expect, it } from "vitest";
import { pipelineRunCases } from "./pipeline-run-cases";
import {
  addUsage,
  comparePrep,
  costUsd,
  NO_USAGE,
  runCompleteMetric,
  sumUsage,
  unfinishedSteps,
  type StepRecord,
} from "./pipeline-run-metrics";

const usage = (input: number, cached: number, output: number): Usage => ({
  ...Usage.empty(),
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  totalTokens: input + output,
});

describe("pipeline run cases", () => {
  it("are distinct, two nights of each kind, one per outlet, none on a Sunday", () => {
    expect(new Set(pipelineRunCases.map((c) => c.id)).size).toBe(6);
    for (const kind of ["quiet", "spike", "lebaran"]) {
      const of = pipelineRunCases.filter((c) => c.metadata.kind === kind);
      expect(new Set(of.map((c) => c.outlet)).size).toBe(2);
    }
    for (const c of pipelineRunCases) {
      expect(new Date(`${c.date}T00:00:00Z`).getUTCDay()).not.toBe(0);
    }
  });
});

describe("token usage and cost", () => {
  it("counts calls and tokens, input including cached", () => {
    const total = addUsage(addUsage(NO_USAGE, usage(1000, 200, 50)), usage(500, 0, 10));
    expect(total).toEqual({ calls: 2, input: 1500, cached_input: 200, output: 60 });
    expect(sumUsage([total, total])).toEqual({
      calls: 4,
      input: 3000,
      cached_input: 400,
      output: 120,
    });
  });

  it("prices input at $0.11 and output at $0.55 per million, cached input at the input rate", () => {
    expect(costUsd({ calls: 1, input: 1_000_000, cached_input: 0, output: 0 })).toBeCloseTo(0.11);
    expect(costUsd({ calls: 1, input: 1_000_000, cached_input: 400_000, output: 0 })).toBeCloseTo(
      0.11,
    );
    expect(costUsd({ calls: 1, input: 0, cached_input: 0, output: 1_000_000 })).toBeCloseTo(0.55);
    expect(costUsd(NO_USAGE)).toBe(0);
  });
});

describe("comparePrep", () => {
  it("tallies portions over and under what sold, and the Rupiah over, on the same items", () => {
    const result = comparePrep([
      { item: "Nasi", cost_per_portion: 3000, sisaku_prep: 12, kitchen_prep: 15, sold: 10 },
      { item: "Ayam", cost_per_portion: 10000, sisaku_prep: 8, kitchen_prep: 9, sold: 9 },
      // No kitchen prep log: left out of both tallies.
      { item: "Teh", cost_per_portion: 2000, sisaku_prep: 20, kitchen_prep: null, sold: 5 },
    ]);
    expect(result.items_compared).toBe(2);
    expect(result.sisaku).toEqual({ over_portions: 2, under_portions: 1, over_idr: 6000 });
    expect(result.kitchen).toEqual({ over_portions: 5, under_portions: 0, over_idr: 15000 });
    expect(result.lines).toHaveLength(3);
  });
});

const step = (s: Partial<StepRecord> & Pick<StepRecord, "step">): StepRecord => ({
  status: "succeeded",
  duration_ms: 10,
  usage: NO_USAGE,
  ...s,
});
const allSteps = (["ingest", "analyze", "forecast", "recommend", "report"] as const).map((s) =>
  step({ step: s }),
);
const evaluate = (steps: StepRecord[]) =>
  runCompleteMetric.evaluate({
    output: { steps, prep: comparePrep([]) },
  } as Parameters<typeof runCompleteMetric.evaluate>[0]);

describe("runCompleteMetric", () => {
  it("passes when all five steps succeeded", async () => {
    expect(await evaluate(allSteps)).toMatchObject({ outcome: "pass" });
  });

  it("fails a degraded step, and a step left unrun", async () => {
    const degraded = allSteps.map((s) =>
      s.step === "analyze" ? { ...s, status: "degraded" as const, error: "timeout" } : s,
    );
    expect(unfinishedSteps(degraded)).toEqual(["analyze degraded: timeout"]);
    expect(await evaluate(degraded)).toMatchObject({ outcome: "fail" });
    expect(unfinishedSteps(allSteps.slice(0, 3))).toEqual(["recommend not-run", "report not-run"]);
  });
});
