import { describe, expect, it } from "vitest";
import { chunkMarkdownBySection } from "./chunking";

describe("chunkMarkdownBySection", () => {
  it("splits Markdown by level-2 headings with deterministic chunk IDs and source_ref", () => {
    const markdown = [
      "# Emission Factors Methodology",
      "",
      "All CO2e values are estimates.",
      "",
      "## Rice",
      "",
      "Production factor: 4.45 kg CO2e/kg.",
      "",
      "## Beef",
      "",
      "Production factor: 99.48 kg CO2e/kg.",
    ].join("\n");

    const first = chunkMarkdownBySection({
      markdown,
      corpus: "emission_factors",
      sourceRef: "owid-ipcc-methodology.md",
    });
    const second = chunkMarkdownBySection({
      markdown,
      corpus: "emission_factors",
      sourceRef: "owid-ipcc-methodology.md",
    });

    expect(first).toEqual(second);
    expect(first).toHaveLength(3);
    expect(first[0]).toMatchObject({
      id: "emission_factors:owid-ipcc-methodology.md#overview",
      corpus: "emission_factors",
      source_ref: "owid-ipcc-methodology.md#overview",
    });
    expect(first[0]?.content).toContain("All CO2e values are estimates.");
    expect(first[0]?.outlet_id).toBeUndefined();

    expect(first[1]).toMatchObject({
      id: "emission_factors:owid-ipcc-methodology.md#rice",
      corpus: "emission_factors",
      source_ref: "owid-ipcc-methodology.md#rice",
    });
    expect(first[1]?.content).toContain("## Rice");
    expect(first[1]?.content).toContain("4.45 kg CO2e/kg");

    expect(first[2]).toMatchObject({
      id: "emission_factors:owid-ipcc-methodology.md#beef",
      corpus: "emission_factors",
      source_ref: "owid-ipcc-methodology.md#beef",
    });
  });

  it("disambiguates duplicate section headings deterministically", () => {
    const markdown = [
      "## Notes",
      "First notes section.",
      "",
      "## Notes",
      "Second notes section.",
    ].join("\n");

    const chunks = chunkMarkdownBySection({
      markdown,
      corpus: "recipes",
      sourceRef: "nasi-putih.md",
    });

    expect(chunks.map((c) => c.id)).toEqual([
      "recipes:nasi-putih.md#notes",
      "recipes:nasi-putih.md#notes-2",
    ]);
  });

  it("attaches outlet_id when provided for outlet-scoped corpora", () => {
    const chunks = chunkMarkdownBySection({
      markdown: "## Summary\nWaste dropped 12% this week.",
      corpus: "weekly_reports",
      sourceRef: "warung-rina-2026-w46.md",
      outletId: "outlet-1",
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.outlet_id).toBe("outlet-1");
    expect(chunks[0]?.id).toBe("weekly_reports:outlet-1:warung-rina-2026-w46.md#summary");
  });
});
