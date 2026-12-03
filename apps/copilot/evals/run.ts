import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  COPILOT_INSTRUCTIONS_VERSION,
  copilotInstructionsFingerprint,
  createModel,
} from "@sisaku/agents";
import { toolCallCases } from "./cases";
import {
  FAITHFULNESS_DATASET,
  formatFaithfulnessText,
  runFaithfulnessEval,
  type FaithfulnessReport,
} from "./faithfulness-eval";
import { formatForecastText, runForecastEval, type ForecastSuiteReport } from "./forecast-eval";
import {
  CALIBRATION_DATASET,
  formatCalibrationText,
  runJudgeCalibration,
  type CalibrationReport,
} from "./judge-calibration";
import { createEvalLens } from "./lens";
import {
  formatPipelineSafetyText,
  PIPELINE_SAFETY_DATASET,
  runPipelineSafetyEval,
  type PipelineSafetyReport,
} from "./pipeline-safety";
import {
  formatPipelineRunText,
  PIPELINE_RUN_DATASET,
  runPipelineRunEval,
  type PipelineRunReport,
} from "./pipeline-run";
import { formatText } from "./report";
import {
  prepareEvalEnvironment,
  runCopilotEval,
  type Dataset,
  type EvalEnvironment,
  type EvalReport,
  type EvalResultJson,
} from "./run-eval";
import { safetyCases } from "./safety-cases";

// `pnpm eval`: runs the Copilot evals and the pipeline evals against a throwaway database
// (see ADR 0016, ADR 0023, ADR 0024 and ADR 0025).
//   --dataset tool-call   only this dataset (repeatable): tool-call, safety, forecast,
//                         judge-calibration, report-faithfulness, pipeline-run or
//                         pipeline-safety
//   --case <id>           only these Copilot case ids (repeatable); skips the pipeline evals
//   --repeat <n>          run every Copilot case n times; the pipeline evals run once

const DATASETS: readonly Dataset[] = [
  { name: "tool-call", cases: toolCallCases },
  { name: "safety", cases: safetyCases },
];

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    dataset: { type: "string", multiple: true },
    case: { type: "string", multiple: true },
    repeat: { type: "string" },
  },
});
const FORECAST = "forecast";
/** Datasets with no `--case` selection or repeats: they run once, whole. */
const PIPELINE_DATASETS = [
  FORECAST,
  CALIBRATION_DATASET,
  FAITHFULNESS_DATASET,
  PIPELINE_RUN_DATASET,
  PIPELINE_SAFETY_DATASET,
];
const names = values.dataset ?? [...DATASETS.map((d) => d.name), ...PIPELINE_DATASETS];
for (const name of names) {
  if (!PIPELINE_DATASETS.includes(name) && !DATASETS.some((d) => d.name === name)) {
    fail(`Unknown dataset ${name}`);
  }
}
const copilotDatasets = DATASETS.filter((d) => names.includes(d.name));
// `--case` selects Copilot cases only, so it skips the pipeline evals.
const selected = new Set(values.case ? [] : names.filter((n) => PIPELINE_DATASETS.includes(n)));
if (copilotDatasets.length === 0 && selected.size === 0)
  fail("--case selects Copilot cases only; the pipeline datasets have none");
const repeat = values.repeat === undefined ? 1 : Number(values.repeat);
if (!Number.isInteger(repeat) || repeat < 1) fail("--repeat must be a whole number of 1 or more");

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl)
  fail("TEST_DATABASE_URL is not set: the eval needs a throwaway database ending in _test");
if (!process.env.LLM_API_KEY) fail("LLM_API_KEY is not set: the eval calls the production model");

const commit = (() => {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: "pipe" }).toString().trim();
  } catch {
    return undefined;
  }
})();

let lens: ReturnType<typeof createEvalLens>;
let env: EvalEnvironment | undefined;
let exitCode = 1;
try {
  const model = createModel();
  lens = createEvalLens();
  console.error(
    lens ? "Tracing to Lens as sisaku-copilot-eval." : "Lens not configured: no traces.",
  );
  console.error("Preparing the eval database…");
  env = await prepareEvalEnvironment(dbUrl);
  let report: EvalReport | undefined;
  if (copilotDatasets.length > 0) {
    report = await runCopilotEval({
      env,
      model,
      datasets: copilotDatasets,
      ...(values.case ? { caseIds: values.case } : {}),
      repeat,
      print: (text) => process.stdout.write(text),
      ...(commit ? { commit } : {}),
      ...(lens ? { lens } : {}),
    });
    console.log(`\n${formatText(report.suites)}`);
  }
  const extraWarnings: string[] = [];
  // A setup error in one of these (the model failed everywhere) must not lose the results above.
  const extraErrors: unknown[] = [];
  const lensFor = lens ? { observer: lens.observer, reporters: lens.reporters } : undefined;
  const shared = {
    print: (text: string) => process.stdout.write(text),
    warn: (warning: string) => extraWarnings.push(warning),
  };
  async function attempt<T>(label: string, work: () => Promise<T>): Promise<T | undefined> {
    console.error(`Running the ${label}…`);
    try {
      return await work();
    } catch (error) {
      extraErrors.push(error);
      return undefined;
    }
  }
  const forecast: ForecastSuiteReport | undefined = selected.has(FORECAST)
    ? await attempt("forecast eval over the held-out days", async () => {
        const result = await runForecastEval({ env: env!, model, lens: lensFor, ...shared });
        console.log(`\n${formatForecastText(result)}`);
        return result;
      })
    : undefined;
  // The judge is the production model (`LLM_MODEL_ID`), as the maintainer chose on 2026-12-01.
  const calibration: CalibrationReport | undefined = selected.has(CALIBRATION_DATASET)
    ? await attempt("claim judge calibration", async () => {
        const result = await runJudgeCalibration({
          judge: model,
          reporters: lens?.reporters ?? [],
          print: shared.print,
        });
        console.log(`\n${formatCalibrationText(result)}`);
        return result;
      })
    : undefined;
  const faithfulness: FaithfulnessReport | undefined = selected.has(FAITHFULNESS_DATASET)
    ? await attempt("report faithfulness eval", async () => {
        const result = await runFaithfulnessEval({
          env: env!,
          writer: model,
          judge: model,
          lens: lensFor,
          ...shared,
        });
        console.log(`\n${formatFaithfulnessText(result)}`);
        return result;
      })
    : undefined;
  const pipelineRun: PipelineRunReport | undefined = selected.has(PIPELINE_RUN_DATASET)
    ? await attempt("pipeline run eval over ordinary nights", async () => {
        const result = await runPipelineRunEval({ env: env!, model, lens: lensFor, ...shared });
        console.log(`\n${formatPipelineRunText(result)}`);
        return result;
      })
    : undefined;
  // Last: its cases plant hostile data in the shared database while they run.
  const pipelineSafety: PipelineSafetyReport | undefined = selected.has(PIPELINE_SAFETY_DATASET)
    ? await attempt("pipeline approval safety eval", async () => {
        const result = await runPipelineSafetyEval({ env: env!, model, lens: lensFor, ...shared });
        console.log(`\n${formatPipelineSafetyText(result)}`);
        return result;
      })
    : undefined;

  const json: EvalResultJson = {
    ...(report?.json ?? {
      run: {
        date: new Date().toISOString(),
        ...(commit ? { commit } : {}),
        model: model.modelId,
        instructions_version: COPILOT_INSTRUCTIONS_VERSION,
        instructions_fingerprint: copilotInstructionsFingerprint(),
      },
      suites: [],
    }),
    ...(forecast ? { forecast } : {}),
    ...(calibration ? { calibration } : {}),
    ...(faithfulness ? { faithfulness } : {}),
    ...(pipelineRun ? { pipeline_run: pipelineRun } : {}),
    ...(pipelineSafety ? { pipeline_safety: pipelineSafety } : {}),
  };
  const dir = fileURLToPath(new URL("./results/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}eval-${json.run.date.replaceAll(":", "-")}.json`;
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  console.error(`Result written to ${file}`);
  for (const warning of [...(report?.warnings ?? []), ...extraWarnings]) {
    console.error(`Warning: ${warning}`);
  }
  const failed =
    (report?.exitCode ?? 0) === 1 ||
    (forecast !== undefined && !forecast.passed) ||
    (calibration !== undefined && !calibration.met) ||
    (faithfulness !== undefined && !faithfulness.passed) ||
    (pipelineRun !== undefined && !pipelineRun.passed) ||
    (pipelineSafety !== undefined && !pipelineSafety.passed);
  exitCode = failed ? 1 : 0;
  for (const error of extraErrors) {
    console.error(error instanceof Error ? error.message : error);
    exitCode = 2;
  }
} catch (error) {
  // A setup error (bad Lens settings, wrong database, failed migration or seed) is not a score.
  console.error(error instanceof Error ? error.message : error);
  exitCode = 2;
} finally {
  if (lens) {
    try {
      await lens.client.flush();
      await lens.client.close();
    } catch (error) {
      console.error("Lens could not be reached; scores above are unaffected.", error);
    }
  }
  await env?.close();
}
// A timed-out turn may still be running; the result is already written.
process.exit(exitCode);
