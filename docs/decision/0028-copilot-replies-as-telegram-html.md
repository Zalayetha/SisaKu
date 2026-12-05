# 0028: Copilot replies as Telegram HTML, with readable sources

- Date: 2026-12-05
- Status: accepted

## Context

The Kitchen Copilot (ADR 0012) sends the model's reply through `@anvia/telegram`, which never sets
`parse_mode`. Models write Markdown, so users saw raw `**bold**`, and Markdown tables came out as
rows of `|` characters, which Telegram cannot show at all. Rule 12 (ADR 0021) told the model to
cite `chunk_id` and `source_ref`, so answers from `search_knowledge` ended with strings like
`recipes:sop-rice-holding.md#holding`: file names, not links. Replies were also wordier than a
phone chat needs.

ADR 0026 already sends the worker's reports as Telegram HTML through the Bot API directly.

## Decision

This extends ADR 0021 (`search_knowledge` chunks gain two fields) and ADR 0026 (its sender is
shared); nothing there is replaced.

- **Render, don't trust.** The model keeps writing light Markdown, and the Copilot turns it into
  Telegram HTML (`apps/copilot/src/reply-html.ts`): `**`/`__` to `<b>`, `*`/`_` to `<i>`,
  backticks to `<code>`, `~~` to `<s>`, `[text](http…)` to `<a>` (other link targets keep their
  text only), headings to a bold line, `-`/`*` bullets to `•`. A table becomes one bullet per row,
  with the first cell bold and the other cells as "header: value". All model text is escaped first,
  so only tags made by the renderer reach Telegram. Rendering covers what a prompt cannot fully
  prevent; rule 13 asks the model not to write tables, headings or code blocks in the first place.
- **Only the model's own words.** A reply marked `format: "markdown"` (the agent's answer) is
  rendered. Waste cards, approval replies, fixed texts and anything carrying buttons go out as
  written, as before. So does a reply in a forum topic, since the direct sender takes a chat id
  only; the Copilot answers direct chats today.
- **Shared sender.** The worker's Bot API `sendMessage` call with `parse_mode: "HTML"`, its 429
  retry, and `TelegramFormatError` move to `@sisaku/shared` (`sendTelegramHtml`), which both apps
  use. It now returns the message id and turns link previews off, so a cited PDF does not add a
  large preview card.
- **Fallback.** If Telegram rejects the HTML (`can't parse entities`, `message is too long`), the
  Copilot logs it and sends the same words without tags through the channel, which splits long
  text; a link keeps its URL as "title (url)". Other send errors take the existing
  delivery-failed path (#53).
- **Readable sources.** `search_knowledge` adds `source_title` to every chunk, and `source_url`
  only for a published document (`describeSource` in `@sisaku/rag`). Today only the IBCSD GRASP
  2030 guide has one, linked to its page of the published PDF. Recipes, SOPs, SisaKu's CO₂e
  methodology and weekly reports are internal and get a title only. Rule 12 now asks for one last
  "Sumber:" line with each title once, as a link when there is a URL, and never chunk ids, file
  names or URLs a tool did not return.
- **Same sources for the spike investigator.** `search_knowledge` is shared with the nightly
  pipeline's spike investigator (ADR 0018), so its rules 5 and 7 also switch from `chunk_id` and
  `source_ref` to `source_title` (version `2026-12-05.1`). Its evidence is pasted into the morning
  brief, where a readable title fits better than a chunk id.
- **Brevity.** Rule 3 asks for an answer-first reply with no preamble, recap or offer of more help.
  There is no hard length cap.

## Consequences

- Replies show real bold, lists instead of tables, and short clickable or named sources.
- The HTML subset is ours to keep in step with what the model writes. Crossed emphasis such as
  `**a _b** c_` produces nesting Telegram rejects, and that reply then goes out unformatted.
- Chat history keeps the model's Markdown, not the HTML, so the model sees what it wrote.
- A new source with a public URL needs an entry in `describeSource`. A test checks the recipe
  titles against `corpora/recipes`.
- Copilot instructions moved to `2026-12-05.1` (`INSTRUCTIONS-CHANGELOG.md`), and the spike
  investigator's to `2026-12-05.1` (`SPIKE-INVESTIGATOR-CHANGELOG.md`).
