# 0023: Report faithfulness eval and claim judge

- Date: 2026-12-01
- Status: accepted

## Context

#64 asks that every number in a daily brief or weekly report come from the data (100%), and that at least 90% of its claims be supported by it, with an LLM judge for claims, calibrated against hand-labelled reports. It was written when an LLM was expected to write the reports. Since ADR 0022 they are fixed-code templates, and `verifyReportNumbers` already checks every templated number against fresh database and MCP reads before a report is saved.

What a report carries without any check is the text two agents write, pasted in verbatim: the spike investigator's evidence (ADR 0018, "Penjelasan") and the forecast adjustor's reasons (ADR 0019, "Alasan"). `verifyReportNumbers` strips both before it scans for numbers. The evidence carries numbers, and the investigator's rule 4 says each must come from a tool result, but nothing measured it. The scope was agreed with the maintainer on 2026-12-01.

## Decision

**What is checked**

- `pnpm eval` gains a `report-faithfulness` dataset (`apps/copilot/evals/faithfulness-eval.ts`). Each case regenerates one piece of report text from the seeded mock data on the throwaway database (ADR 0016): 10 waste spikes that `findSpikes` flags (chosen to vary: before Ramadan, Ramadan desserts, Eid leftovers, perishables, late single items) run through `investigateSpike`, and the 10 held-out calendar outlet-days run through `forecastFor` (#63), whose stored reasons are checked once each.
- The data a text must keep to is what its writer saw: the writer model is wrapped, and the sources are its last request's prompt and every tool result. Its instructions are shown to the judge too (the forecast adjustor's demand guidance is there), but are no source of numbers: rule numbers and call limits would excuse invented small numbers. Nothing is captured from production.
- A case where the model wrote no text (an unexplained spike, or no adjustment that day) has nothing to check, and passes without a judge call; an answer that failed to parse looks the same, so these cases are listed in the summary and the JSON (`no_text`).
- The templated report around the text is not regenerated: `verifyReportNumbers` enforces it at runtime and has its own tests.
- Like the pipeline's step retries, a writer that fails gets up to `STEP_ATTEMPTS` tries; only one that never answers makes its case invalid. A forecast case's sources also hold the quantities its own adjustment set, which a reason may quote.
- The investigator runs without `search_knowledge` (no Qdrant in the eval), so evidence built on retrieved knowledge, citing `chunk_id` and `source_ref`, is not exercised.

**Numbers, by code, 100% of cases**

- `unmatchedNumbers` (`report-numbers.ts`) reads each quantity in the text, including one right after a letter, sign or comma (`Rp15,000`, `-30%`, `x2`, every number of a list; a decimal comma reads as two numbers rather than skipping one; thousands commas and `%` understood; dates, uuids and cited `chunk_id`/`source_ref` ignored, and "May" only when capitalised) and looks for it among the numbers in the sources: within half a unit of the precision written, sign ignored ("fell 30%" for -30); a percentage may also match a share times 100. A number the writer computed itself (a ratio, a difference) is unmatched, as the investigator's rule 4 asks. A case with any unmatched number fails, and the bar is every case.

**Claims, by an LLM judge, 90% of all claims**

- The judge is Anvia's `llmJudge` with our own instructions (`claim-judge.ts`), not `faithfulness`, whose prompt lives inside Anvia: ours is versioned (`CLAIM_JUDGE_VERSION`) and fingerprinted over its instructions and prompt template, both are recorded with every result, and a test pins the fingerprint to the version, so an edit without a bump fails. The judge is an eval's prompt, not one of the pipeline's agents, so it keeps this pin and the calibration rerun below instead of a changelog in `packages/agents`. It splits the text into atomic claims and marks each supported or not by the sources, with a reason; background rules the prompt states (the adjustor's "How demand moves") count as data, hedging does not make a claim supported. The score is supported claims over all claims across the run; a case passes when all its claims are supported.
- The judge is the production model (`LLM_MODEL_ID`), the maintainer's choice on 2026-12-01: simpler than a second model, at the risk of it grading its own model's text. The judge's model id is recorded beside the writer's.

**Calibration before trust**

- `judge-calibration` runs the judge over 10 hand-labelled texts (`calibration-cases.ts`): 5 faithful, 5 with one planted problem each (an invented number, a wrong comparison, an invented cause, invented weather, a contradicted direction), shaped like the agents' real prompts and tool results. The judge must agree with the human label on at least 90% of texts. Labels were drafted by Claude Code and are trusted once the maintainer confirms them (`confirmed` in that file); until then both the calibration and the faithfulness summaries call the judge's score provisional, and the faithfulness JSON records `labels_confirmed`.
- A change to the judge's instructions or prompt bumps `CLAIM_JUDGE_VERSION`, and calibration is run again before its claim score is trusted.

**Running and results**

- Both datasets run once per `pnpm eval` (`--repeat` and `--case` are for Copilot cases) and can be picked with `--dataset report-faithfulness` and `--dataset judge-calibration`. Below a bar, or with an invalid case (a writer that never answered), the run exits 1; a setup error exits 2 after the JSON is written.
- The JSON result gains `faithfulness` (writer and judge models, the judge's version and fingerprint, each writer's instructions version, both tallies, and every case's text, sources, unmatched numbers and judged claims) and `calibration` (agreement and every disagreement). With Lens, every case's `numbers` and `claims` scores, and each calibration text's `agrees` score, are sent as eval scores; writer runs are traced under `sisaku-copilot-eval` as for #63.

**First run (2026-12-01, gpt-6-luna, commit e53243f)**

- Calibration agreed on 9/10 texts; claims were 56/57 supported (98%); numbers passed in 17/20 cases. One number failure was the eval's (a date written "Feb 23" read as 23; month-name dates are now ignored), and the calibration disagreement was a spike text whose cause the judge could not check without the investigator's definition of a sales drop, which the spike calibration cases now carry as in the eval.
- The other two were the investigator computing its own numbers ("average 41.5, about 45% fewer"; "usual-day average 113"). Its rule 4 now forbids computing any number and says to quote the numbers instead (instructions 2026-12-01.1).
- The second run (commit ddf6481) passed: numbers 20/20, claims 50/51. But calibration fell to 7/10: once the spike calibration texts carried the investigator's instructions, the judge applied its writing rules instead of checking truth (it refused 3.2 for 3.24 because rule 4 says to quote numbers as written, and "most was left over" from 30 prepped and 12 sold). Judge instructions 2026-12-01.2 say to use an agent's instructions only for definitions and background, to judge truth to the data, and that rounding and the simple arithmetic a claim implies are plain reading. The third disagreement was a fair catch of the case itself ("the data does not explain the spike" with no waste-by-cause result to rule out spoilage), which now has one.
- The third run (commit 63b09e1, judge 2026-12-01.2, investigator 2026-12-01.1, adjustor 2026-12-01.3) passed all three bars: calibration 10/10, numbers 20/20, claims 58/59 (98%). The explanations quote and compare numbers instead of computing them; the one unsupported claim called 65 sold against 73 a sales drop, below the investigator's own one-fifth rule. The two Nyepi forecast cases had no text, as the adjustor rightly left that day unchanged.
- That 10/10 predates commit ef41d25, which changed every calibration case's inputs: each is now led by its writer's instructions, and the reason cases no longer copy the demand guidance into the prompt. The second run showed that adding writer instructions can move agreement (9/10 to 7/10), so calibration must be run again on the current cases before the claim score is trusted.
- The fourth run (commit ef41d25, the reshaped cases, judge 2026-12-01.2) agreed on 10/10, with numbers 20/20 and claims 55/56 (98%). The maintainer confirmed the 10 calibration labels the same day, so the claim score is trusted from then on (`confirmed` in `calibration-cases.ts`). A label changed or added later is unconfirmed until reviewed again, and a judge change still needs a calibration rerun.
- The fifth run (commit 2cbfcc7, #141: investigator 2026-12-01.2 and adjustor 2026-12-01.4 write in Bahasa Indonesia, and the number check skips Indonesian month names) passed: numbers 20/20, claims 64/65 (98%), calibration 9/10. Every explanation was in Indonesian with ISO dates and no cause codes. The calibration miss was `spike-over-prep-faithful`, an unchanged English text the judge has refused before ("most was left over"), so it is judge noise, not the language change. The adjustor's reasons in that run were one copied example sentence; 2026-12-01.5 removed it and was checked by the forecast eval only.

## Consequences

- The model-written parts of a report are measured for the first time, and the investigator's rule 4 has a check.
- Each run costs up to about 70 model calls (10 investigations of up to 6 requests, 10 adjustor calls, 20 judge calls, 10 calibration calls); runs vary, so a single result is noisy.
- The judge grades text written by its own model; if calibration or results suggest bias, a separate judge model is a small change (the judge is passed in).
- The faithfulness eval does not run the Report step; a template change is covered by `verifyReportNumbers` and the report tests, not by this eval.
- Like ADR 0022's verification, the number check reads digits only: a quantity written in words ("twice the average") passes it, and is left to the judge.
