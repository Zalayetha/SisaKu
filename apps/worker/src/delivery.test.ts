import { recommendationActionId } from "@sisaku/shared";
import { describe, expect, it, vi } from "vitest";
import {
  computeDeliveryDelayMs,
  createTelegramSender,
  deliverReport,
  TelegramFormatError,
  type TelegramMessage,
  type TelegramSender,
} from "./delivery";
import type { DailyBriefData } from "./report";
import type { Db } from "./runs";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const OUTLET_ID = "22222222-2222-4222-8222-222222222222";
const DAILY_REPORT_ID = "33333333-3333-4333-8333-333333333331";
const WEEKLY_REPORT_ID = "33333333-3333-4333-8333-333333333332";
const MANAGER_1_ID = "44444444-4444-4444-8444-444444444441";
const MANAGER_2_ID = "44444444-4444-4444-8444-444444444442";
const OWNER_1_ID = "55555555-5555-4555-8555-555555555551";
const REC_PENDING_ID = "66666666-6666-4666-8666-666666666661";
const REC_NORMAL_ID = "66666666-6666-4666-8666-666666666662";
const FORECAST_ID = "77777777-7777-4777-8777-777777777771";
const ITEM_ID = "88888888-8888-4888-8888-888888888881";

type FakeDeliveryRow = {
  reportId: string;
  recipientUserId: string;
  channel: string;
  status: "pending" | "sent" | "skipped" | "failed";
  attempts: number;
  sentAt: Date | null;
  error: string | null;
};

type FakeDbState = {
  reportRow: {
    id: string;
    runId: string;
    outletId: string;
    kind: "daily_brief" | "weekly_report";
    businessDate: string;
    bodyText: string;
    bodyHtml?: string[] | null;
    structuredData: unknown;
  } | null;
  recipientRows: Array<{ id: string; telegramUserId: string | null; name: string }>;
  pendingRecRows: Array<{
    id: string;
    itemName: string;
    prepQty: number;
    confidence: number | null;
    targetDate: string;
  }>;
  deliveries: Map<string, FakeDeliveryRow>;
};

function makeFakeDb(state: FakeDbState): Db {
  const selectImpl = (fields?: Record<string, unknown>) => ({
    from: () => {
      const keys = fields ? Object.keys(fields) : [];
      const resolveRows = () => {
        if (keys.includes("bodyText")) {
          return Promise.resolve(state.reportRow ? [state.reportRow] : []);
        }
        if (keys.includes("telegramUserId")) {
          return Promise.resolve(
            state.recipientRows.filter(
              (r) => typeof r.telegramUserId === "string" && r.telegramUserId.trim().length > 0,
            ),
          );
        }
        if (keys.includes("prepQty")) {
          return Promise.resolve(state.pendingRecRows);
        }
        if (keys.includes("recipientUserId") && keys.includes("status")) {
          return Promise.resolve(Array.from(state.deliveries.values()));
        }
        return Promise.resolve([]);
      };
      const chain = {
        innerJoin: () => chain,
        where: () => {
          const result = resolveRows();
          return Object.assign(result, {
            orderBy: () => resolveRows(),
          });
        },
      };
      return chain;
    },
  });

  const insertImpl = () => ({
    values: (row: FakeDeliveryRow) => ({
      onConflictDoUpdate: async ({ set }: { set: Partial<FakeDeliveryRow> }) => {
        const key = `${row.reportId}:${row.recipientUserId}`;
        const existing = state.deliveries.get(key);
        state.deliveries.set(key, {
          reportId: row.reportId,
          recipientUserId: row.recipientUserId,
          channel: row.channel ?? existing?.channel ?? "telegram",
          status: set.status ?? row.status,
          attempts: set.attempts ?? row.attempts,
          sentAt: set.sentAt !== undefined ? set.sentAt : (row.sentAt ?? null),
          error: set.error !== undefined ? set.error : (row.error ?? null),
        });
      },
    }),
  });

  return { select: vi.fn(selectImpl), insert: vi.fn(insertImpl) } as unknown as Db;
}

function sampleDailyStructuredData(): DailyBriefData {
  return {
    kind: "daily_brief",
    outlet_id: OUTLET_ID,
    outlet_name: "Warung Nusantara",
    business_date: "2026-11-29",
    target_date: "2026-11-30",
    waste: {
      entries: 2,
      weight_kg: 3.5,
      cost_idr: 210000,
      co2e_kg_estimate: 19.17,
      co2e_production_kg: 15.2,
      co2e_landfill_kg: 3.97,
      emission_sources: ["Our World in Data / IPCC 2006"],
      uncovered_categories: [],
      estimate_note: "Estimate",
    },
    spikes: [],
    recommendations: [
      {
        recommendation_id: REC_PENDING_ID,
        forecast_id: FORECAST_ID,
        item_id: ITEM_ID,
        item_name: "Ayam Bakar Madu",
        prep_qty: 20,
        usual_prep_qty: 35,
        change_pct: -42.9,
        confidence: 0.75,
        requires_approval: true,
        status: "pending",
        reason: "Kurangi prep setelah lonjakan waste kemarin",
      },
      {
        recommendation_id: REC_NORMAL_ID,
        forecast_id: FORECAST_ID,
        item_id: ITEM_ID,
        item_name: "Nasi Goreng",
        prep_qty: 45,
        usual_prep_qty: 42,
        change_pct: 7.1,
        confidence: 0.9,
        requires_approval: false,
        status: "not_required",
        reason: "Stabil",
      },
    ],
    pending_approval_count: 1,
    degraded_steps: [],
    gaps: [],
  };
}

describe("computeDeliveryDelayMs", () => {
  it("returns 0 for manual runs regardless of time", () => {
    const delay = computeDeliveryDelayMs({
      trigger: "manual",
      businessDate: "2026-11-29",
      timezone: "Asia/Jakarta",
      now: new Date("2026-11-29T22:05:00+07:00"),
    });
    expect(delay).toBe(0);
  });

  it("delays scheduled runs until 06:00 outlet local time on the morning after businessDate", () => {
    // 22:05 -> next day 06:00 = 7h 55m = 28,500,000 ms
    const jakartaDelay = computeDeliveryDelayMs({
      trigger: "schedule",
      businessDate: "2026-11-29",
      timezone: "Asia/Jakarta",
      now: new Date("2026-11-29T22:05:00+07:00"),
    });
    expect(jakartaDelay).toBe((7 * 60 + 55) * 60 * 1000);

    // Non-Jakarta timezone: Asia/Jayapura (UTC+9), 22:00 -> 06:00 = 8h
    const jayapuraDelay = computeDeliveryDelayMs({
      trigger: "schedule",
      businessDate: "2026-11-29",
      timezone: "Asia/Jayapura",
      now: new Date("2026-11-29T22:00:00+09:00"),
    });
    expect(jayapuraDelay).toBe(8 * 60 * 60 * 1000);
  });

  it("clamps scheduled delay to 0 when already at or past 06:00 outlet local time", () => {
    const delay = computeDeliveryDelayMs({
      trigger: "schedule",
      businessDate: "2026-11-29",
      timezone: "Asia/Jakarta",
      now: new Date("2026-11-30T06:15:00+07:00"),
    });
    expect(delay).toBe(0);
  });
});

describe("createTelegramSender", () => {
  it("returns undefined and logs a warning when TELEGRAM_BOT_TOKEN is unset or blank", () => {
    const warn = vi.fn();
    expect(createTelegramSender({}, warn)).toBeUndefined();
    expect(createTelegramSender({ TELEGRAM_BOT_TOKEN: "   " }, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  function fakeTelegramFetch(respond?: (method: string) => Response) {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop()!;
      calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
      const custom = respond?.(method);
      if (custom) return custom;
      return Response.json({
        ok: true,
        result: {
          message_id: calls.length,
          date: 0,
          chat: { id: 123, type: "private" },
          text: "x",
        },
      });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, calls };
  }

  it("sends a formatted message straight to the Bot API with parse_mode HTML", async () => {
    const { fetch, calls } = fakeTelegramFetch();
    const sender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), { fetch })!;

    await sender.send("123", { text: "<b>Ringkasan Pagi</b>", format: "html" });

    expect(calls).toEqual([
      {
        method: "sendMessage",
        body: {
          chat_id: "123",
          text: "<b>Ringkasan Pagi</b>",
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        },
      },
    ]);
  });

  it("keeps approval cards on the channel with their buttons and no parse_mode", async () => {
    const { fetch, calls } = fakeTelegramFetch();
    const sender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), { fetch })!;

    await sender.send("123", { text: "Setujui?", actions: [{ id: "a:1", label: "Setuju" }] });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("sendMessage");
    expect(calls[0]?.body.parse_mode).toBeUndefined();
    expect(calls[0]?.body.reply_markup).toBeDefined();
  });

  it("raises TelegramFormatError when Telegram cannot parse the HTML, and a plain error otherwise", async () => {
    const parseError = fakeTelegramFetch(() =>
      Response.json(
        {
          ok: false,
          error_code: 400,
          description: "Bad Request: can't parse entities: unclosed tag",
        },
        { status: 400 },
      ),
    );
    const parseSender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), {
      fetch: parseError.fetch,
    })!;
    await expect(parseSender.send("123", { text: "<b>x", format: "html" })).rejects.toBeInstanceOf(
      TelegramFormatError,
    );

    const tooLong = fakeTelegramFetch(() =>
      Response.json(
        { ok: false, error_code: 400, description: "Bad Request: message is too long" },
        { status: 400 },
      ),
    );
    const tooLongSender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), {
      fetch: tooLong.fetch,
    })!;
    await expect(
      tooLongSender.send("123", { text: "<b>x</b>", format: "html" }),
    ).rejects.toBeInstanceOf(TelegramFormatError);

    const rateLimited = fakeTelegramFetch(() =>
      Response.json(
        {
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 0",
          parameters: { retry_after: 0 },
        },
        { status: 429 },
      ),
    );
    const rateSender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), {
      fetch: rateLimited.fetch,
    })!;
    const error = await rateSender
      .send("123", { text: "<b>x</b>", format: "html" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TelegramFormatError);
    expect(String(error)).toContain("429");
    // It waited and tried again before giving up, as @anvia/telegram does.
    expect(rateLimited.calls.length).toBe(4);
  });

  it("waits out a rate limit and sends the formatted message once Telegram allows it", async () => {
    let limited = true;
    const { fetch, calls } = fakeTelegramFetch(() => {
      if (!limited) return undefined as unknown as Response;
      limited = false;
      return Response.json(
        { ok: false, error_code: 429, parameters: { retry_after: 0 } },
        { status: 429 },
      );
    });
    const sender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), { fetch })!;

    await sender.send("123", { text: "<b>Ringkasan Pagi</b>", format: "html" });

    expect(calls).toHaveLength(2);
  });

  it("counts a 200 answer as sent even when its body cannot be read", async () => {
    const { fetch, calls } = fakeTelegramFetch(() => new Response("<html>proxy</html>"));
    const sender = createTelegramSender({ TELEGRAM_BOT_TOKEN: "123:abc" }, vi.fn(), { fetch })!;

    await sender.send("123", { text: "<b>x</b>", format: "html" });

    expect(calls).toHaveLength(1);
  });
});

describe("deliverReport", () => {
  it("sends daily_brief and one approval card per pending recommendation to outlet managers and records sent", async () => {
    const state: FakeDbState = {
      reportRow: {
        id: DAILY_REPORT_ID,
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        businessDate: "2026-11-29",
        bodyText: "Ringkasan Pagi — Warung Nusantara",
        structuredData: sampleDailyStructuredData(),
      },
      recipientRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
      pendingRecRows: [
        {
          id: REC_PENDING_ID,
          itemName: "Ayam Bakar Madu",
          prepQty: 20,
          confidence: 0.75,
          targetDate: "2026-11-30",
        },
      ],
      deliveries: new Map(),
    };
    const db = makeFakeDb(state);
    const sent: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        sent.push({ to, message });
      },
    };

    await deliverReport({ db, reportId: DAILY_REPORT_ID, sender });

    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      to: "tg-mgr-1",
      message: { text: "Ringkasan Pagi — Warung Nusantara" },
    });
    expect(sent[1]?.to).toBe("tg-mgr-1");
    expect(sent[1]?.message.text).toContain("Ayam Bakar Madu");
    expect(sent[1]?.message.text).toContain("20 porsi");
    expect(sent[1]?.message.actions).toEqual([
      { id: recommendationActionId(REC_PENDING_ID, "a"), label: "Setuju" },
      { id: recommendationActionId(REC_PENDING_ID, "r"), label: "Tolak" },
    ]);

    const delivery = state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_1_ID}`);
    expect(delivery).toMatchObject({ status: "sent", attempts: 1, error: null });
    expect(delivery?.sentAt).toBeInstanceOf(Date);
  });

  it("sends each HTML part in order as formatted messages before the approval cards", async () => {
    const state: FakeDbState = {
      reportRow: {
        id: DAILY_REPORT_ID,
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        businessDate: "2026-11-29",
        bodyText: "Ringkasan Pagi — Warung Nusantara",
        bodyHtml: [
          "<b>Ringkasan Pagi</b>\n\n🗑️ <b>Waste Kemarin</b>",
          "🍳 <b>Rekomendasi Prep</b>",
        ],
        structuredData: sampleDailyStructuredData(),
      },
      recipientRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
      pendingRecRows: [
        {
          id: REC_PENDING_ID,
          itemName: "Ayam Bakar Madu",
          prepQty: 20,
          confidence: 0.75,
          targetDate: "2026-11-30",
        },
      ],
      deliveries: new Map(),
    };
    const sent: TelegramMessage[] = [];
    const sender: TelegramSender = {
      async send(_to, message) {
        sent.push(message);
      },
    };

    await deliverReport({ db: makeFakeDb(state), reportId: DAILY_REPORT_ID, sender });

    expect(sent.slice(0, 2)).toEqual([
      { text: "<b>Ringkasan Pagi</b>\n\n🗑️ <b>Waste Kemarin</b>", format: "html" },
      { text: "🍳 <b>Rekomendasi Prep</b>", format: "html" },
    ]);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.actions).toHaveLength(2);
    expect(sent[2]?.format).toBeUndefined();
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_1_ID}`)?.status).toBe("sent");
  });

  it("sends the rejected part and the rest without tags, never repeating parts already sent", async () => {
    const state: FakeDbState = {
      reportRow: {
        id: DAILY_REPORT_ID,
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        businessDate: "2026-11-29",
        bodyText: "Ringkasan Pagi — Warung Nusantara (plain)",
        bodyHtml: [
          "<b>Ringkasan Pagi</b>",
          "📈 <b>Lonjakan Waste</b>\n<i>Prep &lt; penjualan</i>",
          // A stray unescaped "<": only the renderer's own tags are removed, never the reader's text.
          "🍳 <b>Rekomendasi Prep</b>\nPrep <20 porsi, penjualan 35 porsi</i>",
        ],
        structuredData: sampleDailyStructuredData(),
      },
      recipientRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
      pendingRecRows: [],
      deliveries: new Map(),
    };
    const sent: TelegramMessage[] = [];
    const sender: TelegramSender = {
      async send(_to, message) {
        if (message.format === "html" && message.text.includes("Lonjakan")) {
          throw new TelegramFormatError("Bad Request: can't parse entities");
        }
        sent.push(message);
      },
    };
    const warn = vi.fn();

    await deliverReport({ db: makeFakeDb(state), reportId: DAILY_REPORT_ID, sender, log: warn });

    expect(sent).toEqual([
      { text: "<b>Ringkasan Pagi</b>", format: "html" },
      { text: "📈 Lonjakan Waste\nPrep < penjualan" },
      { text: "🍳 Rekomendasi Prep\nPrep <20 porsi, penjualan 35 porsi" },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_1_ID}`)).toMatchObject({
      status: "sent",
      attempts: 1,
      error: null,
    });
  });

  it("sends weekly_report strictly to owners with no approval cards and skips cleanly with warning when no owner has telegram_user_id", async () => {
    const warn = vi.fn();
    const sent: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        sent.push({ to, message });
      },
    };

    // Case 1: owner present
    const withOwner: FakeDbState = {
      reportRow: {
        id: WEEKLY_REPORT_ID,
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "weekly_report",
        businessDate: "2026-11-29",
        bodyText: "Laporan Mingguan Pemilik — Warung Nusantara",
        structuredData: { kind: "weekly_report" },
      },
      recipientRows: [{ id: OWNER_1_ID, telegramUserId: "tg-owner-1", name: "Rina" }],
      pendingRecRows: [],
      deliveries: new Map(),
    };
    await deliverReport({
      db: makeFakeDb(withOwner),
      reportId: WEEKLY_REPORT_ID,
      sender,
      log: warn,
    });
    expect(sent).toEqual([
      { to: "tg-owner-1", message: { text: "Laporan Mingguan Pemilik — Warung Nusantara" } },
    ]);
    expect(withOwner.deliveries.get(`${WEEKLY_REPORT_ID}:${OWNER_1_ID}`)?.status).toBe("sent");

    // Case 2: no owner with telegram_user_id -> skip gracefully without falling back to manager
    const noOwner: FakeDbState = {
      ...withOwner,
      recipientRows: [{ id: OWNER_1_ID, telegramUserId: null, name: "Rina" }],
      deliveries: new Map(),
    };
    await deliverReport({ db: makeFakeDb(noOwner), reportId: WEEKLY_REPORT_ID, sender, log: warn });
    expect(sent).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("skips already-sent recipients on retry after partial failure so no recipient is double-sent", async () => {
    const state: FakeDbState = {
      reportRow: {
        id: DAILY_REPORT_ID,
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        businessDate: "2026-11-29",
        bodyText: "Ringkasan Pagi — Warung Nusantara",
        structuredData: sampleDailyStructuredData(),
      },
      recipientRows: [
        { id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" },
        { id: MANAGER_2_ID, telegramUserId: "tg-mgr-2", name: "Sari" },
      ],
      pendingRecRows: [],
      deliveries: new Map(),
    };
    const db = makeFakeDb(state);
    let failMgr2 = true;
    const sentTo: string[] = [];
    const sender: TelegramSender = {
      async send(to) {
        if (to === "tg-mgr-2" && failMgr2) {
          throw new Error("Telegram 429 rate limit");
        }
        sentTo.push(to);
      },
    };

    // Attempt 1: mgr-1 succeeds, mgr-2 fails -> throws for BullMQ retry
    await expect(deliverReport({ db, reportId: DAILY_REPORT_ID, sender })).rejects.toThrow(
      /failed/i,
    );
    expect(sentTo).toEqual(["tg-mgr-1"]);
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_1_ID}`)).toMatchObject({
      status: "sent",
      attempts: 1,
    });
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_2_ID}`)).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "Telegram 429 rate limit",
    });

    // Attempt 2 (retry): mgr-1 is skipped, only mgr-2 is sent
    failMgr2 = false;
    await deliverReport({ db, reportId: DAILY_REPORT_ID, sender });
    expect(sentTo).toEqual(["tg-mgr-1", "tg-mgr-2"]);
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_1_ID}`)?.attempts).toBe(1);
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_2_ID}`)).toMatchObject({
      status: "sent",
      attempts: 2,
      error: null,
    });
  });

  it("skips delivery gracefully with a warning and records skipped when sender is undefined (TELEGRAM_BOT_TOKEN unset)", async () => {
    const state: FakeDbState = {
      reportRow: {
        id: DAILY_REPORT_ID,
        runId: RUN_ID,
        outletId: OUTLET_ID,
        kind: "daily_brief",
        businessDate: "2026-11-29",
        bodyText: "Ringkasan Pagi",
        structuredData: sampleDailyStructuredData(),
      },
      recipientRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
      pendingRecRows: [],
      deliveries: new Map(),
    };
    const warn = vi.fn();

    await deliverReport({
      db: makeFakeDb(state),
      reportId: DAILY_REPORT_ID,
      sender: undefined,
      log: warn,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(state.deliveries.get(`${DAILY_REPORT_ID}:${MANAGER_1_ID}`)?.status).toBe("skipped");
  });
});
