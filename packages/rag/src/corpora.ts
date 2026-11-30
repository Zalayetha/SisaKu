import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateMockData } from "@sisaku/mock-data";
import { chunkMarkdownBySection, chunkPages, slugify } from "./chunking";
import type { Corpus, KnowledgeChunk, OcrPage } from "./types";

const DEFAULT_CORPORA_DIR = fileURLToPath(new URL("../corpora", import.meta.url));

/**
 * Resolves deterministic mock outlet IDs keyed by outlet directory slug
 * (e.g. `warung-rina`, `rumah-makan-sari-minang`) from `@sisaku/mock-data`,
 * avoiding hardcoded UUIDs.
 */
export function resolveMockOutletIdsBySlug(): Record<string, string> {
  const { outlets } = generateMockData({ days: 1 });
  const map: Record<string, string> = {};
  for (const outlet of outlets) {
    map[slugify(outlet.name)] = outlet.id;
  }
  return map;
}

async function loadMarkdownDirectory(
  dir: string,
  corpus: Corpus,
  outletId?: string,
): Promise<KnowledgeChunk[]> {
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".md")).sort();
  const chunks: KnowledgeChunk[] = [];
  for (const filename of entries) {
    const markdown = await readFile(path.join(dir, filename), "utf8");
    chunks.push(
      ...chunkMarkdownBySection({
        markdown,
        corpus,
        sourceRef: filename,
        ...(outletId !== undefined ? { outletId } : {}),
      }),
    );
  }
  return chunks;
}

/**
 * Loads and chunks the authored `emission_factors` Markdown corpus from disk.
 */
export async function loadEmissionFactorsChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
): Promise<KnowledgeChunk[]> {
  return loadMarkdownDirectory(path.join(corporaDir, "emission_factors"), "emission_factors");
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
 * Loads and chunks the authored `recipes` and kitchen SOP Markdown corpus from disk.
 * Shared across all outlets (`outlet_id` omitted).
 */
export async function loadRecipesChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
): Promise<KnowledgeChunk[]> {
  return loadMarkdownDirectory(path.join(corporaDir, "recipes"), "recipes");
}

/**
 * Loads and chunks the authored `weekly_reports` Markdown corpus from disk,
 * attaching each outlet's resolved `outlet_id` from `outletIdsBySlug`
 * (defaults to deterministic mock outlet IDs from `@sisaku/mock-data`).
 */
export async function loadWeeklyReportsChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
  outletIdsBySlug: Readonly<Record<string, string>> = resolveMockOutletIdsBySlug(),
): Promise<KnowledgeChunk[]> {
  const dir = path.join(corporaDir, "weekly_reports");
  const dirents = await readdir(dir, { withFileTypes: true });
  const outletSlugs = dirents
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const chunks: KnowledgeChunk[] = [];
  for (const slug of outletSlugs) {
    const outletId = outletIdsBySlug[slug];
    if (!outletId) {
      throw new Error(`No outlet_id resolved for weekly_reports outlet directory "${slug}"`);
    }
    chunks.push(...(await loadMarkdownDirectory(path.join(dir, slug), "weekly_reports", outletId)));
  }
  return chunks;
}

/**
 * Loads all committed RAG corpora ready for ingestion into Qdrant.
 */
export async function loadAllCorpusChunks(
  corporaDir: string = DEFAULT_CORPORA_DIR,
  outletIdsBySlug?: Readonly<Record<string, string>>,
): Promise<KnowledgeChunk[]> {
  const [emissionFactors, donationRules, recipes, weeklyReports] = await Promise.all([
    loadEmissionFactorsChunks(corporaDir),
    loadDonationRulesChunks(corporaDir),
    loadRecipesChunks(corporaDir),
    loadWeeklyReportsChunks(corporaDir, outletIdsBySlug),
  ]);
  return [...emissionFactors, ...donationRules, ...recipes, ...weeklyReports];
}
