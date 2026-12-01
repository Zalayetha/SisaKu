import { randomBytes } from "node:crypto";
import type { McpServer } from "@anvia/core/mcp";
import type { AgentObservabilityOptions } from "@anvia/core/observability";
import {
  agentRuns,
  NIGHTLY_PIPELINE_AGENT,
  PIPELINE_STEPS,
  pipelineJobs,
  type PipelineStep,
} from "@sisaku/db";
import { STEP_ATTEMPTS } from "../queue";
import { recordAttemptError, recordFailure, saveStep, startStep, type Attempt } from "../records";
import type { Db, Tx } from "../runs";
import {
  DEFAULT_TIME_LIMIT_MS,
  PermanentError,
  type PipelineRun,
  type PipelineSteps,
  type StepContext,
} from "../steps";
import { withinTimeLimit } from "../worker";

// Eval-only: one whole pipeline run in this process, without BullMQ or Redis (#65).

export type InProcessStepStatus = {
  step: PipelineStep;
  status: "succeeded" | "degraded" | "failed";
  error?: string;
};

export type RunInProcessOptions = {
  db: Db;
  steps: PipelineSteps;
  servers: readonly McpServer[];
  /** The outlet and business date; the run's id is created here. */
  run: Omit<PipelineRun, "id">;
  trace: StepContext["trace"];
  observability: AgentObservabilityOptions;
  /** Stops the run before its next step or attempt once aborted (the eval's case timeout). */
  signal?: AbortSignal | undefined;
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs every step of a new manual pipeline run in order, the way the worker does (ADR 0017): the
 * same step records, a new attempt per try up to `STEP_ATTEMPTS` (none after a `PermanentError`),
 * each within the step's time limit, then the fallback. A step that still fails is recorded as
 * failed and stops the run. No delivery job is queued and no post-save hook runs.
 */
export async function runPipelineInProcess(
  options: RunInProcessOptions,
): Promise<{ runId: string; steps: InProcessStepStatus[] }> {
  const { db } = options;
  const runId = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(agentRuns)
      .values({
        agent: NIGHTLY_PIPELINE_AGENT,
        trigger: "manual",
        outletId: options.run.outletId,
        businessDate: options.run.businessDate,
        traceId: randomBytes(16).toString("hex"),
      })
      .returning({ id: agentRuns.id });
    await tx
      .insert(pipelineJobs)
      .values(PIPELINE_STEPS.map((step) => ({ runId: created!.id, step })));
    return created!.id;
  });
  const run: PipelineRun = { id: runId, ...options.run };
  const outputs: Partial<Record<PipelineStep, unknown>> = {};
  const statuses: InProcessStepStatus[] = [];

  for (const step of PIPELINE_STEPS) {
    const definition = options.steps[step];
    const produce = async (work: (context: StepContext) => Promise<unknown>) => {
      const writes: ((tx: Tx) => Promise<void>)[] = [];
      const raw = await withinTimeLimit(
        step,
        definition.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS,
        (signal) =>
          work({
            run,
            db,
            outputs,
            servers: options.servers,
            trace: options.trace,
            observability: options.observability,
            signal,
            onSave: (write) => void writes.push(write),
            afterSave: () => undefined,
          }),
      );
      // Stored as the worker stores it: valid after a round trip through JSON.
      const output: unknown = JSON.parse(JSON.stringify(definition.output.parse(raw)));
      definition.output.parse(output);
      return { output, writes };
    };

    let attempt: Attempt | undefined;
    let lastError: unknown;
    let done = false;
    for (let number = 1; number <= STEP_ATTEMPTS && !done; number++) {
      options.signal?.throwIfAborted();
      const started = await startStep(db, { runId, step });
      if (!started) throw new Error(`${step} of run ${runId} did not start`);
      attempt = started.attempt;
      try {
        const produced = await produce((context) => definition.run(context));
        await saveStep(db, attempt, produced, { status: "succeeded" });
        outputs[step] = produced.output;
        statuses.push({ step, status: "succeeded" });
        done = true;
      } catch (error) {
        lastError = error;
        const last = error instanceof PermanentError || number >= STEP_ATTEMPTS;
        await recordAttemptError(db, attempt, { message: messageOf(error), last });
        if (last) break;
      }
    }
    if (done) continue;
    if (definition.fallback && attempt) {
      options.signal?.throwIfAborted();
      try {
        const produced = await produce((context) => definition.fallback!(context, lastError));
        await saveStep(db, attempt, produced, { status: "degraded", error: messageOf(lastError) });
        outputs[step] = produced.output;
        statuses.push({ step, status: "degraded", error: messageOf(lastError) });
        continue;
      } catch (error) {
        lastError = error;
      }
    }
    await recordFailure(db, { runId, step }, messageOf(lastError));
    statuses.push({ step, status: "failed", error: messageOf(lastError) });
    break;
  }
  return { runId, steps: statuses };
}
