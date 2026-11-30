import type { EmbeddingModel } from "@anvia/core/embeddings";
import { createEmbeddingModel, createQdrantKnowledgeStore, type KnowledgeStore } from "@sisaku/rag";

export type KnowledgeHandle = {
  readonly store: Pick<KnowledgeStore, "search">;
  readonly embeddingModel: EmbeddingModel;
  close(): Promise<void>;
};

/**
 * Initializes the Qdrant knowledge store and embedding model for Kitchen Copilot.
 * When `QDRANT_URL` is unset or blank, logs one startup warning and returns `undefined`
 * so the Copilot omits `search_knowledge` and degrades gracefully (ADR 0021).
 */
export function initKnowledge(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): KnowledgeHandle | undefined {
  const qdrantUrl = env.QDRANT_URL?.trim();
  if (!qdrantUrl) {
    warn("QDRANT_URL is not set; starting Kitchen Copilot without search_knowledge.");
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
