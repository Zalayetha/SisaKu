# 0022: Report step, deterministic verification, and Telegram delivery

- Date: 2026-11-30
- Status: accepted
- Extended by: [0026: Telegram HTML formatting for the morning brief and weekly report](0026-telegram-html-report-delivery.md)

## Context

The nightly pipeline (ADR 0017) completes Ingest, Analyze (ADR 0018), Forecast (ADR 0019), and Recommend (ADR 0020), then stops at a stub Report step. Managers need a morning brief on Telegram summarizing yesterday's waste, CO₂e estimate (ADR 0011), waste spikes, today's prep recommendations, degraded-step notices, and `no_waste_logged` gaps, plus proactive approval cards for prep changes above 30% (deferred in ADR 0020) and immediate Telegram alerts when a pipeline run ends `failed`. Owners need a Monday weekly report summarizing the completed Monday–Sunday week (Rupiah wasted, kg wasted, CO₂e estimate, and top 5 items to fix) that is also indexed into Qdrant's `weekly_reports` corpus (ADR 0021).

Every figure in a generated report must match the database via tools, and retries of the Report step must never double-send Telegram messages.

## Decision

### Deterministic fixed-code reports

Both the daily brief and the weekly owner report are rendered by deterministic fixed-code templates in the worker's Report step, with no extra LLM calls and no new agent instructions changelog. Narrative context reuses what Analyze and Forecast already produced (spike explanations with citations, forecast adjustment reasons, and degraded-step notices). All user-facing report copy is rendered in Bahasa Indonesia, matching existing Kitchen Copilot messages; the weekly report uses Bahasa Indonesia Markdown with `## ` headings for RAG section chunking.

CO₂e figures are always computed via `impact-mcp`'s `compute_co2e` tool, explicitly labeled as an estimate ("estimasi"), and cite `emission_factors.source` while listing any uncovered food categories.

### Runtime deterministic number verification

Before persisting a report, the Report step runs `verifyReportNumbers`, which independently re-queries Postgres and MCP tools (`kitchen-mcp` and `impact-mcp`) for the report's `(outlet_id, period_start, period_end, run_id)` and checks that:

1. Structured metrics backed by live records (`waste` totals, CO₂e estimate and uncovered food categories, each spike's business-date `waste_kg`, and every recommendation's `prep_qty`, `confidence`, `status`, and `pending_approval_count`) match the fresh DB/MCP re-query within rounding tolerance. Upstream-derived context fields (`spikes[].average_kg`/`days_counted` and `recommendations[].usual_prep_qty`/`change_pct`) are carried from validated `pipeline_job_results` outputs.
2. Every unit-anchored numerical value rendered in `body_text` / `body_markdown` (after stripping user- and LLM-authored free-text fields such as outlet name, item names, explanations, and reasons) matches the verified structured metrics.

Passing verification records `verified_at` on the `reports` row; any mismatch fails the Report step rather than persisting or delivering an unverified report.

### Persistence and idempotency

- `reports` stores each verified report (`run_id`, `outlet_id`, `kind` in `daily_brief | weekly_report`, `business_date`, `period_start`, `period_end`, `body_markdown`, `body_text`, `structured_data`, `verified_at`, `rag_ingested_at`, `created_at`) with a unique constraint on `(run_id, kind)` so retried Report step attempts replace cleanly inside `onSave`.
- `report_deliveries` (added in the delivery slice) tracks per-recipient delivery state with a unique constraint on `(report_id, recipient_user_id)` so retried delivery jobs skip already-`sent` recipients and never double-send. A recipient's row transitions to `sent` once the brief and any associated approval cards have been sent; if a transient error interrupts mid-fanout for a single recipient, retrying that recipient is at-least-once (safe because approval taps are idempotent per ADR 0020).

### Weekly report window and RAG ingestion

The Sunday 22:00 pipeline run (`business_date` = Sunday in the outlet's timezone) generates both Monday's daily brief and the weekly owner report covering the completed Monday–Sunday 7-day ISO week (`business_date - 6 days` through `business_date`). After persistence, the Report step ingests the weekly report into Qdrant's `weekly_reports` corpus via `@sisaku/rag`'s `ingestReport` using the ISO week ID (e.g. `2026-w48`), gracefully skipping if `QDRANT_URL` is unset and logging a warning without failing the step if Qdrant errors.

### Separate Telegram delivery and failed-run alerts

- The Report step only writes reports and never sends Telegram messages. Once it succeeds, the worker enqueues a separate BullMQ delivery job using `@anvia/telegram` and `sendChannelMessage()` from `@anvia/channel`.
- Scheduled runs delay delivery until 06:00 outlet local time (`outlets.timezone`) on the morning after `business_date`; manual runs or catch-up runs finishing at or after 06:00 deliver immediately.
- Daily briefs and proactive approval cards (for `pending` recommendations >30%, sharing `renderApprovalCard` via `@sisaku/shared`) go to outlet `manager`s with a `telegram_user_id`. Weekly reports go strictly to outlet `owner`s with a `telegram_user_id` (no fallback to `manager`).
- When a pipeline run transitions to `failed`, a separate non-delayed alert job immediately notifies outlet `manager`s on Telegram with outlet name, business date, failed step, and a safe high-level summary (no stack traces).
- Missing `TELEGRAM_BOT_TOKEN` or missing recipient `telegram_user_id` skips delivery gracefully with a warning log.

## Consequences

- Zero extra LLM cost, latency, or hallucination risk in report generation; every report figure is verified against live DB/MCP queries before persistence.
- Retrying the Report step or the delivery job never double-sends Telegram messages.
- Scheduled Sunday 22:00 runs align cleanly with Monday 06:00 delivery of both the daily brief and the completed Monday–Sunday weekly owner report.
- Future web dashboard or API endpoints can read directly from `reports` and `report_deliveries`.
