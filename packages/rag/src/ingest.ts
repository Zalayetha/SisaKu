import { embedTexts, type EmbeddingModel } from "@anvia/core/embeddings";
import { vectorFilter } from "@anvia/core/vector-store";
import type { Corpus, KnowledgeChunk, KnowledgeMetadata, KnowledgeStore } from "./types";

const DEFAULT_BATCH_SIZE = 64;
const INSPECT_PAGE_SIZE = 100;

export type DeletableKnowledgeStore = KnowledgeStore & {
  delete?(options: { documentIds: string[] }): Promise<void>;
};

export type IngestChunksOptions = {
  readonly store: DeletableKnowledgeStore;
  readonly embeddingModel: EmbeddingModel;
  readonly chunks: readonly KnowledgeChunk[];
  readonly batchSize?: number;
  /**
   * When true, removes stale points in the store for each `(corpus, outlet_id)` scope
   * present in `chunks` whose IDs are no longer in `chunks`.
   */
  readonly prune?: boolean;
};

export type IngestChunksResult = {
  readonly upsertedCount: number;
  readonly deletedCount: number;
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

async function pruneStaleChunks(
  store: DeletableKnowledgeStore,
  chunks: readonly KnowledgeChunk[],
): Promise<number> {
  if (typeof store.inspect !== "function" || typeof store.delete !== "function") {
    throw new Error("Store does not support inspect/delete required for pruning stale chunks");
  }

  const scopes = new Map<string, { corpus: Corpus; outletId?: string; keepIds: Set<string> }>();
  for (const chunk of chunks) {
    const key = `${chunk.corpus}\0${chunk.outlet_id ?? ""}`;
    const scope = scopes.get(key) ?? {
      corpus: chunk.corpus,
      ...(chunk.outlet_id !== undefined ? { outletId: chunk.outlet_id } : {}),
      keepIds: new Set<string>(),
    };
    scope.keepIds.add(chunk.id);
    scopes.set(key, scope);
  }

  let deletedCount = 0;
  for (const scope of scopes.values()) {
    const filter =
      scope.outletId !== undefined
        ? vectorFilter.and(
            vectorFilter.eq("corpus", scope.corpus),
            vectorFilter.eq("outlet_id", scope.outletId),
          )
        : vectorFilter.and(
            vectorFilter.eq("corpus", scope.corpus),
            vectorFilter.eq("is_shared", true),
          );

    const staleIds: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await store.inspect({
        limit: INSPECT_PAGE_SIZE,
        filter,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const item of page.items) {
        if (!scope.keepIds.has(item.id)) {
          staleIds.push(item.id);
        }
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    if (staleIds.length > 0) {
      await store.delete({ documentIds: staleIds });
      deletedCount += staleIds.length;
    }
  }

  return deletedCount;
}

/**
 * Embeds and upserts knowledge chunks into the vector store in batches.
 * Re-running with identical chunk IDs replaces existing points idempotently;
 * pass `prune: true` to also delete stale IDs from each ingested corpus/outlet scope.
 */
export async function ingestChunks(options: IngestChunksOptions): Promise<IngestChunksResult> {
  const { store, embeddingModel, chunks } = options;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (chunks.length === 0) return { upsertedCount: 0, deletedCount: 0 };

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

  const deletedCount = options.prune ? await pruneStaleChunks(store, chunks) : 0;
  return { upsertedCount, deletedCount };
}
