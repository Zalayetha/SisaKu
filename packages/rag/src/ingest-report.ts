import type { EmbeddingModel } from "@anvia/core/embeddings";
import { vectorFilter } from "@anvia/core/vector-store";
import { chunkMarkdownBySection, makeChunkIdPrefix } from "./chunking";
import { ingestChunks, type DeletableKnowledgeStore, type IngestChunksResult } from "./ingest";
import type { KnowledgeChunk } from "./types";

const INSPECT_PAGE_SIZE = 100;

export type IngestReportOptions = {
  readonly store: DeletableKnowledgeStore;
  readonly embeddingModel: EmbeddingModel;
  /** Outlet ID that owns this weekly report (enforced as `outlet_id` with `is_shared: false`). */
  readonly outletId: string;
  /** Stable report identifier, e.g. ISO week (`2026-w11`) or week start (`2026-03-09`). */
  readonly reportId: string;
  /** Markdown contents of the weekly report. */
  readonly markdown: string;
  readonly batchSize?: number;
};

export type IngestStaticCorporaOptions = {
  readonly store: DeletableKnowledgeStore;
  readonly embeddingModel: EmbeddingModel;
  readonly chunks: readonly KnowledgeChunk[];
  readonly batchSize?: number;
};

function normalizeReportSourceRef(reportId: string): string {
  const trimmed = reportId.trim();
  if (!trimmed) {
    throw new Error("reportId must be a non-empty string");
  }
  return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
}

/**
 * Prunes stale sections belonging only to a single `(outletId, sourceRef)` report prefix,
 * leaving other weeks for the same outlet and other outlets untouched.
 */
export async function pruneStaleReportChunks(
  store: DeletableKnowledgeStore,
  outletId: string,
  sourceRef: string,
  keepIds: ReadonlySet<string>,
): Promise<number> {
  if (typeof store.inspect !== "function" || typeof store.delete !== "function") {
    return 0;
  }

  const reportPrefix = makeChunkIdPrefix("weekly_reports", sourceRef, outletId);
  const filter = vectorFilter.and(
    vectorFilter.eq("corpus", "weekly_reports"),
    vectorFilter.eq("outlet_id", outletId),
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
      if (item.id.startsWith(reportPrefix) && !keepIds.has(item.id)) {
        staleIds.push(item.id);
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }

  if (staleIds.length > 0) {
    await store.delete({ documentIds: staleIds });
  }
  return staleIds.length;
}

/**
 * Chunks, embeds, and idempotently upserts a single outlet-scoped weekly report into
 * the `weekly_reports` corpus with deterministic section chunk IDs.
 *
 * When the store supports `inspect` and `delete`, stale sections from earlier versions
 * of the same `(outletId, reportId)` report are pruned without affecting other weeks
 * or other outlets.
 */
export async function ingestReport(options: IngestReportOptions): Promise<IngestChunksResult> {
  const outletId = options.outletId.trim();
  if (!outletId) {
    throw new Error("outletId must be a non-empty string");
  }
  const sourceRef = normalizeReportSourceRef(options.reportId);

  const chunks = chunkMarkdownBySection({
    markdown: options.markdown,
    corpus: "weekly_reports",
    sourceRef,
    outletId,
  });

  const { upsertedCount } = await ingestChunks({
    store: options.store,
    embeddingModel: options.embeddingModel,
    chunks,
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    prune: false,
  });

  const keepIds = new Set(chunks.map((chunk) => chunk.id));
  const deletedCount = await pruneStaleReportChunks(options.store, outletId, sourceRef, keepIds);
  return { upsertedCount, deletedCount };
}

/**
 * Ingests all committed static corpora idempotently:
 * - Static shared corpora (`emission_factors`, `donation_rules`, `recipes`) are pruned at
 *   corpus scope so removed or renamed sections/files leave no orphans.
 * - Committed `weekly_reports` are pruned per `(outlet_id, reportFile)` prefix so edited
 *   static reports remove stale sections while dynamically generated reports indexed via
 *   `ingestReport` remain intact.
 */
export async function ingestStaticCorpora(
  options: IngestStaticCorporaOptions,
): Promise<IngestChunksResult> {
  const sharedChunks = options.chunks.filter((chunk) => chunk.corpus !== "weekly_reports");
  const reportChunks = options.chunks.filter((chunk) => chunk.corpus === "weekly_reports");

  const sharedResult = await ingestChunks({
    store: options.store,
    embeddingModel: options.embeddingModel,
    chunks: sharedChunks,
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    prune: true,
  });

  const reportResult = await ingestChunks({
    store: options.store,
    embeddingModel: options.embeddingModel,
    chunks: reportChunks,
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    prune: false,
  });

  const reportGroups = new Map<
    string,
    { outletId: string; sourceRef: string; keepIds: Set<string> }
  >();
  for (const chunk of reportChunks) {
    if (!chunk.outlet_id) continue;
    const sourceRef = chunk.source_ref.split("#")[0] ?? chunk.source_ref;
    const key = `${chunk.outlet_id}\0${sourceRef}`;
    const group = reportGroups.get(key) ?? {
      outletId: chunk.outlet_id,
      sourceRef,
      keepIds: new Set<string>(),
    };
    group.keepIds.add(chunk.id);
    reportGroups.set(key, group);
  }

  let reportDeletedCount = 0;
  for (const group of reportGroups.values()) {
    reportDeletedCount += await pruneStaleReportChunks(
      options.store,
      group.outletId,
      group.sourceRef,
      group.keepIds,
    );
  }

  return {
    upsertedCount: sharedResult.upsertedCount + reportResult.upsertedCount,
    deletedCount: sharedResult.deletedCount + reportDeletedCount,
  };
}
