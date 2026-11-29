import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chunkMarkdownBySection } from "./chunking";
import type { KnowledgeChunk } from "./types";

const DEFAULT_CORPORA_DIR = fileURLToPath(new URL("../corpora", import.meta.url));

/**
 * Loads and chunks the authored `emission_factors` Markdown corpus from disk.
 */
export async function loadEmissionFactorsChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
): Promise<KnowledgeChunk[]> {
  const dir = path.join(corporaDir, "emission_factors");
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".md")).sort();
  const chunks: KnowledgeChunk[] = [];
  for (const filename of entries) {
    const markdown = await readFile(path.join(dir, filename), "utf8");
    chunks.push(
      ...chunkMarkdownBySection({
        markdown,
        corpus: "emission_factors",
        sourceRef: filename,
      }),
    );
  }
  return chunks;
}

/**
 * Loads all committed RAG corpora ready for ingestion into Qdrant.
 */
export async function loadAllCorpusChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
): Promise<KnowledgeChunk[]> {
  return loadEmissionFactorsChunks(corporaDir);
}
