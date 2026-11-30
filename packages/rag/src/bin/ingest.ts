import { createEmbeddingModel } from "../config";
import { loadAllCorpusChunks } from "../corpora";
import { ingestChunks } from "../ingest";
import { createQdrantKnowledgeStore, resolveQdrantUrl } from "../store";

async function main() {
  const qdrantUrl = resolveQdrantUrl(process.env);
  const embeddingModel = createEmbeddingModel(process.env);
  const handle = createQdrantKnowledgeStore({ qdrantUrl });

  try {
    // Fail fast if Qdrant is unreachable before spending embedding API calls.
    await handle.ensure();
    const chunks = await loadAllCorpusChunks();
    const sharedChunks = chunks.filter((chunk) => chunk.corpus !== "weekly_reports");
    const reportChunks = chunks.filter((chunk) => chunk.corpus === "weekly_reports");

    // Prune stale points for static shared corpora, but do not wipe dynamically
    // generated weekly reports indexed incrementally via `ingestReport`.
    const sharedResult = await ingestChunks({
      store: handle.store,
      embeddingModel,
      chunks: sharedChunks,
      prune: true,
    });
    const reportResult = await ingestChunks({
      store: handle.store,
      embeddingModel,
      chunks: reportChunks,
      prune: false,
    });
    const upsertedCount = sharedResult.upsertedCount + reportResult.upsertedCount;
    const deletedCount = sharedResult.deletedCount + reportResult.deletedCount;
    console.log(
      `Ingested ${upsertedCount} knowledge chunks (pruned ${deletedCount} stale) into Qdrant (${qdrantUrl}).`,
    );
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`rag:ingest failed: ${message}`);
  process.exitCode = 1;
});
