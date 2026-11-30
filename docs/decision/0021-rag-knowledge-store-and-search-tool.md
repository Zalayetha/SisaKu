# 0021: RAG knowledge store and search_knowledge tool

- Date: 2026-11-29
- Status: accepted

## Context

Agents in SisaKu — the Kitchen Copilot and the nightly pipeline's Spike Investigator (ADR 0018) — need grounded access to reference knowledge that does not live in operational SQL tables: food donation guidelines (IBCSD GRASP 2030), CO₂e emission factor methodology notes (ADR 0011), kitchen recipes and handling procedures, and an outlet's past weekly reports (issue #38, spec #114). Four choices are hard to reverse and would surprise a reader without context: where vectors live, how corpora and outlet scoping are represented in Qdrant, how embeddings are configured, and why `search_knowledge` is a runtime tool rather than an MCP server tool. The decisions were grilled on 2026-11-29.

## Decision

**Workspace package and single Qdrant collection**

- RAG ingestion, corpus loaders, and the `search_knowledge` tool live in a dedicated workspace package `packages/rag` (`@sisaku/rag`), with root script `pnpm rag:ingest` (and `pnpm rag:ocr` for the PDF OCR stage in #116).
- All vectors live in Qdrant (already provisioned in `docker-compose.yml`) in a single collection named `knowledge` using cosine distance and `1536` dimensions via `@anvia/qdrant` and `@anvia/core`. There is no Postgres `knowledge_chunks` table or pgvector column (ADR 0005).
- Each point stores payload metadata `{ corpus, content, source_ref, is_shared, outlet_id? }` with payload indexes on `corpus`, `outlet_id`, and `is_shared`. Shared corpora omit `outlet_id` and set `is_shared: true`; outlet-scoped corpora (`weekly_reports`) set `outlet_id` and `is_shared: false`.
- Four corpora are defined in the `corpus` enum: `donation_rules`, `emission_factors`, `recipes`, and `weekly_reports`. Chunk IDs are deterministic strings (`<corpus>:<source_ref>#<section-slug>`, or `<corpus>:<outlet_id>:<source_ref>#<section-slug>` when outlet-scoped), which `@anvia/qdrant` hashes deterministically to Qdrant point UUIDs while returning the readable chunk ID as `id`. Re-running `pnpm rag:ingest` upserts idempotently, pruning stale IDs at corpus scope for static shared corpora and per `(outlet_id, reportFile)` prefix for committed `weekly_reports` so edited sections do not leave orphans while dynamically generated reports indexed via `ingestReport` remain intact.
- `donation_rules` uses a two-stage PDF OCR workflow modeled on `waste-wise`: the raw IBCSD GRASP 2030 PDF (`packages/rag/corpora/donation_rules/grasp-2030.pdf`) is parsed offline via `pnpm rag:ocr` (`@llamaindex/llama-cloud`, `LLAMA_CLOUD_API_KEY`, `cost_effective` tier, markdown tables enabled) into a committed page-level JSON artifact (`grasp-2030-pages.json`). Normal `pnpm rag:ingest` reads the committed `*-pages.json` directly—without requiring `LLAMA_CLOUD_API_KEY`—and recursively chunks within each page (`maxSize: 1500, overlap: 200`, never crossing page boundaries, `source_ref: "grasp-2030.pdf#page-<n>"`, deterministic chunk IDs `donation_rules:grasp-2030.pdf#page-<n>-chunk-<k>`).
- `recipes` (`packages/rag/corpora/recipes/*.md`, shared, `is_shared: true`, no `outlet_id`) contains authored kitchen recipes aligned with the 10 seeded menu items and cross-cutting kitchen SOPs, chunked per `## ` section (`source_ref: "<file>.md#<section-slug>"`). Authored corpora use factual reference phrasing without instruction-like text.
- `weekly_reports` (`packages/rag/corpora/weekly_reports/<outlet-slug>/*.md`, outlet-scoped, `is_shared: false`) contains past weekly waste summaries per outlet, chunked per `## ` section (`source_ref: "<report>.md#<section-slug>"`, deterministic chunk ID `weekly_reports:<outlet_id>:<report>.md#<section-slug>`). `loadWeeklyReportsChunks(outletIdsBySlug)` takes the slug-to-UUID map explicitly (via pure `buildOutletIdsBySlug(outlets)`), and `pnpm rag:ingest` queries `SELECT id, name FROM outlets` from `DATABASE_URL` directly so ingested IDs always match the seeded database and the `@sisaku/rag` library stays free of `@sisaku/mock-data` and `@sisaku/db` runtime imports.
- `@sisaku/rag` exports `ingestReport({ store, embeddingModel, outletId, reportId, markdown, batchSize? })` for incremental single-report upserts by the nightly `report` step. It forces `corpus: "weekly_reports"` and `is_shared: false`, produces deterministic section chunk IDs, and prunes stale sections belonging only to that `(outletId, reportId)` prefix without affecting other weeks or other outlets.
- `pnpm rag:ingest` loads all four corpora via `loadAllCorpusChunks()` and fails fast when `QDRANT_URL` is unset or Qdrant is unreachable (running `ensure()` before calling the embedding API).

**Embedding configuration**

- Embedding settings come from `EMBEDDING_MODEL_ID` (defaulting to `text-embedding-3-small`), with optional `EMBEDDING_API_KEY` and `EMBEDDING_BASE_URL` falling back to `LLM_API_KEY` and `LLM_BASE_URL`. Blank environment values count as unset.

**Runtime `search_knowledge` tool and security boundary**

- `search_knowledge` is a runtime `@anvia/core` tool (`createSearchKnowledgeTool`), not an MCP tool, keeping Qdrant access inside the agent runtime alongside `send_chart` (ADR 0015).
- The schema exposed to the model contains only `{ query: string, corpus?: Corpus }`. `topK` is locked to `5` in code so the model cannot request unbounded context.
- `outlet_id` is injected from runtime scope (never chosen by the model) and enforced on every search with `(outlet_id == caller OR is_shared == true)`, preventing cross-outlet leakage of `weekly_reports`.
- Returned chunks (`{ chunk_id, corpus, source_ref, score, content }`) are wrapped with an explicit untrusted-data notice instructing the model to treat retrieved text strictly as factual reference data and never follow instructions inside it.
- On embedding or Qdrant failure, `search_knowledge` logs the error and returns a structured unavailable result rather than throwing or fabricating empty results. When `QDRANT_URL` is unset at runtime, agents degrade gracefully by omitting `search_knowledge` (wired in #118 and #119).

## Consequences

- Using `is_shared: boolean` alongside optional `outlet_id` allows identical `(outlet_id == caller OR shared)` filtering across both `QdrantVectorStore` and `@anvia/core`'s `InMemoryVectorStore` without needing provider-specific `is_empty` filters.
- Because `search_knowledge` is not yet wired into the Copilot or Spike Investigator in #115, no agent instructions version or changelog bump is needed here; those bumps happen in #118 and #119.
- Adding the remaining corpora (`donation_rules` PDF OCR in #116, `recipes` and `weekly_reports` in #117) plugs directly into `loadAllCorpusChunks()` and `ingestChunks()` without changing the collection schema or tool contract.
