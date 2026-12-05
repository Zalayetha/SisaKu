import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describeSource, GRASP_2030_PDF_URL, RECIPE_TITLES } from "./sources";

const recipesDir = fileURLToPath(new URL("../corpora/recipes/", import.meta.url));

describe("describeSource", () => {
  it("links a GRASP 2030 page to that page of the published PDF", () => {
    expect(describeSource("donation_rules", "grasp-2030.pdf#page-12")).toEqual({
      title: "Panduan Redistribusi Pangan GRASP 2030 (IBCSD), hlm. 12",
      url: `${GRASP_2030_PDF_URL}#page=12`,
    });
  });

  it("names internal documents without a URL or file name", () => {
    expect(describeSource("recipes", "sop-rice-holding.md#holding-time")).toEqual({
      title: "SOP: Rice Holding and Batch Scheduling",
    });
    expect(describeSource("emission_factors", "owid-ipcc-methodology.md#rice")).toEqual({
      title: "Metodologi CO₂e SisaKu",
    });
    expect(describeSource("weekly_reports", "2026-W46.md#summary")).toEqual({
      title: "Laporan mingguan 2026-W46",
    });
  });

  it("falls back to the file name without its extension", () => {
    expect(describeSource("recipes", "new-dish.md#steps")).toEqual({ title: "new-dish" });
  });

  it("has every recipe file's first heading as its title", () => {
    const files = readdirSync(recipesDir).filter((f) => f.endsWith(".md"));
    const headings = Object.fromEntries(
      files.map((f) => [
        f,
        readFileSync(`${recipesDir}${f}`, "utf8").split("\n")[0]!.replace(/^#\s*/, ""),
      ]),
    );
    expect(RECIPE_TITLES).toEqual(headings);
  });
});
