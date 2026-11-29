import { describe, expect, it, vi } from "vitest";
import { ocrPdfToPages, resolveLlamaCloudApiKey, type LlamaCloudParserLike } from "./ocr";

describe("resolveLlamaCloudApiKey", () => {
  it("fails fast when LLAMA_CLOUD_API_KEY is unset or blank", () => {
    expect(() => resolveLlamaCloudApiKey({})).toThrow(/LLAMA_CLOUD_API_KEY/);
    expect(() => resolveLlamaCloudApiKey({ LLAMA_CLOUD_API_KEY: "   " })).toThrow(
      /LLAMA_CLOUD_API_KEY/,
    );
  });

  it("returns trimmed LLAMA_CLOUD_API_KEY when set", () => {
    expect(resolveLlamaCloudApiKey({ LLAMA_CLOUD_API_KEY: " llx-secret " })).toBe("llx-secret");
  });
});

describe("ocrPdfToPages", () => {
  it("calls LlamaCloud with cost_effective tier and markdown tables, filtering successful pages", async () => {
    const parse = vi.fn().mockResolvedValue({
      markdown: {
        pages: [
          { page_number: 1, markdown: "# Panduan Redistribusi Pangan", success: true },
          { page_number: 2, markdown: "", success: false },
          {
            page_number: 3,
            markdown: "## Syarat Keamanan Pangan\n\nMakanan harus layak konsumsi.",
            success: true,
          },
        ],
      },
    });
    const parser: LlamaCloudParserLike = { parsing: { parse } };

    const pages = await ocrPdfToPages({
      pdfPath: "packages/rag/corpora/donation_rules/grasp-2030.pdf",
      parser,
      openFile: () => "mock-stream",
    });

    expect(parse).toHaveBeenCalledWith({
      upload_file: "mock-stream",
      tier: "cost_effective",
      version: "latest",
      expand: ["markdown"],
      output_options: {
        markdown: {
          tables: {
            output_tables_as_markdown: true,
          },
        },
      },
    });
    expect(pages).toEqual([
      { page: 1, text: "# Panduan Redistribusi Pangan" },
      { page: 3, text: "## Syarat Keamanan Pangan\n\nMakanan harus layak konsumsi." },
    ]);
  });
});
