import { describe, expect, it } from "vitest";
import { ingestReport } from "./index";
import { createDeletableStore } from "./testing/deletable-store";
import { createFakeEmbeddingModel } from "./testing/fake-embedder";

describe("ingestReport", () => {
  it("upserts an outlet-scoped weekly report with deterministic IDs and is idempotent on re-run", async () => {
    const store = createDeletableStore();
    const embeddingModel = createFakeEmbeddingModel();
    const markdown = [
      "# Weekly Waste Report — Warung Rina (2026-W11)",
      "",
      "## Weekly Summary",
      "Total waste was 41.2 kg across all items.",
      "",
      "## Top Wasted Items",
      "Nasi Putih led with 11.4 kg.",
    ].join("\n");

    const first = await ingestReport({
      store,
      embeddingModel,
      outletId: "outlet-rina",
      reportId: "2026-w11",
      markdown,
    });
    const second = await ingestReport({
      store,
      embeddingModel,
      outletId: "outlet-rina",
      reportId: "2026-w11",
      markdown,
    });

    expect(first).toEqual({ upsertedCount: 3, deletedCount: 0 });
    expect(second).toEqual({ upsertedCount: 3, deletedCount: 0 });

    const page = await store.inspect!({ limit: 20 });
    expect(page.items).toHaveLength(3);
    expect(page.items.map((i) => i.id).sort()).toEqual([
      "weekly_reports:outlet-rina:2026-w11.md#overview",
      "weekly_reports:outlet-rina:2026-w11.md#top-wasted-items",
      "weekly_reports:outlet-rina:2026-w11.md#weekly-summary",
    ]);
    for (const item of page.items) {
      expect(item.metadata).toMatchObject({
        corpus: "weekly_reports",
        is_shared: false,
        outlet_id: "outlet-rina",
      });
    }
  });

  it("prunes removed sections of the updated report without deleting other weeks or outlets", async () => {
    const store = createDeletableStore();
    const embeddingModel = createFakeEmbeddingModel();

    await ingestReport({
      store,
      embeddingModel,
      outletId: "outlet-rina",
      reportId: "2026-w10",
      markdown: "## Summary\nWeek 10 summary.",
    });
    await ingestReport({
      store,
      embeddingModel,
      outletId: "outlet-minang",
      reportId: "2026-w11",
      markdown: "## Summary\nMinang week 11 summary.",
    });
    await ingestReport({
      store,
      embeddingModel,
      outletId: "outlet-rina",
      reportId: "2026-w11",
      markdown: "## Summary\nInitial summary.\n\n## Removed Section\nOld detail.",
    });

    const updated = await ingestReport({
      store,
      embeddingModel,
      outletId: "outlet-rina",
      reportId: "2026-w11",
      markdown: "## Summary\nRevised summary.",
    });

    expect(updated).toEqual({ upsertedCount: 1, deletedCount: 1 });
    const page = await store.inspect!({ limit: 20 });
    expect(page.items.map((i) => i.id).sort()).toEqual([
      "weekly_reports:outlet-minang:2026-w11.md#summary",
      "weekly_reports:outlet-rina:2026-w10.md#summary",
      "weekly_reports:outlet-rina:2026-w11.md#summary",
    ]);
    const revised = page.items.find(
      (i) => i.id === "weekly_reports:outlet-rina:2026-w11.md#summary",
    );
    expect(revised?.document).toContain("Revised summary.");
  });

  it("rejects empty outletId or reportId", async () => {
    const store = createDeletableStore();
    const embeddingModel = createFakeEmbeddingModel();

    await expect(
      ingestReport({
        store,
        embeddingModel,
        outletId: "   ",
        reportId: "2026-w11",
        markdown: "## Summary\nText",
      }),
    ).rejects.toThrow(/outletId/);

    await expect(
      ingestReport({
        store,
        embeddingModel,
        outletId: "outlet-rina",
        reportId: "  ",
        markdown: "## Summary\nText",
      }),
    ).rejects.toThrow(/reportId/);
  });
});
