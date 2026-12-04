# 0026: Telegram HTML formatting for the morning brief and weekly report

- Date: 2026-12-03
- Status: accepted

## Context

ADR 0022 delivers the morning brief and the weekly owner report to Telegram as `body_text`, plain
text. Every line has the same weight, so sections blur together on a phone, and some lines are
dense: the weekly top 5 packs cost, weight, CO₂e estimate and primary cause into one
`|`-separated row. `body_markdown` exists only for RAG; Telegram never sees it.

`@anvia/telegram` 0.3.3, which the worker sends through, never sets Telegram's `parse_mode`, so it
cannot send formatted text, and it is not ours to change. Telegram also caps one message at 4096
characters. The library's own splitter cuts at a character count, which would split a formatting
tag across two messages and make Telegram reject both.

## Decision

This extends ADR 0022; nothing there is replaced.

- **Telegram HTML.** The Report step renders a third body, `body_html`, using `parse_mode: "HTML"`
  rather than MarkdownV2: HTML needs only `&`, `<` and `>` escaped, while MarkdownV2 escapes about
  18 characters that item names and LLM-written reasons can contain. Every free-text value (outlet
  and item names, spike explanations, recommendation reasons, notices, emission sources) is
  escaped.
- **Layout.** A bold title and an italic date line; an emoji and bold heading per section (⚠️ notices,
  🗑️ waste, 📈 spikes, 🍳 prep recommendations; 🎯 top 5 and 🔁 recurring causes in the weekly
  report); key figures in bold; each spike, recommendation or top-5 item as a short block with its
  explanation or reason in italics underneath; a quiet italic footer for emission sources and the
  CO₂e estimate note. No `<pre>` tables, which wrap badly on phones. Copy stays in Bahasa Indonesia.
  Labels are shorter than in `body_text` because the section heading already gives the period:
  "Biaya" for "Total biaya", "Berat" for "Total berat", "CO₂e … (estimasi)" for "Estimasi CO₂e … (estimasi)",
  "🗑️ Waste Kemarin" for "Ringkasan Waste Kemarin", and the explanation or reason on its own line
  without a "Penjelasan:" or "Alasan:" prefix.
- **Whole-section parts.** `reports.body_html` is a `text[]` of messages. The renderer packs the
  header and whole sections, in order, into parts of at most 4096 characters. A section too long for
  one message is split between its items, repeating its heading; no part ever ends inside a tag.
  A spike explanation or recommendation reason longer than 1000 characters is cut at a word and
  ends with "…" in `body_html` only, so no single item can outgrow a message. `body_text` keeps it
  whole.
- **Verified before persistence.** `verifyReportNumbers` checks the HTML parts as the plain text
  Telegram shows (tags removed, entities decoded), with the same free-text stripping as
  `body_text` (clipped free text included). A mismatch fails the Report step, so ADR 0022's rule
  that only verified text is delivered still holds.
- **Direct Bot API for formatted messages.** The `TelegramSender` sends a message marked `html`
  with the Bot API's `sendMessage` and `parse_mode: "HTML"`, waiting out a `429` for Telegram's
  `retry_after` up to three times as `@anvia/telegram` does, with a 30-second timeout per call. An
  HTML message carries no buttons. Approval cards and failed-run alerts keep going through
  `@anvia/telegram`, unformatted.
- **Delivery.** The delivery job sends each `body_html` part in order, then the approval cards.
  Reports persisted before this change have no `body_html` and go out as `body_text`.
- **Fallback.** A `400 can't parse entities` or `message is too long` becomes a
  `TelegramFormatError`. Delivery then logs a warning and sends that part and every later part with
  the renderer's `<b>` and `<i>` tags removed (nothing else, so a stray `<` keeps the text after it),
  and records the recipient `sent`. The reader gets the same layout without bold
  and italic, which is exactly the text verification checked, and no part already sent is repeated.
  `body_text` goes to Telegram only for reports persisted before this change.

## Consequences

- Briefs and weekly reports are easier to scan on a phone, with no extra LLM cost.
- `body_text` and `body_markdown` are unchanged, so weekly RAG ingestion and the report-numbers eval
  (which reads `body_text`) are unaffected.
- The direct sender repeats `@anvia/telegram`'s rate-limit retry in its own code, and the two have
  to be kept in step.
- Delivery state is per recipient, not per part. If a multi-part report fails on a later part for a
  reason other than formatting (a network error, a rate limit that outlasts the retries), the
  BullMQ retry sends the earlier parts again. ADR 0022 already accepts at-least-once delivery for a recipient interrupted
  mid-fanout.
- Open question: PDF delivery of the weekly report, for owners who print or forward it. Revisit once
  the formatted messages have been seen in use.
