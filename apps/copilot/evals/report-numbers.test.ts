import { describe, expect, it } from "vitest";
import { numbersIn, unmatchedNumbers } from "./report-numbers";

describe("numbersIn", () => {
  it("reads the numbers of a sentence, with thousands separators and units", () => {
    expect(
      numbersIn("Sold 12 portions against 30 usual; 3.6 kg wasted, Rp 1,250,000 lost, down 40%."),
    ).toEqual([
      { value: 12, text: "12", percent: false },
      { value: 30, text: "30", percent: false },
      { value: 3.6, text: "3.6", percent: false },
      { value: 1250000, text: "1,250,000", percent: false },
      { value: 40, text: "40", percent: true },
    ]);
  });

  it("ignores dates written with a month name", () => {
    expect(
      numbersIn(
        "Sold 21 on Feb 23 versus 30 on 16 February, 2 on March 9th, 2026 and 4 on Sept. 1",
      ).map((n) => n.value),
    ).toEqual([21, 30, 2, 4]);
  });

  it("ignores dates written with an Indonesian month name, day first or month first", () => {
    expect(
      numbersIn(
        "Terjual 56 porsi pada 19 Maret 2026, 85 pada Mei 4, 77 pada 5 Agustus, 3 pada Des 1 dan 9 pada Okt. 2",
      ).map((n) => n.value),
    ).toEqual([56, 85, 77, 3, 9]);
  });

  it("keeps a number before a word that only starts like a month", () => {
    expect(
      numbersIn("Prep of 20 may explain it; 12 decreased, 7 marked as expired").map((n) => n.value),
    ).toEqual([20, 12, 7]);
  });

  it("keeps a number after the verb may, and drops only the month May", () => {
    expect(
      numbersIn("sales may 30 portions lower; on May 4 it sold 9").map((n) => n.value),
    ).toEqual([30, 9]);
  });

  it("reads every number of a list, and a decimal comma as two numbers, never skipping one", () => {
    expect(numbersIn("sold 12,13,14; waste 2,7 kg").map((n) => n.value)).toEqual([
      12, 13, 14, 2, 7,
    ]);
  });

  it("reads numbers that follow a letter, a currency or a sign", () => {
    expect(numbersIn("Rp15,000 lost, -30%, x2, the ke-3 day").map((n) => n.value)).toEqual([
      15000, 30, 2, 3,
    ]);
  });

  it("ignores dates, ids and cited chunks, which are not quantities", () => {
    expect(
      numbersIn(
        "On 2026-03-20 item 1f0c2a9e-7b3d-4c1e-9a55-0d6e2b8f4c21 sold 5 (chunk_id w12-3, source_ref report-2026-w11).",
      ).map((n) => n.value),
    ).toEqual([5]);
  });
});

describe("unmatchedNumbers", () => {
  const sources = [
    '{"rows":[{"date":"2026-03-20","qty_sold":12,"qty_prepped":30}]}',
    { groups: [{ cause: "over_prep", waste_kg: 3.625, cost_idr: 1250000 }] },
    "Daily average: 0.429 kg, over the 13 days the item sold.",
  ];

  it("finds no unmatched number when each comes from a source, allowing for rounding", () => {
    expect(
      unmatchedNumbers("Prepped 30, sold 12, 3.6 kg over-prep vs 0.43 kg average.", sources),
    ).toEqual([]);
  });

  it("returns each number no source holds", () => {
    expect(unmatchedNumbers("Sold 12 of 40 prepped, 2.4x the average.", sources)).toEqual([
      "40",
      "2.4",
    ]);
  });

  it("matches a percentage to a share in the sources", () => {
    expect(unmatchedNumbers("Only 40% sold.", [{ share: 0.4 }])).toEqual([]);
  });

  it("does not round a source to a number with more precision than it has", () => {
    expect(unmatchedNumbers("3.63 kg", [{ waste_kg: 3.6 }])).toEqual(["3.63"]);
  });

  it("matches a written number to a negative source, as a fall", () => {
    expect(unmatchedNumbers("sales fell 30%", [{ change_pct: -30 }])).toEqual([]);
  });

  it("accepts either rounding of a source exactly halfway", () => {
    expect(unmatchedNumbers("3.2 kg and 3.3 kg; 1.01 kg", [{ a: 3.25 }, { b: 1.005 }])).toEqual([]);
  });
});
