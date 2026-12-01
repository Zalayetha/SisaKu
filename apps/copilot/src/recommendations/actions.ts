import { agentRuns, forecasts, menuItems, recommendations, users } from "@sisaku/db";
import { and, eq } from "drizzle-orm";
import type { CopilotUser, Db } from "../users";
import type { Card } from "../waste/card";
import { sendScore, type FeedbackScorer, type Log } from "../waste/feedback";
import { renderDecidedCard, type RecommendationDecision } from "@sisaku/shared";

export const APPROVAL_ROLE_REQUIRED_TEXT =
  "Hanya manajer atau pemilik outlet yang bisa menyetujui atau menolak rekomendasi prep.";
export const APPROVAL_WRONG_OUTLET_TEXT = "Rekomendasi ini bukan untuk outlet kamu.";
export const APPROVAL_NOT_FOUND_TEXT = "Rekomendasi prep tidak ditemukan.";
export const ALREADY_APPROVED_TEXT = "Rekomendasi ini sudah disetujui.";
export const ALREADY_REJECTED_TEXT = "Rekomendasi ini sudah ditolak.";
export const APPROVAL_NOT_REQUIRED_TEXT = "Rekomendasi ini tidak memerlukan persetujuan.";

export type RecommendationActionDeps = {
  db: Db;
  scorer: FeedbackScorer;
  log: Log;
};

export type RecommendationActionOutcome = { edit: Card } | { reply: string; edit?: Card };

function settledStatusText(
  status: "pending" | "approved" | "rejected" | "not_required" | undefined,
): string {
  switch (status) {
    case "approved":
      return ALREADY_APPROVED_TEXT;
    case "rejected":
      return ALREADY_REJECTED_TEXT;
    case "not_required":
      return APPROVAL_NOT_REQUIRED_TEXT;
    default:
      return APPROVAL_NOT_FOUND_TEXT;
  }
}

/**
 * Handles one tap on a prep recommendation approval card (`r:<id>:a|r`). Fixed code only — never
 * involves the LLM. Enforces same-outlet manager/owner role, atomic conditional UPDATE for
 * idempotency, in-place card edit, and best-effort Anvia Lens feedback scoring (ADR 0020).
 */
export async function handleRecommendationAction(
  input: {
    recommendationId: string;
    decision: RecommendationDecision;
    user: CopilotUser;
  },
  deps: RecommendationActionDeps,
): Promise<RecommendationActionOutcome> {
  const [row] = await deps.db
    .select({
      id: recommendations.id,
      status: recommendations.status,
      prepQty: recommendations.prepQty,
      outletId: forecasts.outletId,
      targetDate: forecasts.date,
      itemName: menuItems.name,
      traceId: agentRuns.traceId,
    })
    .from(recommendations)
    .innerJoin(forecasts, eq(forecasts.id, recommendations.forecastId))
    .innerJoin(menuItems, eq(menuItems.id, forecasts.itemId))
    .innerJoin(agentRuns, eq(agentRuns.id, recommendations.runId))
    .where(eq(recommendations.id, input.recommendationId))
    .limit(1);

  if (!row) return { reply: APPROVAL_NOT_FOUND_TEXT };
  if (row.outletId !== input.user.outletId) return { reply: APPROVAL_WRONG_OUTLET_TEXT };
  if (input.user.role !== "manager" && input.user.role !== "owner") {
    return { reply: APPROVAL_ROLE_REQUIRED_TEXT };
  }

  const updated = await deps.db
    .update(recommendations)
    .set({ status: input.decision, approvedBy: input.user.id })
    .where(
      and(eq(recommendations.id, input.recommendationId), eq(recommendations.status, "pending")),
    )
    .returning({ id: recommendations.id });

  if (updated.length === 0) {
    const [current] = await deps.db
      .select({
        status: recommendations.status,
        deciderName: users.name,
      })
      .from(recommendations)
      .leftJoin(users, eq(users.id, recommendations.approvedBy))
      .where(eq(recommendations.id, input.recommendationId))
      .limit(1);
    const reply = settledStatusText(current?.status);
    if (current?.status === "approved" || current?.status === "rejected") {
      return {
        reply,
        edit: renderDecidedCard({
          itemName: row.itemName,
          targetDate: row.targetDate,
          prepQty: row.prepQty,
          decision: current.status,
          deciderName: current.deciderName ?? "manajer",
        }),
      };
    }
    if (current?.status === "not_required") {
      return {
        reply,
        edit: {
          text: `${APPROVAL_NOT_REQUIRED_TEXT}\n${row.itemName} (${row.targetDate}): ${row.prepQty} porsi`,
        },
      };
    }
    return { reply };
  }

  const [decider] = await deps.db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.user.id))
    .limit(1);
  const deciderName = decider?.name ?? input.user.role;

  if (row.traceId) {
    await sendScore(deps.scorer, deps.log, {
      traceId: row.traceId,
      name: "recommendation_decision",
      value: input.decision === "approved" ? 1 : 0,
      metadata: {
        recommendation_id: input.recommendationId,
        user_id: input.user.id,
        decision: input.decision,
      },
    });
  }

  return {
    edit: renderDecidedCard({
      itemName: row.itemName,
      targetDate: row.targetDate,
      prepQty: row.prepQty,
      decision: input.decision,
      deciderName,
    }),
  };
}
