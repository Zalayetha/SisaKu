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
    const { upsertedCount, deletedCount } = await ingestChunks({
      store: handle.store,
      embeddingModel,
      chunks,
      prune: true,
    });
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
