import {
  Usage,
  type CompletionModel,
  type CompletionRequest,
  type CompletionResponse,
} from "@anvia/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDbUrl } from "../../../packages/kitchen-mcp/src/test-fixture";
import { pipelineRunCases } from "./pipeline-run-cases";
import { formatPipelineRunText, runPipelineRunEval } from "./pipeline-run";
import { prepareEvalEnvironment, type EvalEnvironment } from "./run-eval";

/**
 * Both pipeline agents from a script, every answer costing 1,000 input tokens (200 cached) and 50
 * output: the investigator answers unexplained, the adjustor never adjusts.
 */
class CountingModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "pipeline-script";
  readonly capabilities = {
    streaming: false,
    tools: true,
    toolChoice: true,
    imageInput: false,
    documentInput: false,
    outputSchema: false,
    reasoning: false,
  };

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    const prompt = String(request.chatHistory[0]?.content ?? "");
    const text = prompt.startsWith("Waste spike to explain")
      ? '{"kind":"unexplained"}'
      : '{"adjustments":[]}';
    return {
      usage: {
        ...Usage.empty(),
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 50,
        totalTokens: 1050,
      },
      rawResponse: {},
      choice: [{ type: "text", text }],
      finishReason: "stop",
    };
  }
}

describe.skipIf(!testDbUrl)("pipeline run eval", () => {
  let env: EvalEnvironment;
  beforeAll(async () => {
    env = await prepareEvalEnvironment(testDbUrl!);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("finishes every night, and calls the model only on the nights of its kind", async () => {
    const report = await runPipelineRunEval({ env, model: new CountingModel() });
    expect(report.cases.filter((c) => c.outcome !== "pass")).toEqual([]);
    expect(report).toMatchObject({
      name: "pipeline-run",
      passed: true,
      score: { passed: 6, total: 6, bar: 1 },
    });

    const callsIn = (id: string, step: string) =>
      report.cases.find((c) => c.id === id)!.steps.find((s) => s.step === step)!.usage.calls;
    for (const c of pipelineRunCases) {
      const analyze = callsIn(c.id, "analyze");
      const forecast = callsIn(c.id, "forecast");
      // Fixed-code steps never call a model.
      for (const step of ["ingest", "recommend", "report"]) expect(callsIn(c.id, step)).toBe(0);
      if (c.metadata.kind === "quiet") expect([c.id, analyze, forecast]).toEqual([c.id, 0, 0]);
      if (c.metadata.kind === "spike") {
        expect([c.id, analyze > 0, forecast]).toEqual([c.id, true, 0]);
      }
      if (c.metadata.kind === "lebaran") {
        expect([c.id, analyze > 0, forecast > 0]).toEqual([c.id, true, true]);
      }
    }

    const lebaran = report.cases.find((c) => c.id === "lebaran-warung-rina-2026-03-19")!;
    expect(lebaran.forecast_date).toBe("2026-03-20");
    expect(lebaran.usage.input).toBe(1000 * lebaran.usage.calls);
    expect(lebaran.usage.cached_input).toBe(200 * lebaran.usage.calls);
    expect(lebaran.cost_usd).toBeCloseTo(
      (lebaran.usage.calls * (1000 * 0.11 + 50 * 0.55)) / 1e6,
      10,
    );
    expect(report.per_night.quiet).toMatchObject({ nights: 2, cost_usd: 0 });

    for (const c of report.cases) {
      expect(c.prep.lines.length).toBeGreaterThan(0);
      expect(c.prep.items_compared).toBeGreaterThan(0);
    }
    expect(formatPipelineRunText(report)).toContain("pipeline-run: 6/6 nights finished");
  }, 600_000);
});
