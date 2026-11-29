import { createReadStream } from "node:fs";
import LlamaCloud from "@llamaindex/llama-cloud";

export type OcrPage = {
  readonly page: number;
  readonly text: string;
};

type LlamaCloudMarkdownPage = {
  readonly page_number: number;
  readonly markdown?: string;
  readonly success: boolean;
};

export type LlamaCloudParserLike = {
  readonly parsing: {
    parse(params: {
      upload_file: unknown;
      tier: "cost_effective";
      version: "latest";
      expand: ["markdown"];
      output_options: {
        markdown: {
          tables: {
            output_tables_as_markdown: true;
          };
        };
      };
    }): Promise<{ markdown?: { pages?: readonly LlamaCloudMarkdownPage[] } | null }>;
  };
};

export function resolveLlamaCloudApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const apiKey = env.LLAMA_CLOUD_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("LLAMA_CLOUD_API_KEY is not set (required only for `pnpm rag:ocr`)");
  }
  return apiKey;
}

/**
 * Runs LlamaCloud OCR (`cost_effective` tier, markdown tables enabled) on a single PDF
 * and returns successful pages as `{ page, text }[]`.
 */
export async function ocrPdfToPages(options: {
  readonly pdfPath: string;
  readonly apiKey?: string;
  readonly parser?: LlamaCloudParserLike;
  readonly openFile?: (pdfPath: string) => unknown;
}): Promise<OcrPage[]> {
  const parser: LlamaCloudParserLike =
    options.parser ??
    (new LlamaCloud({
      apiKey: options.apiKey ?? resolveLlamaCloudApiKey(process.env),
    }) as unknown as LlamaCloudParserLike);

  const openFile = options.openFile ?? ((p: string) => createReadStream(p));
  const result = await parser.parsing.parse({
    upload_file: openFile(options.pdfPath),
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

  const pages = (result.markdown?.pages ?? []).filter((page) => page.success);
  return pages.map((page) => ({
    page: page.page_number,
    text: page.markdown ?? "",
  }));
}
