import pg from "pg";
import { createEmbeddingModel } from "../config";
import { buildOutletIdsBySlug, loadAllCorpusChunks } from "../corpora";
import { ingestStaticCorpora } from "../ingest-report";
import { createQdrantKnowledgeStore, resolveQdrantUrl } from "../store";

async function loadOutletIdsFromDatabase(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set (required to resolve outlet_id for weekly_reports)");
  }

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await client.query<{ id: string; name: string }>("SELECT id, name FROM outlets");
    return buildOutletIdsBySlug(result.rows);
  } finally {
    await client.end();
  }
}

async function main() {
  const qdrantUrl = resolveQdrantUrl(process.env);
  const embeddingModel = createEmbeddingModel(process.env);
  const handle = createQdrantKnowledgeStore({ qdrantUrl });

  try {
    // Fail fast if Qdrant or Postgres is unreachable before spending embedding API calls.
    await handle.ensure();
    const outletIdsBySlug = await loadOutletIdsFromDatabase(process.env);
    const chunks = await loadAllCorpusChunks(outletIdsBySlug);
    const { upsertedCount, deletedCount } = await ingestStaticCorpora({
      store: handle.store,
      embeddingModel,
      chunks,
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
