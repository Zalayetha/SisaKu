import { InMemoryVectorStore } from "@anvia/core/vector-store";
import { describe, expect, it } from "vitest";
import { chunkMarkdownBySection } from "./chunking";
import {
  buildOutletIdsBySlug,
  loadAllCorpusChunks,
  loadDonationRulesChunks,
  loadRecipesChunks,
  loadWeeklyReportsChunks,
} from "./corpora";
import { ingestChunks } from "./ingest";
import { createQdrantKnowledgeStore, resolveQdrantUrl } from "./store";
import { createDeletableStore } from "./testing/deletable-store";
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

    const outletIds = buildOutletIdsBySlug([
      { id: "outlet-rina", name: "Warung Rina" },
      { id: "outlet-minang", name: "Rumah Makan Sari Minang" },
    ]);
    const allChunks = await loadAllCorpusChunks(outletIds);
    const corpora = new Set(allChunks.map((c) => c.corpus));
    expect(corpora.has("emission_factors")).toBe(true);
    expect(corpora.has("donation_rules")).toBe(true);
  });

  it("loads 10-15 authored recipes and SOPs with section-level source_ref and deterministic IDs", async () => {
    const first = await loadRecipesChunks();
    const second = await loadRecipesChunks();

    expect(first).toEqual(second);
    const uniqueFiles = new Set(first.map((c) => c.source_ref.split("#")[0]));
    expect(uniqueFiles.size).toBeGreaterThanOrEqual(10);
    expect(uniqueFiles.size).toBeLessThanOrEqual(15);
    expect(first.every((c) => c.corpus === "recipes")).toBe(true);
    expect(first.every((c) => c.outlet_id === undefined)).toBe(true);
    expect(first.every((c) => /^[a-z0-9-]+\.md#[a-z0-9-]+$/.test(c.source_ref))).toBe(true);
    expect(first.every((c) => c.id === `recipes:${c.source_ref}`)).toBe(true);

    // Every seeded menu item should be represented
    for (const file of [
      "nasi-putih.md",
      "rendang-sapi.md",
      "ayam-goreng.md",
      "ikan-bakar.md",
      "telur-balado.md",
      "tempe-orek.md",
      "sayur-lodeh.md",
      "gado-gado.md",
      "es-campur.md",
      "kolak-pisang.md",
    ]) {
      expect(uniqueFiles.has(file)).toBe(true);
    }
  });

  it("loads 2-4 outlet-scoped weekly reports per mock outlet with resolved outlet_id and wires all 4 corpora", async () => {
    const outletIds = buildOutletIdsBySlug([
      { id: "outlet-rina", name: "Warung Rina" },
      { id: "outlet-minang", name: "Rumah Makan Sari Minang" },
    ]);
    const rinaId = outletIds["warung-rina"];
    const minangId = outletIds["rumah-makan-sari-minang"];
    expect(rinaId).toBe("outlet-rina");
    expect(minangId).toBe("outlet-minang");

    const first = await loadWeeklyReportsChunks(outletIds);
    const second = await loadWeeklyReportsChunks(outletIds);
    expect(first).toEqual(second);

    expect(first.every((c) => c.corpus === "weekly_reports")).toBe(true);
    expect(first.every((c) => typeof c.outlet_id === "string" && c.outlet_id.length > 0)).toBe(
      true,
    );
    expect(first.every((c) => /^[a-z0-9-]+\.md#[a-z0-9-]+$/.test(c.source_ref))).toBe(true);
    expect(first.every((c) => c.id === `weekly_reports:${c.outlet_id}:${c.source_ref}`)).toBe(true);

    const rinaReports = new Set(
      first.filter((c) => c.outlet_id === rinaId).map((c) => c.source_ref.split("#")[0]),
    );
    const minangReports = new Set(
      first.filter((c) => c.outlet_id === minangId).map((c) => c.source_ref.split("#")[0]),
    );
    expect(rinaReports.size).toBeGreaterThanOrEqual(2);
    expect(rinaReports.size).toBeLessThanOrEqual(4);
    expect(minangReports.size).toBeGreaterThanOrEqual(2);
    expect(minangReports.size).toBeLessThanOrEqual(4);

    // Respect each outlet's menuSkip
    const rinaText = first
      .filter((c) => c.outlet_id === rinaId)
      .map((c) => c.content)
      .join("\n");
    const minangText = first
      .filter((c) => c.outlet_id === minangId)
      .map((c) => c.content)
      .join("\n");
    expect(rinaText).not.toContain("Kolak Pisang");
    expect(minangText).not.toContain("Gado-gado");

    // All four corpora wired into loadAllCorpusChunks and idempotent on re-ingest
    const allChunks = await loadAllCorpusChunks(outletIds);
    const corpora = new Set(allChunks.map((c) => c.corpus));
    expect(corpora).toEqual(
      new Set(["emission_factors", "donation_rules", "recipes", "weekly_reports"]),
    );

    const store = createDeletableStore();
    const embeddingModel = createFakeEmbeddingModel();
    const sample = [
      ...allChunks.filter((c) => c.corpus === "emission_factors").slice(0, 2),
      ...allChunks.filter((c) => c.corpus === "donation_rules").slice(0, 2),
      ...allChunks.filter((c) => c.corpus === "recipes").slice(0, 2),
      ...allChunks.filter((c) => c.corpus === "weekly_reports").slice(0, 2),
    ];
    const run1 = await ingestChunks({ store, embeddingModel, chunks: sample, prune: true });
    const run2 = await ingestChunks({ store, embeddingModel, chunks: sample, prune: true });
    expect(run1).toEqual({ upsertedCount: sample.length, deletedCount: 0 });
    expect(run2).toEqual({ upsertedCount: sample.length, deletedCount: 0 });
    const inspected = await store.inspect!({ limit: 50 });
    expect(inspected.items).toHaveLength(sample.length);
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
