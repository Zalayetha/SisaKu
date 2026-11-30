import type { EmbeddingModel } from "@anvia/core/embeddings";
import { QdrantVectorClient, type QdrantClientLike, type QdrantVectorStore } from "@anvia/qdrant";
import { createEmbeddingModel } from "./config";
import type { DeletableKnowledgeStore } from "./ingest";
import { EMBEDDING_DIMENSIONS, KNOWLEDGE_COLLECTION, type KnowledgeMetadata } from "./types";

type QdrantNativeIndexClient = QdrantClientLike & {
  createPayloadIndex?: (
    collectionName: string,
    options: { field_name: string; field_schema: "keyword" | "bool"; wait?: boolean },
  ) => Promise<unknown>;
};

export type QdrantKnowledgeStoreHandle = {
  readonly client: QdrantVectorClient;
  readonly store: QdrantVectorStore<string, KnowledgeMetadata>;
  ensure(): Promise<void>;
  close(): Promise<void>;
};

export function resolveQdrantUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.QDRANT_URL?.trim();
  if (!url) {
    throw new Error("QDRANT_URL is not set");
  }
  return url;
}

/**
 * Creates a handle to the single Qdrant `knowledge` collection (cosine, 1536 dimensions).
 * Call `ensure()` before ingesting to verify Qdrant is reachable and create the collection
 * and payload indexes if needed.
 */
export function createQdrantKnowledgeStore(options: {
  readonly qdrantUrl: string;
  readonly client?: QdrantClientLike;
  readonly collectionName?: string;
}): QdrantKnowledgeStoreHandle {
  const collectionName = options.collectionName ?? KNOWLEDGE_COLLECTION;
  const client = new QdrantVectorClient({
    url: options.qdrantUrl,
    ...(options.client ? { client: options.client } : {}),
  });
  const store = client.vectorStore<string, KnowledgeMetadata>({
    collectionName,
    dimensions: EMBEDDING_DIMENSIONS,
    metric: "cosine",
  });

  return {
    client,
    store,
    async ensure() {
      await store.ensure();
      const native = (await client.nativeClient()) as QdrantNativeIndexClient;
      if (typeof native.createPayloadIndex === "function") {
        const indexes: readonly { field_name: string; field_schema: "keyword" | "bool" }[] = [
          { field_name: "corpus", field_schema: "keyword" },
          { field_name: "outlet_id", field_schema: "keyword" },
          { field_name: "is_shared", field_schema: "bool" },
        ];
        for (const index of indexes) {
          await native.createPayloadIndex(collectionName, { ...index, wait: true });
        }
      }
    },
    async close() {
      await client.close();
    },
  };
}

export type OptionalKnowledgeHandle = {
  readonly store: DeletableKnowledgeStore;
  readonly embeddingModel: EmbeddingModel;
  readonly log: (message: string, error?: unknown) => void;
  close(): Promise<void>;
};

/**
 * Initializes the Qdrant knowledge store and embedding model for an agent runtime.
 * When `QDRANT_URL` is unset or blank, logs one startup warning and returns `undefined` so the
 * caller degrades gracefully by omitting `search_knowledge` (ADR 0021).
 */
export function initOptionalKnowledge(options: {
  readonly appName: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly warn?: (message: string, error?: unknown) => void;
}): OptionalKnowledgeHandle | undefined {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((message, error) => console.warn(message, error ?? ""));
  const qdrantUrl = env.QDRANT_URL?.trim();
  if (!qdrantUrl) {
    warn(`QDRANT_URL is not set; starting ${options.appName} without search_knowledge.`);
    return undefined;
  }
  const qdrant = createQdrantKnowledgeStore({ qdrantUrl });
  const embeddingModel = createEmbeddingModel(env);
  return {
    store: qdrant.store,
    embeddingModel,
    log: warn,
    close: () => qdrant.close(),
  };
}
