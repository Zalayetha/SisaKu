import type { VectorMetadata } from "@anvia/core/embeddings";
import type { VectorStore } from "@anvia/core/vector-store";

export const CORPORA = ["donation_rules", "emission_factors", "recipes", "weekly_reports"] as const;

export type Corpus = (typeof CORPORA)[number];

export const KNOWLEDGE_COLLECTION = "knowledge";
export const EMBEDDING_DIMENSIONS = 1536;
export const SEARCH_TOP_K = 5;

/**
 * Payload metadata stored on each Qdrant point in the `knowledge` collection.
 * `outlet_id` is omitted for shared corpora (`is_shared: true`) and set for
 * outlet-scoped documents (`is_shared: false`).
 */
export type KnowledgeMetadata = VectorMetadata & {
  corpus: Corpus;
  content: string;
  source_ref: string;
  is_shared: boolean;
  outlet_id?: string;
};

export type KnowledgeChunk = {
  readonly id: string;
  readonly corpus: Corpus;
  readonly content: string;
  readonly source_ref: string;
  readonly outlet_id?: string;
};

export type OcrPage = {
  readonly page: number;
  readonly text: string;
};

export type KnowledgeStore = VectorStore<string, KnowledgeMetadata>;
