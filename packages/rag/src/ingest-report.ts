import type { EmbeddingModel } from "@anvia/core/embeddings";
import { vectorFilter } from "@anvia/core/vector-store";
import { chunkMarkdownBySection, makeChunkIdPrefix } from "./chunking";
import { ingestChunks, type DeletableKnowledgeStore, type IngestChunksResult } from "./ingest";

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

function normalizeReportSourceRef(reportId: string): string {
  const trimmed = reportId.trim();
  if (!trimmed) {
    throw new Error("reportId must be a non-empty string");
  }
  return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
}

async function pruneStaleReportChunks(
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
