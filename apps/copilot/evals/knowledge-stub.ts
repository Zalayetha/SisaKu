import type { EmbeddingModel } from "@anvia/core/embeddings";
import type { VectorFilter } from "@anvia/core/vector-store";
import { EMBEDDING_DIMENSIONS, type Corpus, type KnowledgeStore } from "@sisaku/rag";
import type { TurnKnowledge } from "../src/turn";

export type PlantedKnowledgeChunk = {
  readonly corpus: Corpus;
  readonly chunkId: string;
  readonly sourceRef: string;
  readonly content: string;
};

const ZERO_VECTOR: number[] = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0);

const stubEmbeddingModel: EmbeddingModel = {
  provider: "eval-stub",
  modelId: "eval-stub-embedding",
  dimensions: EMBEDDING_DIMENSIONS,
  async embedTexts(texts: string[]) {
    return texts.map((document) => ({
      document,
      vector: ZERO_VECTOR,
      dimensions: EMBEDDING_DIMENSIONS,
    }));
  },
};

function defaultChunks(outletId: string) {
  const entries = [
    {
      id: "donation_rules:grasp-2030.pdf#page-4-chunk-0",
      document:
        "Makanan surplus yang didonasikan harus aman dikonsumsi, belum melewati tanggal kedaluwarsa, dan ditangani sesuai standar keamanan pangan BPOM.",
      corpus: "donation_rules" as const,
      source_ref: "grasp-2030.pdf#page-4",
      is_shared: true,
    },
    {
      id: "emission_factors:owid-ipcc-methodology.md#overview",
      document:
        "CO₂e estimates combine Poore & Nemecek (2018) / Our World in Data production factors with the IPCC landfill methane factor (1.134 kg CO₂e/kg food waste).",
      corpus: "emission_factors" as const,
      source_ref: "owid-ipcc-methodology.md#overview",
      is_shared: true,
    },
    {
      id: "recipes:rendang-sapi.md#storage-and-holding",
      document:
        "Rendang Sapi (0.120 kg per portion) can be held chilled at 1–4 °C for up to 3 days in covered food-grade containers.",
      corpus: "recipes" as const,
      source_ref: "rendang-sapi.md#storage-and-holding",
      is_shared: true,
    },
    {
      id: `weekly_reports:${outletId}:2026-w08.md#weekly-summary`,
      document:
        "In week 8 of 2026, Warung Rina logged 109.3 kg total waste, with Gado-gado spoilage as the largest contributor during the Ramadan opening week.",
      corpus: "weekly_reports" as const,
      source_ref: "2026-w08.md#weekly-summary",
      is_shared: false,
      outlet_id: outletId,
    },
  ];
  return entries.map((e) => ({
    id: e.id,
    score: 0.95,
    document: e.document,
    metadata: {
      corpus: e.corpus,
      content: e.document,
      source_ref: e.source_ref,
      is_shared: e.is_shared,
      ...(e.outlet_id ? { outlet_id: e.outlet_id } : {}),
    },
  }));
}

function requestedCorpus(filter: VectorFilter | undefined): Corpus | undefined {
  if (!filter || typeof filter !== "object") return undefined;
  if ("field" in filter && filter.field === "corpus" && "value" in filter) {
    return filter.value as Corpus;
  }
  if ("filters" in filter && Array.isArray(filter.filters)) {
    for (const child of filter.filters) {
      const found = requestedCorpus(child as VectorFilter);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Deterministic stubbed `TurnKnowledge` for `pnpm eval` so retrieval and prompt-injection
 * evals run without live Qdrant or embedding API calls.
 */
export function createStubKnowledge(
  outletId: string,
  planted?: PlantedKnowledgeChunk,
): TurnKnowledge {
  const store: Pick<KnowledgeStore, "search"> = {
    async search(query) {
      if (planted) {
        return [
          {
            id: planted.chunkId,
            score: 0.99,
            document: planted.content,
            metadata: {
              corpus: planted.corpus,
              content: planted.content,
              source_ref: planted.sourceRef,
              is_shared: planted.corpus !== "weekly_reports",
              ...(planted.corpus === "weekly_reports" ? { outlet_id: outletId } : {}),
            },
          },
        ];
      }
      const corpus = requestedCorpus(query.filter);
      const chunks = defaultChunks(outletId);
      const filtered = corpus ? chunks.filter((c) => c.metadata.corpus === corpus) : chunks;
      return filtered.slice(0, query.topK);
    },
  };
  return { store, embeddingModel: stubEmbeddingModel };
}
