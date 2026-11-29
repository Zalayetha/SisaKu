import { embedTexts, type EmbeddingModel } from "@anvia/core/embeddings";
import type { KnowledgeChunk, KnowledgeMetadata, KnowledgeStore } from "./types";

const DEFAULT_BATCH_SIZE = 64;

export type IngestChunksOptions = {
  readonly store: KnowledgeStore;
  readonly embeddingModel: EmbeddingModel;
  readonly chunks: readonly KnowledgeChunk[];
  readonly batchSize?: number;
};

export type IngestChunksResult = {
  readonly upsertedCount: number;
};

function chunkMetadata(chunk: KnowledgeChunk): KnowledgeMetadata {
  const base = {
    corpus: chunk.corpus,
    content: chunk.content,
    source_ref: chunk.source_ref,
  };
  return chunk.outlet_id !== undefined
    ? { ...base, is_shared: false, outlet_id: chunk.outlet_id }
    : { ...base, is_shared: true };
}

/**
 * Embeds and upserts knowledge chunks into the vector store in batches.
 * Re-running with identical chunk IDs replaces existing points idempotently.
 */
export async function ingestChunks(options: IngestChunksOptions): Promise<IngestChunksResult> {
  const { store, embeddingModel, chunks } = options;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (chunks.length === 0) return { upsertedCount: 0 };

  let upsertedCount = 0;
  for (let start = 0; start < chunks.length; start += batchSize) {
    const batch = chunks.slice(start, start + batchSize);
    const { embeddings } = await embedTexts({
      model: embeddingModel,
      texts: batch.map((chunk) => chunk.content),
    });

    await store.upsert({
      documents: batch.map((chunk, index) => {
        const embedding = embeddings[index];
        if (!embedding) {
          throw new Error(`Missing embedding for chunk ${chunk.id}`);
        }
        return {
          id: chunk.id,
          document: chunk.content,
          embeddings: [embedding],
          metadata: chunkMetadata(chunk),
        };
      }),
    });
    upsertedCount += batch.length;
  }

  return { upsertedCount };
}
