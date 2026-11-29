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
  it("calls LlamaCloud with cost_effective tier and markdown tables and maps pages", async () => {
    const parse = vi.fn().mockResolvedValue({
      markdown: {
        pages: [
          { page_number: 1, markdown: "# Panduan Redistribusi Pangan", success: true },
          {
            page_number: 2,
            markdown: "## Syarat Keamanan Pangan\n\nMakanan harus layak konsumsi.",
            success: true,
          },
        ],
      },
    });
    const parser: LlamaCloudParserLike = { parsing: { parse } };
    const mockFile = new File(["%PDF-1.4"], "grasp-2030.pdf", { type: "application/pdf" });

    const pages = await ocrPdfToPages({
      pdfPath: "packages/rag/corpora/donation_rules/grasp-2030.pdf",
      parser,
      openFile: () => mockFile,
    });

    expect(parse).toHaveBeenCalledWith({
      upload_file: mockFile,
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
      { page: 2, text: "## Syarat Keamanan Pangan\n\nMakanan harus layak konsumsi." },
    ]);
  });

  it("throws listing failed page numbers instead of silently dropping partial OCR pages", async () => {
    const parse = vi.fn().mockResolvedValue({
      markdown: {
        pages: [
          { page_number: 1, markdown: "# Page 1", success: true },
          { page_number: 2, error: "timeout", success: false },
          { page_number: 5, error: "ocr error", success: false },
        ],
      },
    });
    const parser: LlamaCloudParserLike = { parsing: { parse } };

    await expect(
      ocrPdfToPages({
        pdfPath: "packages/rag/corpora/donation_rules/grasp-2030.pdf",
        parser,
        openFile: () => new File(["%PDF-1.4"], "grasp-2030.pdf", { type: "application/pdf" }),
      }),
    ).rejects.toThrow(/page\(s\) 2, 5/);
  });
});
