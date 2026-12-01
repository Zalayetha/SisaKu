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
import { formatForecastText, runForecastEval, type ForecastSuiteReport } from "./forecast-eval";
import { createEvalLens } from "./lens";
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

// `pnpm eval`: runs the Copilot evals and the forecast eval against a throwaway database
// (see ADR 0016).
//   --dataset tool-call   only this dataset (repeatable): tool-call, safety or forecast
//   --case <id>           only these Copilot case ids (repeatable); skips the forecast eval
//   --repeat <n>          run every Copilot case n times; the forecast eval runs once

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
const names = values.dataset ?? [...DATASETS.map((d) => d.name), FORECAST];
for (const name of names) {
  if (name !== FORECAST && !DATASETS.some((d) => d.name === name)) fail(`Unknown dataset ${name}`);
}
const copilotDatasets = DATASETS.filter((d) => names.includes(d.name));
// The forecast eval has no cases to pick, so `--case` selects Copilot cases only.
const runForecast = names.includes(FORECAST) && !values.case;
if (copilotDatasets.length === 0 && !runForecast)
  fail("--case selects Copilot cases only; the forecast dataset has none");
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
  let forecast: ForecastSuiteReport | undefined;
  const forecastWarnings: string[] = [];
  // A forecast setup error (the model failed everywhere) must not lose the Copilot results above.
  let forecastError: unknown;
  if (runForecast) {
    console.error("Running the forecast eval over the held-out days…");
    try {
      forecast = await runForecastEval({
        env,
        model,
        ...(lens ? { lens: { observer: lens.observer, reporters: lens.reporters } } : {}),
        print: (text) => process.stdout.write(text),
        warn: (warning) => forecastWarnings.push(warning),
      });
      console.log(`\n${formatForecastText(forecast)}`);
    } catch (error) {
      forecastError = error;
    }
  }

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
  };
  const dir = fileURLToPath(new URL("./results/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}eval-${json.run.date.replaceAll(":", "-")}.json`;
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  console.error(`Result written to ${file}`);
  for (const warning of [...(report?.warnings ?? []), ...forecastWarnings]) {
    console.error(`Warning: ${warning}`);
  }
  exitCode = (report?.exitCode ?? 0) === 1 || (forecast && !forecast.passed) ? 1 : 0;
  if (forecastError !== undefined) {
    console.error(forecastError instanceof Error ? forecastError.message : forecastError);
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
