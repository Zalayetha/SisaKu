# Forecast adjustor instructions changelog

Every change to the forecast adjustor's instructions (`src/forecast-adjustor.ts`), or to its
prompt, bumps `FORECAST_ADJUSTOR_INSTRUCTIONS_VERSION` and adds an entry here, newest first. It is
apart from the Copilot's and spike investigator's versions and changelogs (ADR 0019): each agent
changes for different reasons and is judged by different evals. Each forecast adjustment's Lens
trace records the version.

Each entry gives: date, issue, the fingerprint of the instructions text, what was added, changed
or removed, why, and the eval it should move. A test checks that the newest entry's version equals
the constant and that its fingerprint (the first 16 hex characters of the SHA-256 of
`FORECAST_ADJUSTOR_INSTRUCTIONS`) matches the current text, so an edit without a new version fails;
the failure message prints the new fingerprint. The prompt is not fingerprinted: bump the version
for prompt changes by hand.

## 2026-12-01.5

- Date: 2026-12-01
- Issue: none (PR #141)
- Fingerprint: `63d800337f952c05`
- Changed, rule 2: removed the example reason `(for example "Lebaran: banyak pelanggan mudik,
  permintaan turun.")` and added "Write it for that item and that day; never reuse a fixed
  sentence."
- Why: the forecast eval of 2026-12-01.4 (commit 2cbfcc7, gpt-6-luna) returned the example word
  for word as the reason for all 72 adjusted item-days, so the brief repeated one canned line. The
  example says only that demand falls; that run cut every Warung Rina item to the 30% floor on
  2026-03-23, the last Eid day, when sales were close to baseline (Ayam Goreng 11.8 against 39
  sold), the one failed case. Overall it scored 29.0% MAPE, 23.0% better than last week, against
  27.3% and 27.6% with 2026-12-01.2. One run cannot tell the example from noise; this rerun does.
- Eval to move: forecast (`pnpm eval --dataset forecast`): back toward 27.3% MAPE and 28/28
  cases, with reasons that differ by item and day.
- Result (commit 32a42c9): 27.3% MAPE, 27.6% better than last week, 28/28 cases; Warung Rina
  2026-03-23 at 37.5% against 57.3%; every adjusted item-day has its own reason.

## 2026-12-01.4

- Date: 2026-12-01
- Issue: none (brief language cleanup before the demo)
- Fingerprint: `6520eda11c2f2967`
- Changed, rule 2: the reason is "a short, clear reason in Bahasa Indonesia referencing the
  calendar event or weather, with no English words (for example "Lebaran: banyak pelanggan mudik,
  permintaan turun.")" (was "a short, clear English reason").
- Changed, rule 5: the JSON shape's reason is "<short reason in Bahasa Indonesia>".
- Why: the reason is shown verbatim in the Bahasa Indonesia morning brief and approval cards, so
  English reasons mixed two languages in one message.
- Eval to move: forecast (`pnpm eval --dataset forecast`) should hold at 27.3% MAPE, 27.6% better
  than last week, 28/28 cases (only the reason's language changed); report-faithfulness reason
  cases should hold too.

## 2026-12-01.3

- Date: 2026-12-01
- Issue: #63 (review of PR #136)
- Fingerprint: `c6ec9969f645a0e1`
- Changed: a cut below 30% of the baseline is now raised to 30% (it was dropped, keeping the
  baseline), and the Nyepi line no longer says that outlets in Bali close: it says only that
  Nyepi is an ordinary public holiday outside Bali.
- Why: dropping a cut just below 30% put the forecast back at 100% of the baseline, further from
  what the model meant than the floor. And the old Nyepi line invited a cut to zero for a Bali
  outlet that the floor then refused: the pipeline has no notion of a closed outlet, and the
  prompt does not give the outlet's location.
- Eval to move: forecast (`pnpm eval --dataset forecast`): no change expected on the mock data
  (no outlet is in Bali, and 2026-12-01.2 on gpt-6-luna made no cut below 30%); it should stay
  above the 15% bar.

## 2026-12-01.2

- Date: 2026-12-01
- Issue: #63
- Fingerprint: `0eb09c8ed98dcac7`
- Added: Nyepi closes only outlets in Bali and is an ordinary holiday elsewhere; never cut an item
  below 30% of its baseline (the Forecast step drops such a cut in code, `MIN_ADJUSTED_SHARE`).
- Why: the forecast eval on 2026-12-01.1 (gpt-5.6-luna, commit a7efb28) passed, 22.2% better than
  last week (MAPE 29.3% against 37.7%; 35.2% against the baseline's 46.7% on the adjusted
  item-days), but forecast 0 for all 9 items at Rumah Makan Sari Minang (Bandung) on Nyepi,
  19 March, when 195 portions sold. Recommend would have advised cooking nothing.
- Eval to move: forecast (`pnpm eval --dataset forecast`): no outlet-day forecast near zero, and
  the 15% bar still met.

## 2026-12-01.1

- Date: 2026-12-01
- Issue: #63
- Fingerprint: `e28aeed51bfbbdf2`
- Added: what the baseline is (the same weekday over the last 4 weeks, so a baseline taken in
  Ramadan already reflects Ramadan), and how demand moves in Indonesia: over Eid al-Fitr, mudik
  empties city outlets, so demand falls for every item and is never raised; in Ramadan, daytime
  meals sell less and takjil desserts and drinks more; other holidays change little.
- Why: the first forecast eval (2026-12-01, instructions 2026-11-28.1, gpt-5.6-luna) raised demand
  in 28 of its 37 Eid adjustments ("Eid al-Fitr gatherings may increase demand…"), and raised
  takjil desserts on the last day of Ramadan although the baseline was all Ramadan days. On the 90
  item-days it adjusted, MAPE went from 46.7% (baseline) to 55.9%; overall the forecast was 2.7%
  better than "same weekday last week" against a 15% bar. The Forecast step also now drops any Eid
  increase in code (`DEMAND_FALLS_ON`), so this rule is backed by a guard.
- Eval to move: forecast (`pnpm eval --dataset forecast`): MAPE on the LLM days below the
  statistical baseline's, and overall at least 15% better than last week.

## 2026-11-28.1

- Date: 2026-11-28
- Issue: #102 (ADR 0019)
- Fingerprint: `6c951bddf551f50f`
- Added: the first instructions. The adjustor adjusts tomorrow's baseline portion counts for an
  outlet in a single batch call when Indonesian calendar events (holidays or Ramadan) or
  significant rain are expected; it omits unchanged items, requires a short English reason for every
  adjusted item, forbids negative quantities or unknown/duplicate item IDs, rounds to 1 decimal
  place, and answers with a JSON object only.
- Why: Forecast adjusts deterministic weekday baselines for calendar and rain context (#36, #99,
  #102).
- Eval to move: none yet. Forecast accuracy against held-out mock sales (MAPE eval) is follow-up
  work (#63).
