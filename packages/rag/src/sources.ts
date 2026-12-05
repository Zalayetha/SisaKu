import type { Corpus } from "./types";

/** How a retrieved chunk's source is shown to a reader: a title, and a public URL if one exists. */
export type SourceInfo = {
  readonly title: string;
  readonly url?: string;
};

/** The published GRASP 2030 guide that `grasp-2030.pdf` was downloaded from (IBCSD, Oct 2025). */
export const GRASP_2030_PDF_URL =
  "https://ibcsd.or.id/wp-content/uploads/2025/11/IBCSDA5-1_compressed.pdf";

/**
 * Titles of the authored recipe and SOP files, as their first heading gives them. These are
 * SisaKu's own documents with no public URL. A test checks this against `corpora/recipes`.
 */
export const RECIPE_TITLES: Readonly<Record<string, string>> = {
  "ayam-goreng.md": "Ayam Goreng",
  "es-campur.md": "Es Campur",
  "gado-gado.md": "Gado-gado",
  "ikan-bakar.md": "Ikan Bakar",
  "kolak-pisang.md": "Kolak Pisang",
  "nasi-putih.md": "Nasi Putih",
  "rendang-sapi.md": "Rendang Sapi",
  "sayur-lodeh.md": "Sayur Lodeh",
  "sop-cold-storage.md": "SOP: Cold Storage and Perishable Rotation",
  "sop-overprep-and-batching.md": "SOP: Over-Prep Prevention and Batching",
  "sop-rice-holding.md": "SOP: Rice Holding and Batch Scheduling",
  "telur-balado.md": "Telur Balado",
  "tempe-orek.md": "Tempe Orek",
};

/**
 * Turns a chunk's `source_ref` into what a reader sees (ADR 0028). Only a published document gets
 * a URL; internal documents (recipes, SOPs, SisaKu's CO₂e methodology, weekly reports) get a
 * readable title, so the Copilot never shows a file name or chunk id.
 */
export function describeSource(corpus: Corpus, sourceRef: string): SourceInfo {
  const [file = sourceRef, anchor] = sourceRef.split("#");
  switch (corpus) {
    case "donation_rules": {
      const page = /^page-(\d+)$/.exec(anchor ?? "")?.[1];
      if (file === "grasp-2030.pdf") {
        return page
          ? {
              title: `Panduan Redistribusi Pangan GRASP 2030 (IBCSD), hlm. ${page}`,
              url: `${GRASP_2030_PDF_URL}#page=${page}`,
            }
          : { title: "Panduan Redistribusi Pangan GRASP 2030 (IBCSD)", url: GRASP_2030_PDF_URL };
      }
      break;
    }
    case "emission_factors":
      if (file === "owid-ipcc-methodology.md") return { title: "Metodologi CO₂e SisaKu" };
      break;
    case "recipes": {
      const title = RECIPE_TITLES[file];
      if (title) return { title };
      break;
    }
    case "weekly_reports": {
      const week = /^(\d{4})-w(\d{2})\.md$/i.exec(file);
      if (week) return { title: `Laporan mingguan ${week[1]}-W${week[2]}` };
      return { title: `Laporan mingguan ${file.replace(/\.md$/i, "")}` };
    }
  }
  return { title: file.replace(/\.[a-z]+$/i, "") };
}
