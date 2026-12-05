import { escapeHtml } from "@sisaku/shared";

/**
 * Copilot replies as Telegram HTML (ADR 0028). The model writes light Markdown; Telegram shows
 * Markdown as raw symbols unless the text is sent with a `parse_mode`, and it has no tables. This
 * turns that Markdown into the HTML subset Telegram accepts, and turns tables and headings into
 * shapes a phone shows well. Every piece of model text is escaped, so only tags made here remain.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const lines = tablesToBullets(markdown.replace(/\r\n?/g, "\n").split("\n"));
  const out: string[] = [];
  for (const line of lines) {
    // Horizontal rules add nothing in a chat bubble.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;
    const heading = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push(`<b>${inline(stripEmphasis(heading[1]!))}</b>`);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push(`${bullet[1]}• ${inline(bullet[2]!)}`);
      continue;
    }
    out.push(inline(line.replace(/^\s*>\s?/, "")));
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The text a reader gets when Telegram rejects the HTML: tags removed, a link kept as
 * "title (url)", entities decoded.
 */
export function telegramHtmlToPlainText(html: string): string {
  return html
    .replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (_, url: string, text: string) =>
      text === url ? text : `${text} (${url})`,
    )
    .replace(/<\/?(b|i|s|code)>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

function stripEmphasis(text: string): string {
  return text.replace(/\*\*|__/g, "");
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

const isSeparatorRow = (cells: readonly string[]) =>
  cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));

/**
 * A Markdown table becomes one bullet per row: the first cell in bold, then the other cells as
 * "header: value". Telegram has no tables, and a `<pre>` grid wraps badly on a phone.
 */
function tablesToBullets(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.trim().startsWith("|")) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    const rows: string[][] = [];
    while (i < lines.length && lines[i]!.trim().startsWith("|")) {
      rows.push(splitRow(lines[i]!));
      i += 1;
    }
    const hasHeader = rows.length > 1 && isSeparatorRow(rows[1]!);
    const header = hasHeader ? rows[0]! : undefined;
    for (const row of rows.slice(hasHeader ? 2 : 0)) {
      if (isSeparatorRow(row)) continue;
      const [first = "", ...rest] = row;
      const details = rest
        .map((cell, index) => {
          const name = header?.[index + 1];
          return name ? `${stripEmphasis(name)}: ${cell}` : cell;
        })
        .filter((detail) => detail.trim() !== "" && !/:\s*$/.test(detail));
      const lead = `**${stripEmphasis(first)}**`;
      out.push(`- ${details.length > 0 ? `${lead} — ${details.join(", ")}` : lead}`);
    }
  }
  return out;
}

/** Inline Markdown on one line: code, links, bold, italic and strikethrough. */
function inline(line: string): string {
  // Code spans and links become placeholders first, so emphasis rules never touch their text
  // or a URL's underscores. Placeholders use a private-use character model text does not contain.
  const held: string[] = [];
  const hold = (html: string) => `\uE000${held.push(html) - 1}\uE000`;
  let text = line.replaceAll("\uE000", "");
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) =>
    hold(`<code>${escapeHtml(code)}</code>`),
  );
  text = text.replace(/\[([^\]\n]+)\]\(\s*([^)\s]+)\s*\)/g, (_, label: string, url: string) => {
    const label_ = emphasis(escapeHtml(label));
    if (!/^https?:\/\//i.test(url)) return hold(label_);
    return hold(`<a href="${escapeHtml(url).replaceAll('"', "&quot;")}">${label_}</a>`);
  });
  text = emphasis(escapeHtml(text));
  return text.replace(/\uE000(\d+)\uE000/g, (_, index: string) => held[Number(index)]!);
}

function emphasis(text: string): string {
  return text
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "<b>$1</b>")
    .replace(/__(?=\S)(.+?)(?<=\S)__/g, "<b>$1</b>")
    .replace(/(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, "<i>$1</i>")
    .replace(/(?<![\w_])_(?=\S)([^_\n]+?)(?<=\S)_(?![\w_])/g, "<i>$1</i>")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<s>$1</s>");
}
