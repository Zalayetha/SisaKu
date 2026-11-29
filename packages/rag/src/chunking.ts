import type { Corpus, KnowledgeChunk } from "./types";

export type ChunkMarkdownOptions = {
  readonly markdown: string;
  readonly corpus: Corpus;
  readonly sourceRef: string;
  readonly outletId?: string;
};

function slugify(heading: string): string {
  const slug = heading
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return slug || "section";
}

function makeChunkId(corpus: Corpus, sourceRef: string, sectionSlug: string, outletId?: string) {
  return outletId
    ? `${corpus}:${outletId}:${sourceRef}#${sectionSlug}`
    : `${corpus}:${sourceRef}#${sectionSlug}`;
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
