import { describe, expect, it, vi } from "vitest";
import type { TelegramMessage, TelegramSender } from "./delivery";
import {
  deliverFailedRunAlert,
  formatFailedRunAlert,
  summarizeFailureReason,
} from "./failure-alert";
import type { Db } from "./runs";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const OUTLET_ID = "22222222-2222-4222-8222-222222222222";
const MANAGER_1_ID = "44444444-4444-4444-8444-444444444441";
const MANAGER_2_ID = "44444444-4444-4444-8444-444444444442";

type FakeAlertDbState = {
  runRow: {
    id: string;
    outletId: string;
    outletName: string;
    businessDate: string | null;
    status: "running" | "succeeded" | "failed";
    error: string | null;
  } | null;
  failedStepRow: {
    step: "ingest" | "analyze" | "forecast" | "recommend" | "report";
    error: string | null;
  } | null;
  managerRows: Array<{
    id: string;
    telegramUserId: string | null;
    name: string;
  }>;
};

function makeFakeDb(state: FakeAlertDbState): Db {
  const selectImpl = (fields?: Record<string, unknown>) => ({
    from: () => {
      const keys = fields ? Object.keys(fields) : [];
      const resolveRows = () => {
        if (keys.includes("outletName")) {
          return Promise.resolve(state.runRow ? [state.runRow] : []);
        }
        if (keys.includes("step")) {
          return Promise.resolve(state.failedStepRow ? [state.failedStepRow] : []);
        }
        if (keys.includes("telegramUserId")) {
          return Promise.resolve(
            state.managerRows.filter(
              (r) => typeof r.telegramUserId === "string" && r.telegramUserId.trim().length > 0,
            ),
          );
        }
        return Promise.resolve([]);
      };
      const chain = {
        innerJoin: () => chain,
        where: () => {
          const result = resolveRows();
          return Object.assign(result, {
            orderBy: () => resolveRows(),
            limit: () => resolveRows(),
          });
        },
      };
      return chain;
    },
  });

  return { select: vi.fn(selectImpl) } as unknown as Db;
}

describe("summarizeFailureReason", () => {
  it("never leaks stack traces, SQL, or credentials in the returned summary", () => {
    const raw =
      "postgres://admin:supersecret@db.internal:5432/sisaku failed\n" +
      'Error: relation "reports" does not exist\n' +
      "    at query (/app/packages/db/src/index.ts:42:11)\n" +
      "    at async runStep (/app/apps/worker/src/worker.ts:192:7)";
    const summary = summarizeFailureReason(raw);

    expect(summary).not.toContain("supersecret");
    expect(summary).not.toContain("postgres://");
    expect(summary).not.toContain("at query");
    expect(summary).not.toContain("/app/");
    expect(summary).not.toContain("relation");
    expect(summary.length).toBeGreaterThan(10);
  });

  it("maps timeout, verification, model/tool, fallback, and unknown failures to safe Bahasa Indonesia summaries", () => {
    expect(summarizeFailureReason("Step report reached its time limit of 60000 ms")).toContain(
      "batas waktu",
    );
    expect(summarizeFailureReason("Report verification mismatch: waste_kg differed")).toContain(
      "Verifikasi",
    );
    expect(summarizeFailureReason("OpenAI 429 rate limit exceeded")).toContain("AI");
    expect(summarizeFailureReason("model down; its fallback failed: ECONNRESET")).toContain(
      "cadangan",
    );
    expect(summarizeFailureReason(null)).toContain("kesalahan sistem");
  });
});

describe("formatFailedRunAlert", () => {
  it("renders a concise Bahasa Indonesia alert with outlet name, business date, failed step, and safe reason", () => {
    const text = formatFailedRunAlert({
      outletName: "Warung Nusantara",
      businessDate: "2026-11-30",
      failedStep: "report",
      rawError: "Step report reached its time limit of 60000 ms\n    at worker.ts:95:11",
    });

    expect(text).toContain("Warung Nusantara");
    expect(text).toContain("2026-11-30");
    expect(text).toContain("Laporan (report)");
    expect(text).toContain("batas waktu");
    expect(text).not.toContain("worker.ts:95");
  });
});

describe("deliverFailedRunAlert", () => {
  it("sends the Bahasa Indonesia failure alert to all outlet managers with a telegram_user_id", async () => {
    const state: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "failed",
        error: "report: Report verification mismatch",
      },
      failedStepRow: {
        step: "report",
        error:
          "Report verification mismatch\n    at verifyReportNumbers (/app/report-verify.ts:88)",
      },
      managerRows: [
        { id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" },
        { id: MANAGER_2_ID, telegramUserId: "tg-mgr-2", name: "Sari" },
      ],
    };

    const sent: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        sent.push({ to, message });
      },
    };

    await deliverFailedRunAlert({ db: makeFakeDb(state), runId: RUN_ID, sender });

    expect(sent).toHaveLength(2);
    expect(sent.map((m) => m.to)).toEqual(["tg-mgr-1", "tg-mgr-2"]);
    expect(sent[0]?.message.text).toContain("Warung Nusantara");
    expect(sent[0]?.message.text).toContain("2026-11-30");
    expect(sent[0]?.message.text).toContain("report");
    expect(sent[0]?.message.text).toContain("Verifikasi");
    expect(sent[0]?.message.text).not.toContain("report-verify.ts");
  });

  it("skips gracefully with a warning when TELEGRAM_BOT_TOKEN is unset (sender is undefined)", async () => {
    const state: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "failed",
        error: "analyze: boom",
      },
      failedStepRow: { step: "analyze", error: "boom" },
      managerRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
    };
    const warn = vi.fn();

    await expect(
      deliverFailedRunAlert({ db: makeFakeDb(state), runId: RUN_ID, sender: undefined, log: warn }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("skips gracefully with a warning when no outlet manager has a telegram_user_id", async () => {
    const state: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "failed",
        error: "analyze: boom",
      },
      failedStepRow: { step: "analyze", error: "boom" },
      managerRows: [{ id: MANAGER_1_ID, telegramUserId: null, name: "Budi" }],
    };
    const warn = vi.fn();
    const send = vi.fn();

    await expect(
      deliverFailedRunAlert({
        db: makeFakeDb(state),
        runId: RUN_ID,
        sender: { send },
        log: warn,
      }),
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("isolates per-recipient send errors so one bad chat ID does not block other managers", async () => {
    const state: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "failed",
        error: "report: timeout",
      },
      failedStepRow: { step: "report", error: "timeout" },
      managerRows: [
        { id: MANAGER_1_ID, telegramUserId: "tg-bad", name: "Budi" },
        { id: MANAGER_2_ID, telegramUserId: "tg-good", name: "Sari" },
      ],
    };
    const warn = vi.fn();
    const deliveredTo: string[] = [];
    const sender: TelegramSender = {
      async send(to) {
        if (to === "tg-bad") throw new Error("chat not found");
        deliveredTo.push(to);
      },
    };

    await expect(
      deliverFailedRunAlert({ db: makeFakeDb(state), runId: RUN_ID, sender, log: warn }),
    ).resolves.toBeUndefined();
    expect(deliveredTo).toEqual(["tg-good"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("rethrows when all recipients fail so BullMQ can retry transient Telegram outages", async () => {
    const state: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "failed",
        error: "report: timeout",
      },
      failedStepRow: { step: "report", error: "timeout" },
      managerRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
    };
    const sender: TelegramSender = {
      async send() {
        throw new Error("Telegram 503 unavailable");
      },
    };

    await expect(
      deliverFailedRunAlert({ db: makeFakeDb(state), runId: RUN_ID, sender, log: vi.fn() }),
    ).rejects.toThrow(/failed/i);
  });

  it("skips when the run is not in failed status", async () => {
    const state: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "succeeded",
        error: null,
      },
      failedStepRow: null,
      managerRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
    };
    const send = vi.fn();
    const warn = vi.fn();

    await deliverFailedRunAlert({
      db: makeFakeDb(state),
      runId: RUN_ID,
      sender: { send },
      log: warn,
    });
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("falls back to inferring failed step from agent_runs.error or unknown when no failed pipeline_jobs row is found", async () => {
    const sent: Array<{ to: string; message: TelegramMessage }> = [];
    const sender: TelegramSender = {
      async send(to, message) {
        sent.push({ to, message });
      },
    };

    const inferredState: FakeAlertDbState = {
      runRow: {
        id: RUN_ID,
        outletId: OUTLET_ID,
        outletName: "Warung Nusantara",
        businessDate: "2026-11-30",
        status: "failed",
        error: "forecast: model timeout",
      },
      failedStepRow: null,
      managerRows: [{ id: MANAGER_1_ID, telegramUserId: "tg-mgr-1", name: "Budi" }],
    };

    await deliverFailedRunAlert({ db: makeFakeDb(inferredState), runId: RUN_ID, sender });
    expect(sent[0]?.message.text).toContain("Prakiraan (forecast)");
    expect(sent[0]?.message.text).toContain("batas waktu");

    const unknownState: FakeAlertDbState = {
      ...inferredState,
      runRow: { ...inferredState.runRow!, error: "unexpected failure" },
    };
    await deliverFailedRunAlert({ db: makeFakeDb(unknownState), runId: RUN_ID, sender });
    expect(sent[1]?.message.text).toContain("Tahap gagal: Tidak diketahui");
  });
});
