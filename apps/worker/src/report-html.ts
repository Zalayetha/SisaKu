/**
 * Telegram HTML for reports (ADR 0026): escaping, splitting a report into messages between whole
 * sections, and turning the HTML back into plain text for number verification.
 */

/** Telegram's limit on one message's text, in characters. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;

/** Escapes free text for Telegram HTML, which needs only `&`, `<` and `>` escaped. */
export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The longest a spike explanation or recommendation reason may run in a Telegram message. It keeps
 * every item block well inside one message, so the splitter never meets a block it cannot fit.
 */
export const MAX_FREE_TEXT_LENGTH = 1000;

/** Cuts free text longer than `MAX_FREE_TEXT_LENGTH` at a word boundary and ends it with "…". */
export function clipFreeText(text: string): string {
  if (text.length <= MAX_FREE_TEXT_LENGTH) return text;
  const cut = text.slice(0, MAX_FREE_TEXT_LENGTH - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * The text Telegram shows for an HTML message: the renderer's tags removed and entities decoded.
 * Only `<b>` and `<i>` are removed, so a stray `<` in the text (the usual reason Telegram rejects
 * the HTML) never takes the reader's words with it.
 */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<\/?[bi]>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

/**
 * One section of a report message. Each block is self-contained HTML (every tag it opens, it
 * closes), so a message can end after any block.
 */
export type HtmlSection = {
  /** The heading line, or none for a footer. */
  readonly heading?: string;
  readonly blocks: readonly string[];
  /** Puts a blank line between blocks, for multi-line items such as spikes and recommendations. */
  readonly spaced?: boolean;
};

function renderSection(heading: string | undefined, blocks: readonly string[], spaced: boolean) {
  const body = blocks.join(spaced ? "\n\n" : "\n");
  return heading === undefined ? body : `${heading}\n${body}`;
}

/**
 * Packs the header and sections, in order, into as few messages as fit within `limit` characters.
 * A message only ends between whole sections, or between blocks of a section too long for one
 * message, whose heading is then repeated. Blocks are kept short by `clipFreeText`, so none is
 * longer than `limit`.
 */
export function packHtmlParts(
  header: string,
  sections: readonly HtmlSection[],
  limit: number = TELEGRAM_MESSAGE_LIMIT,
): string[] {
  const parts: string[] = [];
  let current = header;

  const append = (piece: string) => {
    const candidate = current.length === 0 ? piece : `${current}\n\n${piece}`;
    if (candidate.length <= limit || current.length === 0) {
      current = candidate;
    } else {
      parts.push(current);
      current = piece;
    }
  };

  for (const section of sections) {
    const spaced = section.spaced ?? false;
    const whole = renderSection(section.heading, section.blocks, spaced);
    if (whole.length <= limit) {
      append(whole);
      continue;
    }
    // Too long for one message: split between blocks, repeating the heading on each piece.
    let blocks: string[] = [];
    for (const block of section.blocks) {
      const next = renderSection(section.heading, [...blocks, block], spaced);
      if (blocks.length > 0 && next.length > limit) {
        append(renderSection(section.heading, blocks, spaced));
        blocks = [block];
      } else {
        blocks.push(block);
      }
    }
    if (blocks.length > 0) append(renderSection(section.heading, blocks, spaced));
  }

  if (current.length > 0) parts.push(current);
  return parts;
}
