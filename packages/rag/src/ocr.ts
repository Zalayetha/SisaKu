import { createReadStream } from "node:fs";
import LlamaCloud from "@llamaindex/llama-cloud";
import type { OcrPage } from "./types";

type ParseParams = Parameters<LlamaCloud["parsing"]["parse"]>[0];
type ParseResult = Awaited<ReturnType<LlamaCloud["parsing"]["parse"]>>;

export type LlamaCloudParserLike = {
  readonly parsing: {
    parse(params: ParseParams): Promise<Pick<ParseResult, "markdown">>;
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
 * and returns pages as `{ page, text }[]`. Throws if any page fails to parse so a
 * partial OCR artifact cannot silently overwrite good pages.
 */
export async function ocrPdfToPages(options: {
  readonly pdfPath: string;
  readonly apiKey?: string;
  readonly parser?: LlamaCloudParserLike;
  readonly openFile?: (pdfPath: string) => NonNullable<ParseParams["upload_file"]>;
}): Promise<OcrPage[]> {
  const parser: LlamaCloudParserLike =
    options.parser ??
    new LlamaCloud({
      apiKey: options.apiKey ?? resolveLlamaCloudApiKey(process.env),
    });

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

  const rawPages = result.markdown?.pages ?? [];
  const failedPages = rawPages.filter((page) => !page.success).map((page) => page.page_number);
  if (failedPages.length > 0) {
    throw new Error(
      `LlamaCloud OCR failed on page(s) ${failedPages.join(", ")} for ${options.pdfPath}`,
    );
  }

  return rawPages.map((page) => ({
    page: page.page_number,
    text: page.success ? page.markdown : "",
  }));
}
