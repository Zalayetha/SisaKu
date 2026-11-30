import { initOptionalKnowledge, type OptionalKnowledgeHandle } from "@sisaku/rag";

export type KnowledgeHandle = OptionalKnowledgeHandle;

/**
 * Initializes the Qdrant knowledge store and embedding model for Kitchen Copilot.
 * When `QDRANT_URL` is unset or blank, logs one startup warning and returns `undefined`
 * so the Copilot omits `search_knowledge` and degrades gracefully (ADR 0021).
 */
export function initKnowledge(
  env: NodeJS.ProcessEnv = process.env,
  warn?: (message: string, error?: unknown) => void,
): KnowledgeHandle | undefined {
  return initOptionalKnowledge({
    appName: "Kitchen Copilot",
    env,
    ...(warn ? { warn } : {}),
  });
}
