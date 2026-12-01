import {
  FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
  forecastAdjustorInstructionsFingerprint,
} from "@sisaku/agents";
import { STEP_ATTEMPTS } from "@sisaku/worker/queue";
import type { EvalReportArgs, EvalReporter } from "@anvia/core/evals";
import type { AgentObserver, AgentRunStartArgs } from "@anvia/core/observability";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDbUrl } from "../../../packages/kitchen-mcp/src/test-fixture";
import { formatForecastText, runForecastEval } from "./forecast-eval";
import { prepareEvalEnvironment, type EvalEnvironment } from "./run-eval";
import { ForecastModel } from "./testing";

const EID = ["2026-03-20", "2026-03-21", "2026-03-22", "2026-03-23"];
/** Nyepi and the last day of Ramadan, then Eid: the held-out days with calendar events. */
const CALENDAR_DAYS = ["2026-03-19", ...EID];

describe.skipIf(!testDbUrl)("Forecast eval", () => {
  let env: EvalEnvironment;

  beforeAll(async () => {
    env = await prepareEvalEnvironment(testDbUrl!);
  }, 120_000);

  afterAll(async () => {
    await env?.close();
  });

  it("scores the last 14 mock days at both outlets against same weekday last week", async () => {
    const model = new ForecastModel(() => []);

    const report = await runForecastEval({ env, model });

    expect(report.held_out).toEqual({ from: "2026-03-19", to: "2026-04-01", days: 14 });
    expect(report.days).toHaveLength(28);
    // Warung Rina has 9 items and Sari Minang 9: 18 items, 14 days each.
    expect(report.items).toHaveLength(18);
    expect(report.overall.scored + report.overall.skipped).toBe(18 * 14);
    // The plain 4-week mean against last week, computed apart from the eval on 2026-12-01.
    expect(report.overall.statistical_mape).toBeCloseTo(0.334, 3);
    expect(report.overall.last_week_mape).toBeCloseTo(0.377, 3);
    // No adjustment: the forecast is the statistical baseline, 11% better, under the bar.
    expect(report.overall.forecast_mape).toBe(report.overall.statistical_mape);
    expect(report.overall.passed).toBe(false);
    // The model is asked only on calendar days (the eval has no weather), once per outlet.
    expect(new Set(model.prompts.map((p) => p.targetDate))).toEqual(new Set(CALENDAR_DAYS));
    expect(model.prompts).toHaveLength(10);
  }, 120_000);

  it("carries the forecast adjustor's version, fingerprint and model id", async () => {
    const report = await runForecastEval({ env, model: new ForecastModel(() => []) });

    expect(report).toMatchObject({
      name: "forecast",
      bar: 0.15,
      model: "forecast-script",
      instructions_version: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
      instructions_fingerprint: forecastAdjustorInstructionsFingerprint(),
    });
  }, 120_000);

  it("scores the adjusted forecast, and the adjustment on the days it ran", async () => {
    // Eid demand is 0.6 of normal in the mock data, against 0.8 during Ramadan.
    const model = new ForecastModel(({ targetDate, items }) =>
      EID.includes(targetDate)
        ? items.map((i) => ({
            item_id: i.item_id,
            adjusted_qty: Math.round(i.baseline_qty * 0.75 * 10) / 10,
            reason: "Eid al-Fitr",
          }))
        : [],
    );

    const report = await runForecastEval({ env, model });

    expect(report.overall.forecast_mape).toBeLessThan(report.overall.statistical_mape);
    expect(report.llm_days!.scored).toBe(18 * 5);
    expect(report.llm_days!.forecast_mape!).toBeLessThan(report.llm_days!.statistical_mape!);
    const eid = report.days.find((d) => d.date === "2026-03-20" && d.outlet === "Warung Rina")!;
    expect(eid).toMatchObject({ llm_called: true, adjusted_count: 9, degraded: false });
    expect(eid.adjustments[0]).toMatchObject({ reason: "Eid al-Fitr", actual: expect.any(Number) });
  }, 120_000);

  it("scores the step's fallback for a day whose adjustment failed, as an invalid case", async () => {
    // Every attempt fails on Eid at Warung Rina only.
    const model = new ForecastModel(({ targetDate, items }) =>
      targetDate === "2026-03-20" && items.some((i) => i.item_name === "Gado-gado")
        ? new Error("model down")
        : [],
    );

    const report = await runForecastEval({ env, model });

    const failed = report.days.filter((d) => d.degraded);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      id: "warung-rina-2026-03-20",
      outcome: "invalid",
      reason: "the adjustment failed on every attempt: model down",
      llm_called: false,
      attempts: STEP_ATTEMPTS,
    });
    expect(failed[0]!.errors).toHaveLength(STEP_ATTEMPTS);
    expect(report.cases).toEqual({ passed: 27, total: 28 });
    expect(report.overall.forecast_mape).toBe(report.overall.statistical_mape);
    expect(formatForecastText(report)).toContain(
      "LLM adjustment failed on 1 outlet-day(s); plain baselines were scored",
    );
  }, 120_000);

  it("fails the run when a case is invalid, even above the bar", async () => {
    // Halves every item over Eid, as gpt-6-luna did, but fails every attempt on one Eid day.
    const model = new ForecastModel(({ targetDate, items }) => {
      if (targetDate === "2026-03-21" && items.some((i) => i.item_name === "Gado-gado")) {
        return new Error("timeout");
      }
      return EID.includes(targetDate)
        ? items.map((i) => ({
            item_id: i.item_id,
            adjusted_qty: Math.round(i.baseline_qty * 0.5 * 10) / 10,
            reason: "Eid al-Fitr",
          }))
        : [];
    });

    const report = await runForecastEval({ env, model });

    expect(report.overall.passed).toBe(true);
    expect(report.passed).toBe(false);
    expect(formatForecastText(report)).toMatch(/→ FAIL: 1 invalid case\(s\)/);
  }, 120_000);

  it("refuses to score a run where the model failed on every day it was asked about", async () => {
    const model = new ForecastModel(() => new Error("400 Unknown model"));

    await expect(runForecastEval({ env, model })).rejects.toThrow(
      "The forecast adjustor failed on all 10 outlet-days it was asked about: 400 Unknown model",
    );
    expect(model.prompts).toHaveLength(10 * STEP_ATTEMPTS);
  }, 120_000);

  it("prints MAPE against the bar, the adjustment's effect and each item", async () => {
    const report = await runForecastEval({ env, model: new ForecastModel(() => []) });

    const text = formatForecastText(report);

    expect(text).toMatch(
      /^forecast: MAPE 33\.4% vs same weekday last week 37\.7% → 11% better, bar 15% → FAIL/,
    );
    expect(text).toContain("statistical baseline 33.4%");
    expect(text).toMatch(/Warung Rina \/ Nasi Putih +forecast +\d+\.\d% +last week +\d+\.\d%/);
  }, 120_000);

  it("scores each outlet-day as a case that passes when the adjustment did no harm", async () => {
    // On Nyepi, Warung Rina sells about its baseline; a cut to 40% (above the floor) hurts.
    const model = new ForecastModel(({ targetDate, items }) =>
      targetDate === "2026-03-19" && items.some((i) => i.item_name === "Gado-gado")
        ? items.map((i) => ({
            item_id: i.item_id,
            adjusted_qty: Math.round(i.baseline_qty * 0.4 * 10) / 10,
            reason: "Nyepi",
          }))
        : [],
    );

    const report = await runForecastEval({ env, model });

    expect(report.cases).toEqual({ passed: 27, total: 28 });
    const nyepi = report.days.find((d) => d.id === "warung-rina-2026-03-19")!;
    expect(nyepi).toMatchObject({ outcome: "fail", llm_called: true, adjusted_count: 9 });
    expect(nyepi.reason).toMatch(/^forecast \d+\.\d% vs statistical \d+\.\d%, last week \d+\.\d%$/);
    expect(report.days.find((d) => d.id === "rumah-makan-sari-minang-2026-04-01")).toMatchObject({
      outcome: "pass",
      llm_called: false,
    });
    expect(formatForecastText(report)).toContain("✗ warung-rina-2026-03-19: forecast");
  }, 120_000);

  it("traces each adjustor call to Lens and sends every case's score with its trace", async () => {
    const started: AgentRunStartArgs[] = [];
    const observer: AgentObserver = {
      async startRun(args) {
        started.push(args);
        return { trace: { traceId: `trace-${started.length}` }, end: () => undefined };
      },
    };
    const reports: EvalReportArgs<unknown, unknown, unknown, unknown>[] = [];
    const reporter: EvalReporter = {
      report: (args) => {
        reports.push(args);
      },
    };

    await runForecastEval({
      env,
      model: new ForecastModel(() => []),
      lens: { observer, reporters: [reporter] },
    });

    expect(started).toHaveLength(10);
    expect(started[0]!.trace).toMatchObject({
      name: "forecast-adjustment",
      tags: ["eval", "forecast"],
      metadata: {
        eval_dataset: "forecast",
        eval_case: expect.stringMatching(/^(warung-rina|rumah-makan-sari-minang)-2026-03-\d\d$/),
        instructions_version: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
        model: "forecast-script",
      },
    });
    expect(reports).toHaveLength(28);
    expect(reports.every((r) => r.metric.name === "mape")).toBe(true);
    const nyepi = reports.find((r) => r.case.id === "warung-rina-2026-03-19")!;
    expect(nyepi.trace?.traceId).toMatch(/^trace-\d+$/);
    expect(reports.find((r) => r.case.id === "warung-rina-2026-04-01")!.trace).toBeUndefined();
  }, 120_000);

  it("scores the same when Lens fails, and warns", async () => {
    const observer: AgentObserver = {
      async startRun() {
        throw new Error("Lens is down");
      },
    };
    const reporter: EvalReporter = {
      report: () => {
        throw new Error("Lens is down");
      },
    };
    const warnings: string[] = [];

    const report = await runForecastEval({
      env,
      model: new ForecastModel(() => []),
      lens: { observer, reporters: [reporter] },
      warn: (w) => warnings.push(w),
    });

    expect(report.days.filter((d) => d.degraded)).toHaveLength(0);
    expect(report.overall.statistical_mape).toBeCloseTo(0.334, 3);
    expect(warnings).toEqual([
      expect.stringContaining("forecast: Lens failed 10 time(s)"),
      expect.stringContaining("forecast: Lens did not receive 28 score(s)"),
    ]);
  }, 120_000);
});
