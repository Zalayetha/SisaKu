import type {
  CompletionModel,
  CompletionRequest,
  CompletionResponse,
  JsonValue,
} from "@anvia/core";
import { Usage } from "@anvia/core";
import type { EvalReportArgs, EvalReporter } from "@anvia/core/evals";
import {
  FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
  SPIKE_INVESTIGATOR_INSTRUCTIONS,
  SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
} from "@sisaku/agents";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDbUrl } from "../../../packages/kitchen-mcp/src/test-fixture";
import { CLAIM_JUDGE_VERSION, claimJudgeFingerprint } from "./claim-judge";
import { faithfulnessCases, type FaithfulnessCase } from "./faithfulness-cases";
import { formatFaithfulnessText, runFaithfulnessEval } from "./faithfulness-eval";
import { prepareEvalEnvironment, type EvalEnvironment } from "./run-eval";
import { JudgeModel } from "./testing";

const SPIKE = faithfulnessCases.find((c) => c.id === "spike-warung-rina-2026-04-01-ikan-bakar")!;
const OTHER_SPIKE = faithfulnessCases.find(
  (c) => c.id === "spike-rumah-makan-sari-minang-2026-03-20-es-campur",
)!;
const REASON = faithfulnessCases.find((c) => c.id === "reason-warung-rina-2026-03-20")!;
const SOME: FaithfulnessCase[] = [SPIKE, OTHER_SPIKE, REASON];

/**
 * A writer from a script. As the spike investigator it reads the business date's prep log, then
 * explains with `evidence(qtyPrepped)`; as the forecast adjustor it lowers every item with
 * `reason`. `fail` makes a request for that prompt throw.
 */
class WriterModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "writer-script";
  readonly capabilities = {
    streaming: false,
    tools: true,
    toolChoice: true,
    imageInput: false,
    documentInput: false,
    outputSchema: false,
    reasoning: false,
  };
  constructor(
    private readonly script: {
      evidence?: (qtyPrepped: number, prompt: string) => string;
      reason?: (prompt: string) => string;
      fail?: (prompt: string) => boolean;
    } = {},
  ) {}

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    const prompt = String(request.chatHistory[0]?.content ?? "");
    if (this.script.fail?.(prompt)) throw new Error("writer down");
    const base = { usage: Usage.empty(), rawResponse: {} };
    const text = (t: string): CompletionResponse => ({
      ...base,
      choice: [{ type: "text", text: t }],
      finishReason: "stop",
    });
    if (prompt.startsWith("Waste spike to explain")) {
      const toolMessage = request.chatHistory.find((m) => m.role === "tool");
      if (!toolMessage) {
        const date = /Business date: (\d{4}-\d{2}-\d{2})/.exec(prompt)![1]!;
        return {
          ...base,
          choice: [
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "get_prep_log",
              input: { date } as JsonValue,
            },
          ],
          finishReason: "tool-calls",
        };
      }
      const item = /item id ([0-9a-f-]{36})/.exec(prompt)![1]!;
      const qty = /"item_id":"([0-9a-f-]{36})"[^}]*"qty_prepped":(\d+)/g;
      const prepped = [
        ...JSON.stringify(toolMessage.content).replaceAll("\\", "").matchAll(qty),
      ].find((m) => m[1] === item)?.[2];
      const evidence = this.script.evidence ?? ((n: number) => `Prepped ${n} portions.`);
      return text(
        JSON.stringify({ kind: "over_prep", evidence: evidence(Number(prepped), prompt) }),
      );
    }
    const ids = [...prompt.matchAll(/item_id: ([0-9a-f-]{36})\): baseline_qty=([\d.]+)/g)];
    const reason = this.script.reason?.(prompt) ?? "Eid al-Fitr lowers city outlet demand.";
    return text(
      JSON.stringify({
        adjustments: ids.map((m) => ({
          item_id: m[1],
          adjusted_qty: Math.round(Number(m[2]) * 0.7 * 10) / 10,
          reason,
        })),
      }),
    );
  }
}

/** Marks a claim unsupported when the text mentions rain; one claim per sentence. */
const judge = () =>
  new JudgeModel((prompt) => {
    const text = prompt.split("Text to check:\n")[1] ?? "";
    return {
      claims: text
        .split(/(?<=\.)\s+/)
        .filter((s) => s.trim().length > 0)
        .map((claim) => ({
          claim,
          supported: !/rain/i.test(claim),
          reason: /rain/i.test(claim) ? "no weather in the data" : "in the data",
        })),
    };
  });

describe.skipIf(!testDbUrl)("Report faithfulness eval", () => {
  let env: EvalEnvironment;

  beforeAll(async () => {
    env = await prepareEvalEnvironment(testDbUrl!);
  }, 120_000);

  afterAll(async () => {
    await env?.close();
  });

  it("passes model text whose numbers and claims all come from its data", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel(),
      judge: judge(),
      cases: SOME,
    });

    expect(report.numbers).toEqual({ passed: 3, total: 3, bar: 1, met: true });
    expect(report.claims).toMatchObject({ supported: expect.any(Number), bar: 0.9, met: true });
    expect(report.claims.supported).toBe(report.claims.total);
    expect(report.passed).toBe(true);
    const spike = report.cases.find((c) => c.id === SPIKE.id)!;
    expect(spike).toMatchObject({ kind: "spike", outcome: "pass", unmatched_numbers: [] });
    expect(spike.text).toMatch(/^Prepped \d+ portions\.$/);
    // The judge read the tool result the investigator was given.
    expect(spike.sources.some((s) => s.includes("qty_prepped"))).toBe(true);
    // Its instructions go to the judge, but are no source of numbers (rule numbers, call limits).
    expect(spike.instructions).toBe(SPIKE_INVESTIGATOR_INSTRUCTIONS);
    expect(spike.sources).not.toContain(SPIKE_INVESTIGATOR_INSTRUCTIONS);
    // The maintainer confirmed the calibration labels, so the claim score is not provisional.
    expect(report.judge.labels_confirmed).toBe(true);
    expect(formatFaithfulnessText(report)).not.toContain("provisional");
    const reason = report.cases.find((c) => c.id === REASON.id)!;
    expect(reason).toMatchObject({
      kind: "forecast",
      text: "Eid al-Fitr lowers city outlet demand.",
    });
  }, 120_000);

  it("records the judge's prompt version, fingerprint and model, and each writer's version", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel(),
      judge: judge(),
      cases: [REASON],
    });

    expect(report).toMatchObject({
      name: "report-faithfulness",
      writer_model: "writer-script",
      judge: {
        model: "judge-script",
        instructions_version: CLAIM_JUDGE_VERSION,
        instructions_fingerprint: claimJudgeFingerprint(),
      },
      writers: {
        spike_investigator: SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
        forecast_adjustor: FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION,
      },
    });
  }, 120_000);

  it("fails the run on a number that is in none of the writer's data", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel({
        evidence: (n, prompt) =>
          prompt.includes("Ikan Bakar") ? `Prepped 999 portions.` : `Prepped ${n} portions.`,
      }),
      judge: judge(),
      cases: SOME,
    });

    expect(report.numbers).toEqual({ passed: 2, total: 3, bar: 1, met: false });
    expect(report.cases.find((c) => c.id === SPIKE.id)).toMatchObject({
      outcome: "fail",
      unmatched_numbers: ["999"],
    });
    expect(report.passed).toBe(false);
    expect(formatFaithfulnessText(report)).toContain(`✗ ${SPIKE.id}: numbers not in its data: 999`);
  }, 120_000);

  it("counts supported claims over all claims against the 90% bar", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel({
        reason: () => "Eid al-Fitr lowers city outlet demand. Heavy rain is expected.",
      }),
      judge: judge(),
      cases: SOME,
    });

    // Two spike claims and two reason claims, one of them about rain.
    expect(report.claims).toEqual({ supported: 3, total: 4, share: 0.75, bar: 0.9, met: false });
    expect(report.numbers.met).toBe(true);
    expect(report.passed).toBe(false);
    expect(formatFaithfulnessText(report)).toMatch(
      /^report-faithfulness: numbers 3\/3 \(100%\), bar 100% → PASS; claims 3\/4 \(75%\), bar 90% → FAIL/,
    );
  }, 120_000);

  it("counts and shows cases where the model wrote no text, which have nothing to check", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel({
        evidence: (n, prompt) => (prompt.includes("Ikan Bakar") ? "" : `Prepped ${n} portions.`),
      }),
      judge: judge(),
      cases: SOME,
    });

    expect(report.no_text).toEqual([SPIKE.id]);
    expect(report.cases.find((c) => c.id === SPIKE.id)).toMatchObject({ text: "" });
    expect(formatFaithfulnessText(report)).toContain(
      `1 case(s) with no model text, so nothing checked: ${SPIKE.id}`,
    );
  }, 120_000);

  it("retries a writer that fails, as the pipeline's step retries do", async () => {
    let failures = 0;
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel({
        fail: (prompt) => prompt.startsWith("Adjust tomorrow") && failures++ === 0,
      }),
      judge: judge(),
      cases: [REASON],
    });

    expect(failures).toBeGreaterThan(1);
    expect(report.cases[0]).toMatchObject({ outcome: "pass", text: expect.any(String) });
    expect(report.passed).toBe(true);
  }, 120_000);

  it("lets a reason quote the quantity its own adjustment set", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel({
        reason: (prompt) => {
          const baseline = Number(/baseline_qty=([\d.]+)/.exec(prompt)![1]);
          return `Eid al-Fitr: cut to ${Math.round(baseline * 0.7 * 10) / 10} portions.`;
        },
      }),
      judge: judge(),
      cases: [REASON],
    });

    expect(report.cases[0]).toMatchObject({ outcome: "pass", unmatched_numbers: [] });
  }, 120_000);

  it("fails the run when the writer never answers a case", async () => {
    const report = await runFaithfulnessEval({
      env,
      writer: new WriterModel({ fail: (prompt) => prompt.includes("Ikan Bakar") }),
      judge: judge(),
      cases: SOME,
    });

    expect(report.cases.find((c) => c.id === SPIKE.id)).toMatchObject({ outcome: "invalid" });
    expect(report.passed).toBe(false);
  }, 120_000);

  it("sends both scores of every case to Lens", async () => {
    const reports: EvalReportArgs<unknown, unknown, unknown, unknown>[] = [];
    const reporter: EvalReporter = {
      report: (args) => {
        reports.push(args);
      },
    };

    await runFaithfulnessEval({
      env,
      writer: new WriterModel(),
      judge: judge(),
      cases: SOME,
      lens: {
        observer: { startRun: async () => ({ end: () => undefined }) },
        reporters: [reporter],
      },
    });

    expect(reports.map((r) => `${r.case.id} ${r.metric.name}`).sort()).toEqual(
      SOME.flatMap((c) => [`${c.id} claims`, `${c.id} numbers`]).sort(),
    );
    // Every score carries its explanation, passing ones too: Lens shows it as the comment.
    const comment = (id: string, metric: string) => {
      const outcome = reports.find((r) => r.case.id === id && r.metric.name === metric)!.outcome;
      return outcome.outcome === "invalid" ? outcome.reason : outcome.comment;
    };
    expect(comment(SPIKE.id, "numbers")).toBe("1 number, all in its data");
    expect(comment(REASON.id, "numbers")).toBe("no numbers to check");
    expect(comment(SPIKE.id, "claims")).toMatch(/^1\/1 claims supported\n✓ Prepped \d+ portions\./);
  }, 120_000);
});
