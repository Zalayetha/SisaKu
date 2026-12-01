/** A number as a model wrote it. */
export type WrittenNumber = {
  value: number;
  /** As written, for reporting an unmatched one. */
  text: string;
  /** Followed by `%`: it may match a share (0.4) as well as a percentage (40). */
  percent: boolean;
};

/**
 * Month names and their abbreviations, English and Bahasa Indonesia, as whole words; May apart, as
 * it is also an English verb (the Indonesian Mei is not).
 */
const MONTHS =
  "jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch|et)?|apr(?:il)?|mei|jun(?:e|i)?|jul(?:y|i)?|aug(?:ust)?|agu(?:stus)?|agt|sep(?:t(?:ember)?)?|oct(?:ober)?|okt(?:ober)?|nov(?:ember)?|dec(?:ember)?|des(?:ember)?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
const YEAR = "(?:,?\\s+\\d{4}\\b)?";
/** Text that holds digits but no quantity: ids, dates and cited knowledge chunks (ADR 0021). */
const NOT_QUANTITIES = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  /\d{4}-\d{2}-\d{2}/g,
  // "Feb 23", "March 9th, 2026"
  new RegExp(`\\b(?:${MONTHS})\\b\\.?\\s+${DAY}\\b${YEAR}`, "gi"),
  // "May 4" only capitalised: "sales may 30 portions lower" keeps its 30.
  new RegExp(`\\bMay\\s+${DAY}\\b${YEAR}`, "g"),
  // "16 February"
  new RegExp(`\\b${DAY}\\s+(?:${MONTHS})\\b\\.?${YEAR}`, "gi"),
  /\b(?:chunk_id|source_ref)\b[:=]?\s*[^\s,;)]+/gi,
];

/**
 * A whole part with optional thousands commas, an optional decimal part, an optional `%`. It may
 * follow a letter, sign or comma (`Rp15,000`, `-30%`, `x2`, each number of `12,13,14`), so no
 * written digit goes unread: a decimal comma (`2,7`) reads as two numbers, and a wrong one fails.
 * Thousands groups are taken whole by the match before, so they never start a number.
 */
const NUMBER = /(?<![\d.])(\d{1,3}(?:,\d{3})+(?!\d)|\d+)(\.\d+)?(\s?%)?/g;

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

/**
 * Whether `source` rounds to what was written, at its precision: within half a unit of its last
 * digit, so a source exactly halfway (3.25) matches either rounding (3.2 or 3.3). The sign is not
 * compared: "fell 30%" is written for -30.
 */
function roundsTo(source: number, written: WrittenNumber): boolean {
  const unit = 10 ** -decimals(written.text.replaceAll(",", ""));
  return Math.abs(Math.abs(source) - written.value) <= unit / 2 + 1e-9;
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
