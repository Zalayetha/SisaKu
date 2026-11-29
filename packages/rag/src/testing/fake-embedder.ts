import type { Embedding, EmbeddingModel } from "@anvia/core/embeddings";
import { EMBEDDING_DIMENSIONS } from "../types";

/**
 * Deterministic 1536-dim bag-of-words embedder for unit tests.
 * Tokens hash into dimensions and the vector is L2-normalized, so cosine similarity
 * ranks chunks sharing terms with the query above unrelated chunks.
 */
export function createFakeEmbeddingModel(options: { failWith?: Error } = {}): EmbeddingModel {
  return {
    provider: "fake",
    modelId: "fake-embedding-1536",
    dimensions: EMBEDDING_DIMENSIONS,
    async embedTexts(texts: string[]): Promise<Embedding[]> {
      if (options.failWith) {
        throw options.failWith;
      }
      return texts.map((text) => ({
        document: text,
        vector: hashEmbed(text),
        dimensions: EMBEDDING_DIMENSIONS,
      }));
    },
  };
}

function hashEmbed(text: string): number[] {
  const vec = Array.from<number>({ length: EMBEDDING_DIMENSIONS }).fill(0);
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
  for (const token of tokens) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i += 1) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const idx = (hash >>> 0) % EMBEDDING_DIMENSIONS;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  return vec.map((v) => v / norm);
}
