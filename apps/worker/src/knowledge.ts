import { initOptionalKnowledge, type OptionalKnowledgeHandle } from "@sisaku/rag";

export type WorkerKnowledgeHandle = OptionalKnowledgeHandle;

/**
 * Initializes the Qdrant knowledge store and embedding model for the nightly pipeline worker.
 * When `QDRANT_URL` is unset or blank, logs one startup warning and returns `undefined` so the
 * worker starts cleanly and runs Analyze without `search_knowledge` (ADR 0018, ADR 0021).
 */
export function initWorkerKnowledge(
  env: NodeJS.ProcessEnv = process.env,
  warn?: (message: string, error?: unknown) => void,
): WorkerKnowledgeHandle | undefined {
  return initOptionalKnowledge({
    appName: "nightly pipeline worker",
    env,
    ...(warn ? { warn } : {}),
  });
}
