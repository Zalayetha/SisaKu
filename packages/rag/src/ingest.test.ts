import { InMemoryVectorStore, matchesVectorFilter } from "@anvia/core/vector-store";
import { describe, expect, it } from "vitest";
import { chunkMarkdownBySection } from "./chunking";
import { loadAllCorpusChunks, loadDonationRulesChunks } from "./corpora";
import { ingestChunks, type DeletableKnowledgeStore } from "./ingest";
import { createQdrantKnowledgeStore, resolveQdrantUrl } from "./store";
import { createFakeEmbeddingModel } from "./testing/fake-embedder";
import { EMBEDDING_DIMENSIONS, type KnowledgeMetadata } from "./types";

function createDeletableStore(): DeletableKnowledgeStore {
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

describe("ingestChunks", () => {
  it("upserts chunks with required payload fields and is idempotent on re-run", async () => {
    const store = new InMemoryVectorStore<string, KnowledgeMetadata>({
      dimensions: EMBEDDING_DIMENSIONS,
      metric: "cosine",
    });
    const embeddingModel = createFakeEmbeddingModel();
    const chunks = chunkMarkdownBySection({
      markdown: "## Rice\n4.45 kg CO2e/kg.\n\n## Beef\n99.48 kg CO2e/kg.",
      corpus: "emission_factors",
      sourceRef: "owid-ipcc-methodology.md",
    });

    const first = await ingestChunks({ store, embeddingModel, chunks });
    const second = await ingestChunks({ store, embeddingModel, chunks });

    expect(first.upsertedCount).toBe(2);
    expect(second.upsertedCount).toBe(2);

    const page = await store.inspect({ limit: 10 });
    expect(page.items).toHaveLength(2);
    const rice = page.items.find(
      (item) => item.id === "emission_factors:owid-ipcc-methodology.md#rice",
    );
    expect(rice?.metadata).toEqual({
      corpus: "emission_factors",
      content: "## Rice\n4.45 kg CO2e/kg.",
      source_ref: "owid-ipcc-methodology.md#rice",
      is_shared: true,
    });
    expect(rice?.metadata?.outlet_id).toBeUndefined();
  });

  it("marks outlet-scoped chunks with is_shared=false and outlet_id", async () => {
    const store = new InMemoryVectorStore<string, KnowledgeMetadata>({
      dimensions: EMBEDDING_DIMENSIONS,
      metric: "cosine",
    });
    const embeddingModel = createFakeEmbeddingModel();
    const chunks = chunkMarkdownBySection({
      markdown: "## Summary\nWarung Rina reduced waste.",
      corpus: "weekly_reports",
      sourceRef: "2026-w46.md",
      outletId: "outlet-rina",
    });

    await ingestChunks({ store, embeddingModel, chunks });
    const page = await store.inspect({ limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.metadata).toEqual({
      corpus: "weekly_reports",
      content: "## Summary\nWarung Rina reduced waste.",
      source_ref: "2026-w46.md#summary",
      is_shared: false,
      outlet_id: "outlet-rina",
    });
  });

  it("prunes stale chunk IDs within the ingested corpus and outlet scope when prune is enabled", async () => {
    const store = createDeletableStore();
    const embeddingModel = createFakeEmbeddingModel();

    await ingestChunks({
      store,
      embeddingModel,
      chunks: [
        ...chunkMarkdownBySection({
          markdown: "## Rice\n4.45 kg CO2e/kg.\n\n## Old Heading\nStale value.",
          corpus: "emission_factors",
          sourceRef: "owid.md",
        }),
        ...chunkMarkdownBySection({
          markdown: "## Rule\nKeep surplus chilled.",
          corpus: "donation_rules",
          sourceRef: "grasp.md",
        }),
        ...chunkMarkdownBySection({
          markdown: "## Summary\nRina old week.",
          corpus: "weekly_reports",
          sourceRef: "rina-w45.md",
          outletId: "outlet-rina",
        }),
        ...chunkMarkdownBySection({
          markdown: "## Summary\nMinang week.",
          corpus: "weekly_reports",
          sourceRef: "minang-w45.md",
          outletId: "outlet-minang",
        }),
      ],
    });

    const result = await ingestChunks({
      store,
      embeddingModel,
      prune: true,
      chunks: [
        ...chunkMarkdownBySection({
          markdown: "## Rice\n4.50 kg CO2e/kg.\n\n## Beef\n99.48 kg CO2e/kg.",
          corpus: "emission_factors",
          sourceRef: "owid.md",
        }),
        ...chunkMarkdownBySection({
          markdown: "## Summary\nRina new week.",
          corpus: "weekly_reports",
          sourceRef: "rina-w46.md",
          outletId: "outlet-rina",
        }),
      ],
    });

    expect(result).toEqual({ upsertedCount: 3, deletedCount: 2 });
    const page = await store.inspect!({ limit: 20 });
    const ids = page.items.map((item) => item.id).sort();
    expect(ids).toEqual([
      "donation_rules:grasp.md#rule",
      "emission_factors:owid.md#beef",
      "emission_factors:owid.md#rice",
      "weekly_reports:outlet-minang:minang-w45.md#summary",
      "weekly_reports:outlet-rina:rina-w46.md#summary",
    ]);
  });

  it("loads and ingests committed GRASP 2030 donation_rules pages without LLAMA_CLOUD_API_KEY", async () => {
    const first = await loadDonationRulesChunks();
    const second = await loadDonationRulesChunks();

    expect(first.length).toBeGreaterThan(50);
    expect(first).toEqual(second);
    expect(first.every((c) => c.corpus === "donation_rules")).toBe(true);
    expect(first.every((c) => c.outlet_id === undefined)).toBe(true);
    expect(first.every((c) => /^grasp-2030\.pdf#page-\d+$/.test(c.source_ref))).toBe(true);

    const store = createDeletableStore();
    const embeddingModel = createFakeEmbeddingModel();
    const result = await ingestChunks({ store, embeddingModel, chunks: first.slice(0, 10) });
    expect(result.upsertedCount).toBe(10);

    const page = await store.inspect!({ limit: 10 });
    expect(page.items.every((item) => item.metadata?.corpus === "donation_rules")).toBe(true);
    expect(page.items.every((item) => item.metadata?.is_shared === true)).toBe(true);
    expect(page.items.every((item) => item.metadata?.outlet_id === undefined)).toBe(true);

    const allChunks = await loadAllCorpusChunks();
    const corpora = new Set(allChunks.map((c) => c.corpus));
    expect(corpora.has("emission_factors")).toBe(true);
    expect(corpora.has("donation_rules")).toBe(true);
  });
});

describe("resolveQdrantUrl", () => {
  it("fails fast when QDRANT_URL is unset or blank", () => {
    expect(() => resolveQdrantUrl({})).toThrow(/QDRANT_URL/);
    expect(() => resolveQdrantUrl({ QDRANT_URL: "   " })).toThrow(/QDRANT_URL/);
  });

  it("returns trimmed QDRANT_URL when set", () => {
    expect(resolveQdrantUrl({ QDRANT_URL: " http://127.0.0.1:6333 " })).toBe(
      "http://127.0.0.1:6333",
    );
  });
});

describe("createQdrantKnowledgeStore", () => {
  it("fails fast in ensure() when Qdrant is unreachable", async () => {
    const handle = createQdrantKnowledgeStore({
      qdrantUrl: "http://127.0.0.1:6333",
      client: {
        async getCollection() {
          throw new Error("connect ECONNREFUSED 127.0.0.1:6333");
        },
        async createCollection() {
          throw new Error("should not be called");
        },
        async upsert() {
          throw new Error("should not be called");
        },
      },
    });

    await expect(handle.ensure()).rejects.toThrow(/ECONNREFUSED/);
    await handle.close();
  });
});
