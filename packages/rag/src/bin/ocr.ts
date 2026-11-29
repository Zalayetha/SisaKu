import { access, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ocrPdfToPages, resolveLlamaCloudApiKey } from "../ocr";

const DONATION_RULES_DIR = fileURLToPath(new URL("../../corpora/donation_rules", import.meta.url));

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const force = process.argv.includes("--force");
  const apiKey = resolveLlamaCloudApiKey(process.env);
  const pdfFiles = (await readdir(DONATION_RULES_DIR))
    .filter((name) => name.endsWith(".pdf"))
    .sort();

  if (pdfFiles.length === 0) {
    throw new Error(`No PDF files found in ${DONATION_RULES_DIR}`);
  }

  for (const filename of pdfFiles) {
    const pdfPath = path.join(DONATION_RULES_DIR, filename);
    const outFilename = filename.replace(/\.pdf$/i, "-pages.json");
    const outPath = path.join(DONATION_RULES_DIR, outFilename);

    if (!force && (await fileExists(outPath))) {
      console.log(`Skipping ${filename}: ${outFilename} already exists (pass --force to re-run).`);
      continue;
    }

    console.log(`Running LlamaCloud OCR on ${filename}...`);
    const pages = await ocrPdfToPages({ pdfPath, apiKey });
    await writeFile(outPath, `${JSON.stringify(pages, null, 2)}\n`, "utf8");
    console.log(`Wrote ${pages.length} pages to ${outFilename}.`);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`rag:ocr failed: ${message}`);
  process.exitCode = 1;
});
