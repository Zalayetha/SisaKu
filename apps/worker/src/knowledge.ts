import type { SpikeKnowledge } from "@sisaku/agents";
import { createEmbeddingModel, createQdrantKnowledgeStore } from "@sisaku/rag";

export type WorkerKnowledgeHandle = SpikeKnowledge & {
  close(): Promise<void>;
};

/**
 * Initializes the Qdrant knowledge store and embedding model for the nightly pipeline worker.
 * When `QDRANT_URL` is unset or blank, logs one startup warning and returns `undefined` so the
 * worker starts cleanly and runs Analyze without `search_knowledge` (ADR 0018, ADR 0021).
 */
export function initWorkerKnowledge(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): WorkerKnowledgeHandle | undefined {
  const qdrantUrl = env.QDRANT_URL?.trim();
  if (!qdrantUrl) {
    warn("QDRANT_URL is not set; starting nightly pipeline worker without search_knowledge.");
    return undefined;
  }
  const qdrant = createQdrantKnowledgeStore({ qdrantUrl });
  const embeddingModel = createEmbeddingModel(env);
  return {
    store: qdrant.store,
    embeddingModel,
    close: () => qdrant.close(),
  };
}
