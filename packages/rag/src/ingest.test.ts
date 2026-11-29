import { InMemoryVectorStore } from "@anvia/core/vector-store";
import { describe, expect, it } from "vitest";
import { chunkMarkdownBySection } from "./chunking";
import { ingestChunks } from "./ingest";
import { createQdrantKnowledgeStore, resolveQdrantUrl } from "./store";
import { createFakeEmbeddingModel } from "./testing/fake-embedder";
import { EMBEDDING_DIMENSIONS, type KnowledgeMetadata } from "./types";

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
