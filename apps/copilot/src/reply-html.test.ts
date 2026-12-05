import { describe, expect, it } from "vitest";
import { markdownToTelegramHtml, telegramHtmlToPlainText } from "./reply-html";

describe("markdownToTelegramHtml", () => {
  it("turns bold, italic, code and strikethrough into Telegram tags", () => {
    expect(
      markdownToTelegramHtml("Waste **rendang** naik _sedikit_, lihat `query_waste`, ~~lama~~"),
    ).toBe("Waste <b>rendang</b> naik <i>sedikit</i>, lihat <code>query_waste</code>, <s>lama</s>");
    expect(markdownToTelegramHtml("__Total__ *2,4 kg*")).toBe("<b>Total</b> <i>2,4 kg</i>");
  });

  it("leaves underscores and stars inside words alone", () => {
    expect(markdownToTelegramHtml("item_id nasi_putih 2*3*4")).toBe("item_id nasi_putih 2*3*4");
  });

  it("escapes model text so only its own tags reach Telegram", () => {
    expect(markdownToTelegramHtml("Sisa <5 kg & **naik** > kemarin")).toBe(
      "Sisa &lt;5 kg &amp; <b>naik</b> &gt; kemarin",
    );
  });

  it("links http(s) URLs, keeps underscores in them, and drops other links to their text", () => {
    expect(
      markdownToTelegramHtml(
        "Sumber: [GRASP 2030, hlm. 12](https://example.org/a_b.pdf#page=12), [SOP](sop-rice.md)",
      ),
    ).toBe('Sumber: <a href="https://example.org/a_b.pdf#page=12">GRASP 2030, hlm. 12</a>, SOP');
  });

  it("turns headings into bold lines, bullets into •, and drops rules and quote marks", () => {
    expect(markdownToTelegramHtml("## **Ringkasan**\n- satu\n* dua\n---\n> catatan")).toBe(
      "<b>Ringkasan</b>\n• satu\n• dua\ncatatan",
    );
  });

  it("turns a table into one bullet per row, first cell in bold", () => {
    const table = [
      "Waste minggu ini:",
      "| Item | Berat | Biaya |",
      "|---|---:|---|",
      "| Rendang | 2,4 kg | Rp 120.000 |",
      "| **Nasi** | 1,1 kg | |",
    ].join("\n");
    expect(markdownToTelegramHtml(table)).toBe(
      [
        "Waste minggu ini:",
        "• <b>Rendang</b> — Berat: 2,4 kg, Biaya: Rp 120.000",
        "• <b>Nasi</b> — Berat: 1,1 kg",
      ].join("\n"),
    );
  });

  it("collapses runs of blank lines", () => {
    expect(markdownToTelegramHtml("satu\n\n\n\ndua\n")).toBe("satu\n\ndua");
  });
});

describe("telegramHtmlToPlainText", () => {
  it("removes tags, keeps link URLs and decodes entities", () => {
    expect(
      telegramHtmlToPlainText(
        '<b>Sisa</b> &lt;5 kg &amp; <a href="https://x.org/?a=1&amp;b=&quot;2&quot;">GRASP</a>',
      ),
    ).toBe('Sisa <5 kg & GRASP (https://x.org/?a=1&b="2")');
  });
});
