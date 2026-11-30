import { InMemoryVectorStore, matchesVectorFilter } from "@anvia/core/vector-store";
import type { DeletableKnowledgeStore } from "../ingest";
import { EMBEDDING_DIMENSIONS, type KnowledgeMetadata } from "../types";

export function createDeletableStore(): DeletableKnowledgeStore {
  const deletedIds = new Set<string>();
  const inner = new InMemoryVectorStore<string, KnowledgeMetadata>({
    dimensions: EMBEDDING_DIMENSIONS,
    metric: "cosine",
  });
  return {
    ensure: () => inner.ensure(),
    validate: () => inner.validate(),
    async upsert(options) {
      for (const doc of options.documents) {
        deletedIds.delete(doc.id);
      }
      await inner.upsert(options);
    },
    async search(request) {
      const results = await inner.search(request);
      return results.filter((r) => !deletedIds.has(r.id));
    },
    async inspect(request) {
      const all = inner
        .values()
        .filter((d) => !deletedIds.has(d.id) && matchesVectorFilter(d.metadata, request.filter))
        .map((d) => ({ id: d.id, document: d.document, metadata: d.metadata }));
      return { items: all.slice(0, request.limit) };
    },
    async delete({ documentIds }) {
      for (const id of documentIds) {
        deletedIds.add(id);
      }
    },
  };
}
