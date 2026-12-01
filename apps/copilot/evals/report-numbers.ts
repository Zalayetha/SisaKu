/** A number as a model wrote it. */
export type WrittenNumber = {
  value: number;
  /** As written, for reporting an unmatched one. */
  text: string;
  /** Followed by `%`: it may match a share (0.4) as well as a percentage (40). */
  percent: boolean;
};

/** Text that holds digits but no quantity: ids, dates and cited knowledge chunks (ADR 0021). */
/** Month names and their abbreviations, as whole words. */
const MONTHS =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
const YEAR = "(?:,?\\s+\\d{4}\\b)?";
const NOT_QUANTITIES = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  /\d{4}-\d{2}-\d{2}/g,
  // "Feb 23", "May 4", "March 9th, 2026"
  new RegExp(`\\b(?:${MONTHS}|may)\\b\\.?\\s+${DAY}\\b${YEAR}`, "gi"),
  // "16 February"; not "20 may", which is more often a verb than May.
  new RegExp(`\\b${DAY}\\s+(?:${MONTHS})\\b\\.?${YEAR}`, "gi"),
  /\b(?:chunk_id|source_ref)\b[:=]?\s*[^\s,;)]+/gi,
];

/**
 * A whole part with optional thousands commas, an optional decimal part, an optional `%`. It may
 * follow a letter or sign (`Rp15,000`, `-30%`, `x2`), only not another number's digits.
 */
const NUMBER = /(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\s?%)?/g;

/** The quantities in `text`, in order: ids, dates and cited chunks left out. */
export function numbersIn(text: string): WrittenNumber[] {
  const plain = NOT_QUANTITIES.reduce((t, pattern) => t.replace(pattern, " "), text);
  return [...plain.matchAll(NUMBER)].map((m) => {
    const written = `${m[1]}${m[2] ?? ""}`;
    return {
      value: Number(written.replaceAll(",", "")),
      text: written,
      percent: m[3] !== undefined,
    };
  });
}

/** Every number in a tool result or prompt: JSON values, and the numbers inside its strings. */
function sourceNumbers(source: unknown, into: number[] = []): number[] {
  if (typeof source === "number") into.push(source);
  else if (typeof source === "string") into.push(...numbersIn(source).map((n) => n.value));
  else if (Array.isArray(source)) for (const item of source) sourceNumbers(item, into);
  else if (source !== null && typeof source === "object") {
    for (const value of Object.values(source)) sourceNumbers(value, into);
  }
  return into;
}

const decimals = (written: string) => written.split(".")[1]?.length ?? 0;

/** `source` rounded to the precision `written` has, compared with what was written. */
function roundsTo(source: number, written: WrittenNumber): boolean {
  const scale = 10 ** decimals(written.text.replaceAll(",", ""));
  return Math.round(source * scale) / scale === written.value;
}

/**
 * The numbers in `text` that no source holds (ADR 0023, #64): each must equal a number in the
 * tool results or prompt the model saw, rounded to the precision written, or for a percentage, a
 * share times 100. A number the model computed itself (a ratio, a difference) is unmatched.
 */
export function unmatchedNumbers(text: string, sources: readonly unknown[]): string[] {
  const known = sourceNumbers(sources);
  return numbersIn(text)
    .filter((n) => !known.some((s) => roundsTo(s, n) || (n.percent && roundsTo(s * 100, n))))
    .map((n) => n.text);
}
