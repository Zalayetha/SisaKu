import { randomUUID } from "node:crypto";
import { validateChannelMessage, type ChannelActionEvent } from "@anvia/channel";
import type { CompletionModel } from "@anvia/core";
import type { AgentObserver } from "@anvia/core/observability";
import { agentRuns, forecasts, NIGHTLY_PIPELINE_AGENT, recommendations, users } from "@sisaku/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ids, setupTestDb, testDbUrl } from "../../../../packages/kitchen-mcp/src/test-fixture";
import { ChatHistory } from "../history";
import type { FeedbackScorer } from "../waste/feedback";
import { FakePhotoStore, RecordingRenderer, RecordingScorer } from "../testing/fakes";
import { createTurnHandler, unregisteredReply } from "../turn";
import { createUserLookup, type Db } from "../users";
import {
  ALREADY_APPROVED_TEXT,
  ALREADY_REJECTED_TEXT,
  APPROVAL_NOT_FOUND_TEXT,
  APPROVAL_NOT_REQUIRED_TEXT,
  APPROVAL_ROLE_REQUIRED_TEXT,
  APPROVAL_WRONG_OUTLET_TEXT,
} from "./actions";
import {
  parseRecommendationActionId,
  recommendationActionId,
  renderApprovalCard,
} from "@sisaku/shared";

const TELEGRAM_MANAGER_A = "2001";
const TELEGRAM_OWNER_A = "2002";
const TELEGRAM_STAFF_A = "2003";
const TELEGRAM_MANAGER_B = "2004";
const TELEGRAM_STRANGER = "9999";

const NO_MODEL: CompletionModel = {
  provider: "stub",
  modelId: "none",
  capabilities: {
    streaming: false,
    tools: true,
    toolChoice: false,
    imageInput: false,
    documentInput: false,
    outputSchema: false,
    reasoning: false,
  },
  completion: () => Promise.reject(new Error("Approval actions must never call the LLM")),
};

const NO_OBSERVER: AgentObserver = {
  startRun: () => {
    throw new Error("Approval actions must never start an LLM agent run");
  },
};

function actionEvent(actionId: string, senderId: string, messageId = "msg-1"): ChannelActionEvent {
  return {
    type: "action",
    id: `act-${randomUUID()}`,
    platform: "telegram",
    conversation: { id: `chat-${senderId}`, kind: "direct" },
    sender: { id: senderId, displayName: "Tester", bot: false },
    actionId,
    messageId,
    raw: {},
  };
}

describe("Approval card renderer", () => {
  it("renders a valid @anvia/channel card with Setuju/Tolak buttons within Telegram's 64-byte callback limit", () => {
    const recId = randomUUID();
    const longItemName = "A".repeat(120);
    const card = renderApprovalCard({
      recommendationId: recId,
      itemName: longItemName,
      targetDate: "2026-06-06",
      prepQty: 65,
      usualPrepQty: 40,
      changePct: 62.5,
      confidence: 0.9,
      reason: "Holiday demand surge expected",
    });

    expect(() =>
      validateChannelMessage({
        text: card.text,
        ...(card.actions ? { actions: [...card.actions] } : {}),
      }),
    ).not.toThrow();

    expect(card.actions).toEqual([
      { id: recommendationActionId(recId, "a"), label: "Setuju" },
      { id: recommendationActionId(recId, "r"), label: "Tolak" },
    ]);
    for (const action of card.actions ?? []) {
      expect(Buffer.byteLength(action.id, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(parseRecommendationActionId(card.actions![0]!.id)).toEqual({
      recommendationId: recId,
      decision: "approved",
    });
    expect(parseRecommendationActionId(card.actions![1]!.id)).toEqual({
      recommendationId: recId,
      decision: "rejected",
    });
    expect(card.text).toContain("2026-06-06");
    expect(card.text).toContain("65 porsi");
    expect(card.text).toContain("40 porsi");
    expect(card.text).toContain("+62,5%");
    expect(card.text).toContain("90%");
    expect(card.text).toContain("Holiday demand surge expected");

    const newItemCard = renderApprovalCard({
      recommendationId: recId,
      itemName: "Soto Ayam",
      targetDate: "2026-06-06",
      prepQty: 15,
      usualPrepQty: 0,
      changePct: null,
      confidence: 0.4,
      reason: null,
    });
    expect(newItemCard.text).toContain("baru");
    expect(newItemCard.text).not.toContain("Alasan:");
  });
});

describe.skipIf(!testDbUrl)("Recommendation approval handler (createTurnHandler seam)", () => {
  let db: Db;
  let pool: Awaited<ReturnType<typeof setupTestDb>>["pool"];
  let managerAId: string;
  let ownerAId: string;
  let staffAId: string;
  let managerBId: string;

  beforeAll(async () => {
    ({ db, pool } = await setupTestDb());
    managerAId = randomUUID();
    ownerAId = randomUUID();
    staffAId = randomUUID();
    managerBId = randomUUID();
    await db.insert(users).values([
      {
        id: managerAId,
        outletId: ids.outletA,
        name: "Rina Manajer",
        telegramUserId: TELEGRAM_MANAGER_A,
        role: "manager",
      },
      {
        id: ownerAId,
        outletId: ids.outletA,
        name: "Budi Pemilik",
        telegramUserId: TELEGRAM_OWNER_A,
        role: "owner",
      },
      {
        id: staffAId,
        outletId: ids.outletA,
        name: "Siti Staf",
        telegramUserId: TELEGRAM_STAFF_A,
        role: "staff",
      },
      {
        id: managerBId,
        outletId: ids.outletB,
        name: "Agus Outlet B",
        telegramUserId: TELEGRAM_MANAGER_B,
        role: "manager",
      },
    ]);
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function seedRecommendation(
    status: "pending" | "approved" | "rejected" | "not_required" = "pending",
    approvedBy: string | null = null,
  ) {
    const runId = randomUUID();
    const traceId = randomUUID().replaceAll("-", "");
    const forecastId = randomUUID();
    const recId = randomUUID();

    await db.insert(agentRuns).values({
      id: runId,
      agent: NIGHTLY_PIPELINE_AGENT,
      trigger: "manual",
      status: "succeeded",
      traceId,
      outletId: ids.outletA,
      businessDate: "2026-06-05",
    });
    await db.insert(forecasts).values({
      id: forecastId,
      runId,
      outletId: ids.outletA,
      itemId: ids.nasi,
      date: "2026-06-06",
      baselineQty: 100,
      adjustedQty: 140,
      reason: "Holiday surge",
      model: "gpt-5.6-luna",
    });
    await db.insert(recommendations).values({
      id: recId,
      runId,
      forecastId,
      prepQty: 140,
      confidence: 0.9,
      status,
      approvedBy,
    });
    return { runId, traceId, forecastId, recId };
  }

  function makeHandler<S extends FeedbackScorer = RecordingScorer>(
    scorer: S = new RecordingScorer() as unknown as S,
  ) {
    const logs: unknown[] = [];
    const handleTurn = createTurnHandler({
      lookupUser: createUserLookup(db),
      db,
      servers: [],
      model: NO_MODEL,
      observer: NO_OBSERVER,
      history: new ChatHistory(),
      photos: new FakePhotoStore(),
      scorer,
      charts: new RecordingRenderer(),
      log: (msg, err) => logs.push([msg, err]),
    });
    return { handleTurn, scorer, logs };
  }

  it("approves a pending recommendation for a same-outlet manager, edits the card, and records Lens score = 1", async () => {
    const { recId, traceId } = await seedRecommendation("pending");
    const { handleTurn, scorer } = makeHandler();

    const result = await handleTurn(
      actionEvent(recommendationActionId(recId, "a"), TELEGRAM_MANAGER_A, "msg-approve"),
      {},
    );

    expect(result.type).toBe("edit");
    if (result.type === "edit") {
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0]!.messageId).toBe("msg-approve");
      expect(result.edits[0]!.actions).toBeUndefined();
      expect(result.edits[0]!.text).toContain("Disetujui oleh Rina Manajer");
      expect(result.edits[0]!.text).toContain("Nasi Putih");
      expect(result.edits[0]!.text).toContain("140 porsi");
    }

    const [row] = await db.select().from(recommendations).where(eq(recommendations.id, recId));
    expect(row).toMatchObject({ status: "approved", approvedBy: managerAId });

    expect(scorer.scores).toEqual([
      {
        traceId,
        name: "recommendation_decision",
        value: 1,
        metadata: {
          recommendation_id: recId,
          user_id: managerAId,
          decision: "approved",
        },
      },
    ]);
  });

  it("rejects a pending recommendation for a same-outlet owner, edits the card, and records Lens score = 0", async () => {
    const { recId, traceId } = await seedRecommendation("pending");
    const { handleTurn, scorer } = makeHandler();

    const result = await handleTurn(
      actionEvent(recommendationActionId(recId, "r"), TELEGRAM_OWNER_A, "msg-reject"),
      {},
    );

    expect(result.type).toBe("edit");
    if (result.type === "edit") {
      expect(result.edits[0]!.messageId).toBe("msg-reject");
      expect(result.edits[0]!.actions).toBeUndefined();
      expect(result.edits[0]!.text).toContain("Ditolak oleh Budi Pemilik");
    }

    const [row] = await db.select().from(recommendations).where(eq(recommendations.id, recId));
    expect(row).toMatchObject({ status: "rejected", approvedBy: ownerAId });

    expect(scorer.scores).toEqual([
      {
        traceId,
        name: "recommendation_decision",
        value: 0,
        metadata: {
          recommendation_id: recId,
          user_id: ownerAId,
          decision: "rejected",
        },
      },
    ]);
  });

  it("refuses staff, cross-outlet managers, and unregistered users without mutating DB or scoring", async () => {
    const { recId } = await seedRecommendation("pending");
    const { handleTurn, scorer } = makeHandler();

    const staffRes = await handleTurn(
      actionEvent(recommendationActionId(recId, "a"), TELEGRAM_STAFF_A),
      {},
    );
    expect(staffRes).toEqual({ type: "reply", text: APPROVAL_ROLE_REQUIRED_TEXT });

    const crossOutletRes = await handleTurn(
      actionEvent(recommendationActionId(recId, "a"), TELEGRAM_MANAGER_B),
      {},
    );
    expect(crossOutletRes).toEqual({ type: "reply", text: APPROVAL_WRONG_OUTLET_TEXT });

    const strangerRes = await handleTurn(
      actionEvent(recommendationActionId(recId, "a"), TELEGRAM_STRANGER),
      {},
    );
    expect(strangerRes).toEqual({ type: "reply", text: unregisteredReply(TELEGRAM_STRANGER) });

    const [row] = await db.select().from(recommendations).where(eq(recommendations.id, recId));
    expect(row).toMatchObject({ status: "pending", approvedBy: null });
    expect(scorer.scores).toHaveLength(0);
  });

  it("handles already-approved, already-rejected, not_required, and unknown IDs idempotently", async () => {
    const approved = await seedRecommendation("approved", managerAId);
    const rejected = await seedRecommendation("rejected", ownerAId);
    const notReq = await seedRecommendation("not_required", null);
    const { handleTurn, scorer } = makeHandler();

    const approvedRes = await handleTurn(
      actionEvent(recommendationActionId(approved.recId, "r"), TELEGRAM_MANAGER_A, "m-approved"),
      {},
    );
    expect(approvedRes).toMatchObject({
      type: "reply",
      text: ALREADY_APPROVED_TEXT,
      edits: [
        { messageId: "m-approved", text: expect.stringContaining("Disetujui oleh Rina Manajer") },
      ],
    });
    if (approvedRes.type === "reply") {
      expect(approvedRes.edits?.[0]?.actions).toBeUndefined();
    }

    const rejectedRes = await handleTurn(
      actionEvent(recommendationActionId(rejected.recId, "a"), TELEGRAM_MANAGER_A, "m-rejected"),
      {},
    );
    expect(rejectedRes).toMatchObject({
      type: "reply",
      text: ALREADY_REJECTED_TEXT,
      edits: [
        { messageId: "m-rejected", text: expect.stringContaining("Ditolak oleh Budi Pemilik") },
      ],
    });
    if (rejectedRes.type === "reply") {
      expect(rejectedRes.edits?.[0]?.actions).toBeUndefined();
    }

    const notReqRes = await handleTurn(
      actionEvent(recommendationActionId(notReq.recId, "a"), TELEGRAM_MANAGER_A, "m-notreq"),
      {},
    );
    expect(notReqRes).toMatchObject({
      type: "reply",
      text: APPROVAL_NOT_REQUIRED_TEXT,
      edits: [{ messageId: "m-notreq", text: expect.stringContaining(APPROVAL_NOT_REQUIRED_TEXT) }],
    });
    if (notReqRes.type === "reply") {
      expect(notReqRes.edits?.[0]?.actions).toBeUndefined();
    }

    expect(
      await handleTurn(
        actionEvent(recommendationActionId(randomUUID(), "a"), TELEGRAM_MANAGER_A),
        {},
      ),
    ).toEqual({ type: "reply", text: APPROVAL_NOT_FOUND_TEXT });

    // Original statuses unchanged and zero Lens scores emitted.
    const [aRow] = await db
      .select()
      .from(recommendations)
      .where(eq(recommendations.id, approved.recId));
    expect(aRow).toMatchObject({ status: "approved", approvedBy: managerAId });
    expect(scorer.scores).toHaveLength(0);
  });

  it("still succeeds and edits the card when Lens scoring fails", async () => {
    const { recId } = await seedRecommendation("pending");
    const failingScorer: FeedbackScorer = {
      score: () => Promise.reject(new Error("Lens unavailable")),
    };
    const { handleTurn, logs } = makeHandler(failingScorer);

    const result = await handleTurn(
      actionEvent(recommendationActionId(recId, "a"), TELEGRAM_MANAGER_A, "msg-lens-err"),
      {},
    );

    expect(result.type).toBe("edit");
    const [row] = await db.select().from(recommendations).where(eq(recommendations.id, recId));
    expect(row).toMatchObject({ status: "approved", approvedBy: managerAId });
    expect(logs.length).toBeGreaterThan(0);
  });

  it("handles concurrent taps from manager and owner atomically with a single decision and score", async () => {
    const { recId } = await seedRecommendation("pending");
    const scorer = new RecordingScorer();
    const { handleTurn } = makeHandler(scorer);

    const results = await Promise.all([
      handleTurn(actionEvent(recommendationActionId(recId, "a"), TELEGRAM_MANAGER_A, "m1"), {}),
      handleTurn(actionEvent(recommendationActionId(recId, "r"), TELEGRAM_OWNER_A, "m2"), {}),
    ]);

    const types = results.map((r) => r.type).sort();
    expect(types).toEqual(["edit", "reply"]);
    expect(scorer.scores).toHaveLength(1);
  });
});
