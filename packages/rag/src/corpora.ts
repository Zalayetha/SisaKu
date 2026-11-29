import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chunkMarkdownBySection, chunkPages } from "./chunking";
import type { OcrPage } from "./ocr";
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
 * Loads and recursively chunks committed `*-pages.json` OCR artifacts for `donation_rules`.
 * Does not call LlamaCloud or require `LLAMA_CLOUD_API_KEY`.
 */
export async function loadDonationRulesChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
): Promise<KnowledgeChunk[]> {
  const dir = path.join(corporaDir, "donation_rules");
  const entries = (await readdir(dir)).filter((name) => name.endsWith("-pages.json")).sort();
  const chunks: KnowledgeChunk[] = [];
  for (const filename of entries) {
    const raw = await readFile(path.join(dir, filename), "utf8");
    const pages = JSON.parse(raw) as OcrPage[];
    const sourceRef = filename.replace(/-pages\.json$/i, ".pdf");
    chunks.push(
      ...chunkPages({
        pages,
        corpus: "donation_rules",
        sourceRef,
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
  const [emissionFactors, donationRules] = await Promise.all([
    loadEmissionFactorsChunks(corporaDir),
    loadDonationRulesChunks(corporaDir),
  ]);
  return [...emissionFactors, ...donationRules];
}
