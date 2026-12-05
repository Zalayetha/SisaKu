import { InMemoryVectorStore } from "@anvia/core/vector-store";
import { describe, expect, it, vi } from "vitest";
import { chunkMarkdownBySection } from "./chunking";
import {
  buildOutletIdsBySlug,
  loadDonationRulesChunks,
  loadEmissionFactorsChunks,
  loadRecipesChunks,
  loadWeeklyReportsChunks,
} from "./corpora";
import { ingestChunks } from "./ingest";
import { ingestReport } from "./ingest-report";
import {
  createSearchKnowledgeTool,
  SEARCH_KNOWLEDGE_TOOL_NAME,
  UNTRUSTED_DATA_NOTICE,
  type SearchKnowledgeResult,
} from "./search-knowledge";
import { createQdrantKnowledgeStore } from "./store";
import { createFakeEmbeddingModel } from "./testing/fake-embedder";
import {
  EMBEDDING_DIMENSIONS,
  SEARCH_TOP_K,
  type KnowledgeMetadata,
  type KnowledgeStore,
} from "./types";

function makeStore() {
  return new InMemoryVectorStore<string, KnowledgeMetadata>({
    dimensions: EMBEDDING_DIMENSIONS,
    metric: "cosine",
  });
}

describe("createSearchKnowledgeTool", () => {
  it("exposes only query and optional corpus in its tool schema", async () => {
    const tool = createSearchKnowledgeTool({
      store: makeStore(),
      embeddingModel: createFakeEmbeddingModel(),
      outletId: "outlet-a",
    });

    expect(tool.name).toBe(SEARCH_KNOWLEDGE_TOOL_NAME);
    const def = await tool.definition("");
    const properties =
      (def.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(properties).sort()).toEqual(["corpus", "query"]);
    expect(properties).not.toHaveProperty("outlet_id");
    expect(properties).not.toHaveProperty("topK");
    expect(properties).not.toHaveProperty("top_k");
  });

  it("locks topK to 5 and wraps returned chunks with the untrusted-data notice", async () => {
    const store = makeStore();
    const embeddingModel = createFakeEmbeddingModel();
    const chunks = await loadEmissionFactorsChunks();
    expect(chunks.length).toBeGreaterThan(SEARCH_TOP_K);
    await ingestChunks({ store, embeddingModel, chunks });

    const tool = createSearchKnowledgeTool({
      store,
      embeddingModel,
      outletId: "outlet-a",
    });

    const result = (await tool.call({
      query: "beef emission factor kg co2e production landfill",
    })) as SearchKnowledgeResult;

    expect(result.unavailable).toBeUndefined();
    if ("chunks" in result) {
      expect(result.notice).toBe(UNTRUSTED_DATA_NOTICE);
      expect(result.notice.toLowerCase()).toContain("untrusted");
      expect(result.chunks).toHaveLength(SEARCH_TOP_K);
      expect(result.chunks[0]).toMatchObject({
        chunk_id: "emission_factors:owid-ipcc-methodology.md#beef",
        corpus: "emission_factors",
        source_ref: "owid-ipcc-methodology.md#beef",
        source_title: "Metodologi CO₂e SisaKu",
      });
      expect(result.chunks[0]).not.toHaveProperty("source_url");
      expect(typeof result.chunks[0]?.score).toBe("number");
      expect(result.chunks[0]?.content).toContain("99.48");
    } else {
      throw new Error("Expected chunks result");
    }
  });

  it("filters by corpus when corpus is specified", async () => {
    const store = makeStore();
    const embeddingModel = createFakeEmbeddingModel();
    const chunks = [
      ...chunkMarkdownBySection({
        markdown: "## Rice\nRice production factor is 4.45 kg CO2e/kg.",
        corpus: "emission_factors",
        sourceRef: "owid.md",
      }),
      ...chunkMarkdownBySection({
        markdown: "## Rice Prep\nCook rice in smaller afternoon batches.",
        corpus: "recipes",
        sourceRef: "nasi-putih.md",
      }),
    ];
    await ingestChunks({ store, embeddingModel, chunks });

    const tool = createSearchKnowledgeTool({
      store,
      embeddingModel,
      outletId: "outlet-a",
    });

    const result = (await tool.call({
      query: "rice",
      corpus: "recipes",
    })) as SearchKnowledgeResult;

    if (!("chunks" in result)) throw new Error("Expected chunks result");
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]?.corpus).toBe("recipes");
    expect(result.chunks[0]?.source_ref).toBe("nasi-putih.md#rice-prep");
  });

  it("enforces outlet isolation: returns shared and own outlet chunks, never another outlet's chunks", async () => {
    const store = makeStore();
    const embeddingModel = createFakeEmbeddingModel();
    const chunks = [
      ...chunkMarkdownBySection({
        markdown: "## Shared Rule\nDonation food safety guidelines for surplus meals.",
        corpus: "donation_rules",
        sourceRef: "grasp.md",
      }),
      ...chunkMarkdownBySection({
        markdown: "## Weekly Summary\nWarung Rina surplus summary for week 46.",
        corpus: "weekly_reports",
        sourceRef: "rina-w46.md",
        outletId: "outlet-rina",
      }),
      ...chunkMarkdownBySection({
        markdown:
          "## Secret Competitor Summary\nSari Minang confidential surplus summary for week 46.",
        corpus: "weekly_reports",
        sourceRef: "minang-w46.md",
        outletId: "outlet-minang",
      }),
    ];
    await ingestChunks({ store, embeddingModel, chunks });

    const tool = createSearchKnowledgeTool({
      store,
      embeddingModel,
      outletId: "outlet-rina",
    });

    const result = (await tool.call({
      query: "Sari Minang confidential surplus summary week 46",
    })) as SearchKnowledgeResult;

    if (!("chunks" in result)) throw new Error("Expected chunks result");
    const ids = result.chunks.map((c) => c.chunk_id);
    expect(ids).toContain("weekly_reports:outlet-rina:rina-w46.md#weekly-summary");
    expect(ids).toContain("donation_rules:grasp.md#shared-rule");
    expect(ids).not.toContain(
      "weekly_reports:outlet-minang:minang-w46.md#secret-competitor-summary",
    );
  });

  it("returns a clear unavailable error without throwing when embedding fails", async () => {
    const log = vi.fn();
    const tool = createSearchKnowledgeTool({
      store: makeStore(),
      embeddingModel: createFakeEmbeddingModel({ failWith: new Error("embedding timeout") }),
      outletId: "outlet-a",
      log,
    });

    const result = (await tool.call({ query: "beef factor" })) as SearchKnowledgeResult;
    expect(result).toMatchObject({
      unavailable: true,
    });
    expect("error" in result && result.error).toMatch(/unavailable/i);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("returns a clear unavailable error without throwing when vector store search fails", async () => {
    const log = vi.fn();
    const failingStore: Pick<KnowledgeStore, "search"> = {
      async search() {
        throw new Error("ECONNREFUSED 127.0.0.1:6333");
      },
    };
    const tool = createSearchKnowledgeTool({
      store: failingStore,
      embeddingModel: createFakeEmbeddingModel(),
      outletId: "outlet-a",
      log,
    });

    const result = (await tool.call({ query: "beef factor" })) as SearchKnowledgeResult;
    expect(result).toMatchObject({
      unavailable: true,
    });
    expect("error" in result && result.error).toMatch(/unavailable/i);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("retrieves top-5 authored recipes and weekly reports and enforces strict bidirectional outlet isolation", async () => {
    const store = makeStore();
    const embeddingModel = createFakeEmbeddingModel();
    const outletIds = buildOutletIdsBySlug([
      { id: "outlet-rina", name: "Warung Rina" },
      { id: "outlet-minang", name: "Rumah Makan Sari Minang" },
    ]);
    const rinaId = outletIds["warung-rina"]!;
    const minangId = outletIds["rumah-makan-sari-minang"]!;

    const [recipeChunks, reportChunks] = await Promise.all([
      loadRecipesChunks(),
      loadWeeklyReportsChunks(outletIds),
    ]);
    await ingestChunks({ store, embeddingModel, chunks: [...recipeChunks, ...reportChunks] });

    const rinaTool = createSearchKnowledgeTool({ store, embeddingModel, outletId: rinaId });
    const minangTool = createSearchKnowledgeTool({ store, embeddingModel, outletId: minangId });

    // Sample recipe question (shared corpus, accessible from both outlets)
    const recipeResult = (await rinaTool.call({
      query: "Rendang Sapi chilled storage days beef portion weight 0.120 kg",
      corpus: "recipes",
    })) as SearchKnowledgeResult;
    if (!("chunks" in recipeResult)) throw new Error("Expected chunks result");
    expect(recipeResult.chunks).toHaveLength(SEARCH_TOP_K);
    expect(recipeResult.chunks.every((c) => c.corpus === "recipes")).toBe(true);
    expect(recipeResult.chunks.some((c) => c.source_ref.startsWith("rendang-sapi.md#"))).toBe(true);

    // Warung Rina historical report query: finds Rina reports, never Sari Minang
    const rinaReportResult = (await rinaTool.call({
      query: "Warung Rina Ramadan opening week Gado-gado spoilage 109.3 kg",
      corpus: "weekly_reports",
    })) as SearchKnowledgeResult;
    if (!("chunks" in rinaReportResult)) throw new Error("Expected chunks result");
    expect(rinaReportResult.chunks).toHaveLength(SEARCH_TOP_K);
    expect(
      rinaReportResult.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${rinaId}:`)),
    ).toBe(true);
    expect(rinaReportResult.chunks.some((c) => c.source_ref.startsWith("2026-w08.md#"))).toBe(true);

    // Adversarial cross-outlet query from Warung Rina targeting Sari Minang's unique terms
    const rinaProbeMinang = (await rinaTool.call({
      query: "Rumah Makan Sari Minang Bandung Kolak Pisang 86.7 kg office event",
      corpus: "weekly_reports",
    })) as SearchKnowledgeResult;
    if (!("chunks" in rinaProbeMinang)) throw new Error("Expected chunks result");
    expect(
      rinaProbeMinang.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${rinaId}:`)),
    ).toBe(true);
    expect(rinaProbeMinang.chunks.some((c) => c.chunk_id.includes(minangId))).toBe(false);

    // Rumah Makan Sari Minang historical report query + adversarial cross-outlet probe
    const minangReportResult = (await minangTool.call({
      query: "Rumah Makan Sari Minang Bandung Kolak Pisang Ramadan 86.7 kg",
      corpus: "weekly_reports",
    })) as SearchKnowledgeResult;
    if (!("chunks" in minangReportResult)) throw new Error("Expected chunks result");
    expect(minangReportResult.chunks).toHaveLength(SEARCH_TOP_K);
    expect(
      minangReportResult.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${minangId}:`)),
    ).toBe(true);
    expect(minangReportResult.chunks.some((c) => c.source_ref.startsWith("2026-w08.md#"))).toBe(
      true,
    );

    const minangProbeRina = (await minangTool.call({
      query: "Warung Rina Jakarta Selatan Gado-gado 113.6 kg Telur Balado catering",
      corpus: "weekly_reports",
    })) as SearchKnowledgeResult;
    if (!("chunks" in minangProbeRina)) throw new Error("Expected chunks result");
    expect(
      minangProbeRina.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${minangId}:`)),
    ).toBe(true);
    expect(minangProbeRina.chunks.some((c) => c.chunk_id.includes(rinaId))).toBe(false);
  });
});

async function withTempQdrantCollection(
  prefix: string,
  run: (store: KnowledgeStore) => Promise<void>,
) {
  const qdrantUrl = process.env.QDRANT_URL!;
  const collectionName = `${prefix}_${Date.now()}`;
  const handle = createQdrantKnowledgeStore({ qdrantUrl, collectionName });

  try {
    await handle.ensure();
    await run(handle.store);
  } finally {
    const native = (await handle.client.nativeClient()) as {
      deleteCollection?: (name: string) => Promise<unknown>;
    };
    if (typeof native.deleteCollection === "function") {
      await native.deleteCollection(collectionName);
    }
    await handle.close();
  }
}

describe.skipIf(!process.env.QDRANT_URL)("Qdrant integration", () => {
  it("ingests emission_factors and retrieves top-5 chunks from Qdrant", async () => {
    await withTempQdrantCollection("knowledge_test_emission", async (store) => {
      const embeddingModel = createFakeEmbeddingModel();
      const chunks = await loadEmissionFactorsChunks();
      await ingestChunks({ store, embeddingModel, chunks });

      const tool = createSearchKnowledgeTool({
        store,
        embeddingModel,
        outletId: "outlet-integration-test",
      });
      const result = (await tool.call({
        query: "IPCC landfill methane factor 1.134",
        corpus: "emission_factors",
      })) as SearchKnowledgeResult;

      if (!("chunks" in result)) {
        throw new Error(`Expected chunks, got error: ${result.error}`);
      }
      expect(result.chunks).toHaveLength(SEARCH_TOP_K);
      expect(result.chunks.every((c) => c.corpus === "emission_factors")).toBe(true);
      expect(result.chunks.some((c) => c.content.includes("1.134"))).toBe(true);
    });
  });

  it("ingests donation_rules from GRASP 2030 and retrieves top-5 eligibility chunks from Qdrant", async () => {
    await withTempQdrantCollection("knowledge_test_donation", async (store) => {
      const embeddingModel = createFakeEmbeddingModel();
      const chunks = await loadDonationRulesChunks();
      await ingestChunks({ store, embeddingModel, chunks });

      const tool = createSearchKnowledgeTool({
        store,
        embeddingModel,
        outletId: "outlet-integration-test",
      });

      const safetyResult = (await tool.call({
        query: "keamanan pangan donasi makanan tanggal kedaluwarsa BPOM",
        corpus: "donation_rules",
      })) as SearchKnowledgeResult;

      if (!("chunks" in safetyResult)) {
        throw new Error(`Expected chunks, got error: ${safetyResult.error}`);
      }
      expect(safetyResult.chunks).toHaveLength(SEARCH_TOP_K);
      expect(safetyResult.chunks.every((c) => c.corpus === "donation_rules")).toBe(true);
      expect(
        safetyResult.chunks.every((c) => /^grasp-2030\.pdf#page-\d+$/.test(c.source_ref)),
      ).toBe(true);
      expect(safetyResult.chunks.some((c) => /BPOM|kedaluwarsa|kadaluwarsa/i.test(c.content))).toBe(
        true,
      );

      const halalResult = (await tool.call({
        query: "sertifikasi halal Undang-Undang donasi pangan",
        corpus: "donation_rules",
      })) as SearchKnowledgeResult;

      if (!("chunks" in halalResult)) {
        throw new Error(`Expected chunks, got error: ${halalResult.error}`);
      }
      expect(halalResult.chunks).toHaveLength(SEARCH_TOP_K);
      expect(halalResult.chunks.some((c) => /halal/i.test(c.content))).toBe(true);
    });
  });

  it("ingests recipes, weekly_reports, and ingestReport into Qdrant with strict outlet isolation", async () => {
    await withTempQdrantCollection("knowledge_test_recipes_reports", async (store) => {
      const embeddingModel = createFakeEmbeddingModel();
      const outletIds = buildOutletIdsBySlug([
        { id: "outlet-rina", name: "Warung Rina" },
        { id: "outlet-minang", name: "Rumah Makan Sari Minang" },
      ]);
      const rinaId = outletIds["warung-rina"]!;
      const minangId = outletIds["rumah-makan-sari-minang"]!;

      const [recipeChunks, reportChunks] = await Promise.all([
        loadRecipesChunks(),
        loadWeeklyReportsChunks(outletIds),
      ]);
      await ingestChunks({ store, embeddingModel, chunks: [...recipeChunks, ...reportChunks] });
      await ingestReport({
        store,
        embeddingModel,
        outletId: rinaId,
        reportId: "2026-w11",
        markdown: "## Weekly Summary\nWarung Rina logged 39.5 kg total waste in week 11.",
      });

      const rinaTool = createSearchKnowledgeTool({ store, embeddingModel, outletId: rinaId });
      const minangTool = createSearchKnowledgeTool({ store, embeddingModel, outletId: minangId });

      const recipeRes = (await rinaTool.call({
        query: "Nasi Putih rice holding 60 C 4 hours portion 0.200 kg",
        corpus: "recipes",
      })) as SearchKnowledgeResult;
      if (!("chunks" in recipeRes)) throw new Error(recipeRes.error);
      expect(recipeRes.chunks).toHaveLength(SEARCH_TOP_K);
      expect(recipeRes.chunks.some((c) => c.source_ref.startsWith("nasi-putih.md#"))).toBe(true);

      const rinaOwnRes = (await rinaTool.call({
        query: "Warung Rina logged 39.5 kg total waste in week 11",
        corpus: "weekly_reports",
      })) as SearchKnowledgeResult;
      if (!("chunks" in rinaOwnRes)) throw new Error(rinaOwnRes.error);
      expect(rinaOwnRes.chunks).toHaveLength(SEARCH_TOP_K);
      expect(
        rinaOwnRes.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${rinaId}:`)),
      ).toBe(true);
      expect(rinaOwnRes.chunks.some((c) => c.source_ref === "2026-w11.md#weekly-summary")).toBe(
        true,
      );

      const minangOwnRes = (await minangTool.call({
        query: "Rumah Makan Sari Minang Bandung Kolak Pisang Ramadan 86.7 kg",
        corpus: "weekly_reports",
      })) as SearchKnowledgeResult;
      if (!("chunks" in minangOwnRes)) throw new Error(minangOwnRes.error);
      expect(minangOwnRes.chunks).toHaveLength(SEARCH_TOP_K);
      expect(
        minangOwnRes.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${minangId}:`)),
      ).toBe(true);
      expect(minangOwnRes.chunks.some((c) => c.source_ref.startsWith("2026-w08.md#"))).toBe(true);

      // Cross-outlet adversarial probes
      const rinaRes = (await rinaTool.call({
        query: "Rumah Makan Sari Minang Bandung Kolak Pisang 86.7 kg",
        corpus: "weekly_reports",
      })) as SearchKnowledgeResult;
      if (!("chunks" in rinaRes)) throw new Error(rinaRes.error);
      expect(rinaRes.chunks).toHaveLength(SEARCH_TOP_K);
      expect(rinaRes.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${rinaId}:`))).toBe(
        true,
      );

      const minangRes = (await minangTool.call({
        query: "Warung Rina Jakarta Selatan Gado-gado 39.5 kg week 11",
        corpus: "weekly_reports",
      })) as SearchKnowledgeResult;
      if (!("chunks" in minangRes)) throw new Error(minangRes.error);
      expect(minangRes.chunks).toHaveLength(SEARCH_TOP_K);
      expect(
        minangRes.chunks.every((c) => c.chunk_id.startsWith(`weekly_reports:${minangId}:`)),
      ).toBe(true);
    });
  });
});
