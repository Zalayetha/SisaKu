import { chunkTextDocuments } from "@anvia/core/documents";
import type { Corpus, KnowledgeChunk, OcrPage } from "./types";

export const DEFAULT_PAGE_CHUNK_MAX_SIZE = 1500;
export const DEFAULT_PAGE_CHUNK_OVERLAP = 200;

export type ChunkMarkdownOptions = {
  readonly markdown: string;
  readonly corpus: Corpus;
  readonly sourceRef: string;
  readonly outletId?: string;
};

export type ChunkPagesOptions = {
  readonly pages: readonly OcrPage[];
  readonly corpus: Corpus;
  readonly sourceRef: string;
  readonly maxSize?: number;
  readonly overlap?: number;
  readonly outletId?: string;
};

export function slugify(heading: string): string {
  const slug = heading
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return slug || "section";
}

export function makeChunkIdPrefix(corpus: Corpus, sourceRef: string, outletId?: string): string {
  return outletId ? `${corpus}:${outletId}:${sourceRef}#` : `${corpus}:${sourceRef}#`;
}

function makeChunkId(corpus: Corpus, sourceRef: string, sectionSlug: string, outletId?: string) {
  return `${makeChunkIdPrefix(corpus, sourceRef, outletId)}${sectionSlug}`;
}

/**
 * Splits a Markdown document into one chunk per `## ` heading section.
 * Any non-empty preamble before the first `## ` heading is kept as an `overview` chunk.
 * Chunk IDs are deterministic so re-running ingestion upserts idempotently.
 */
export function chunkMarkdownBySection(options: ChunkMarkdownOptions): KnowledgeChunk[] {
  const { markdown, corpus, sourceRef, outletId } = options;
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");

  const rawSections: { slug: string; lines: string[] }[] = [];
  let current: { slug: string; lines: string[] } = { slug: "overview", lines: [] };

  for (const line of lines) {
    const match = /^##\s+(.+)$/.exec(line);
    if (match) {
      if (current.lines.some((l) => l.trim().length > 0)) {
        rawSections.push(current);
      }
      current = { slug: slugify(match[1] ?? ""), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((l) => l.trim().length > 0)) {
    rawSections.push(current);
  }

  const counts = new Map<string, number>();
  return rawSections.map((section) => {
    const seen = (counts.get(section.slug) ?? 0) + 1;
    counts.set(section.slug, seen);
    const uniqueSlug = seen === 1 ? section.slug : `${section.slug}-${seen}`;
    const content = section.lines.join("\n").trim();
    const sectionRef = `${sourceRef}#${uniqueSlug}`;
    const id = makeChunkId(corpus, sourceRef, uniqueSlug, outletId);
    return {
      id,
      corpus,
      content,
      source_ref: sectionRef,
      ...(outletId !== undefined ? { outlet_id: outletId } : {}),
    };
  });
}

/**
 * Recursively chunks OCR page text within each page (never crossing page boundaries),
 * preserving `<sourceRef>#page-<n>` in `source_ref` and deterministic chunk IDs.
 */
export function chunkPages(options: ChunkPagesOptions): KnowledgeChunk[] {
  const { pages, corpus, sourceRef, outletId } = options;
  const maxSize = options.maxSize ?? DEFAULT_PAGE_CHUNK_MAX_SIZE;
  const overlap = options.overlap ?? DEFAULT_PAGE_CHUNK_OVERLAP;

  const chunks: KnowledgeChunk[] = [];
  for (const page of pages) {
    const trimmed = page.text.trim();
    if (!trimmed) continue;

    const pieces = chunkTextDocuments({
      documents: [{ id: `page-${page.page}`, text: trimmed }],
      chunking: {
        strategy: "recursive",
        maxSize,
        overlap,
        separators: ["\n\n", "\n", ". ", " "],
      },
    });

    const pageRef = `${sourceRef}#page-${page.page}`;
    pieces.forEach((piece, index) => {
      const content = piece.text.trim();
      if (!content) return;
      const id = makeChunkId(corpus, sourceRef, `page-${page.page}-chunk-${index + 1}`, outletId);
      chunks.push({
        id,
        corpus,
        content,
        source_ref: pageRef,
        ...(outletId !== undefined ? { outlet_id: outletId } : {}),
      });
    });
  }
  return chunks;
}
