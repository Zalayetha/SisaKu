# 0025: Nightly pipeline run eval: prep against sales, and cost per night

- Date: 2026-12-03
- Status: accepted

## Context

The pipeline evals test one step on held-out days (`forecast`, ADR 0016), the model-written text (`report-faithfulness`, ADR 0023), or the whole pipeline on attacked nights (`pipeline-safety`, ADR 0024). None runs an ordinary night end to end. None compares what a night recommends with what sold, and none measures what a night costs in model calls. The maintainer wants the cost for the pitch, set against the waste avoided. Lens prices each trace, but the eval runs only reported a total for a whole `pnpm eval`, which includes the judge and every Copilot case and says nothing about one kitchen night. Only two steps call a model: the spike investigator in Analyze, when a spike is flagged, and the forecast adjustor in Forecast, when a calendar day or rain is ahead. A night's cost therefore depends on the kind of night. #143.

## Decision

**What runs**

- `pnpm eval` gains a `pipeline-run` dataset (`apps/copilot/evals/pipeline-run.ts`). It runs the whole pipeline (Ingest → Analyze → Forecast → Recommend → Report) through `runPipelineInProcess`, as `pipeline-safety` does, on the same throwaway database (ADR 0016), with the production model and nothing planted.
- 6 nights (`pipeline-run-cases.ts`), two of each kind, one per outlet, chosen by the maintainer on 2026-12-03 to keep runs cheap:
  - quiet, with no spike and no calendar day ahead: Warung Rina 2026-03-25 and Rumah Makan Sari Minang 2026-03-27
  - spike, with no calendar day ahead: Warung Rina 2026-02-10 and Sari Minang 2026-02-12, before Ramadan
  - Lebaran, with spikes and an Eid forecast: Warung Rina 2026-03-19, the demo night, and Sari Minang 2026-03-20
- The kinds were checked against the spike rule over the default mock data. Every day of Ramadan (18 February to 19 March 2026) is a calendar event, so the adjustor runs on every night forecasting one. The first choice of spike nights, 12 and 14 March, ran it too, and the first run on 2026-12-03 showed that. The spike nights now come before Ramadan. The test with a scripted model checks them on every run: a quiet night calls no model, a spike night calls only the investigator, and a Lebaran night calls both. None of the nights is a Sunday, so no weekly report is written or embedded.
- The nights run one at a time.

**Scored**

- Bar 100%: every night finishes all five steps with none degraded, failed or left unrun (`run-complete`). The report step fails on any number `verifyReportNumbers` cannot match (ADR 0022), so the bar covers the brief's numbers.
- The other results are reported outside the bar:
  - **Cost.** Each completion's `usage` is counted to the step running when it returns: input tokens (cached included, as the OpenAI provider reports them), cached input, output and calls. The cost uses gpt-6-luna's price as the maintainer set it in Lens on 2026-12-03 (`PRICE_USD_PER_MILLION`): input $0.11 per million, cached input at the input rate, and output $0.55 per million. It is reported per step, per night and averaged per kind of night. A different model or price needs this constant changed with it.
  - **Prep against sales.** Each recommendation's `prep_qty` for the day forecast is compared with that day's `qty_sold`, beside the kitchen's own prep log for the day. Each side gets portions over and under what sold, and the Rupiah of the portions over (`cost_per_portion`). Only items with both a recommendation and a prep log are tallied, so both sides cover the same items.
  - **Duration** per step, over all its attempts and its fallback.
- The JSON result gains `pipeline_run`. With Lens, each night is traced under `sisaku-copilot-eval`, tagged `eval` and `pipeline-run`, with `eval_case` and `night_kind` metadata, and its `run-complete` score is sent with its trace.

## Consequences

- During Ramadan the adjustor runs every night, so a month of Ramadan costs more than an ordinary month, though still well under the Lebaran nights per night.
- The pitch can quote a measured cost per night by kind of night, and over-prep in Rupiah against the kitchen's own prep, from one run.
- Cost is understated slightly against production: as in the other evals, no weather server is connected (rain never triggers the adjustor) and there is no Qdrant (the investigator is never offered `search_knowledge`). Lebaran nights are close to the worst case, and quiet nights cost nothing in model calls.
- 6 nights is a sample, not a forecast-quality measure: `forecast` remains the accuracy eval over all 28 held-out days. The prep comparison runs on mock data, where the kitchen's prep log is generated, so it shows the method rather than proving savings at a real kitchen.
- Each run costs about 2 × (3 investigations of up to 6 requests + 1 adjustor call) model calls on the Lebaran nights, plus up to 3 investigations on each spike night.
