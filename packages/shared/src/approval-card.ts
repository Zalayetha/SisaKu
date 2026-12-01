export type RecommendationDecision = "approved" | "rejected";

export type ApprovalCardAction = {
  readonly id: string;
  readonly label: string;
};

export type ApprovalCard = {
  readonly text: string;
  readonly actions?: readonly ApprovalCardAction[];
};

export type ApprovalCardInput = {
  recommendationId: string;
  itemName: string;
  targetDate: string;
  prepQty: number;
  usualPrepQty: number;
  changePct: number | null;
  confidence: number | null;
  reason: string | null;
};

export type DecidedCardInput = {
  itemName: string;
  targetDate: string;
  prepQty: number;
  decision: RecommendationDecision;
  deciderName: string;
};

/**
 * Action IDs for prep recommendation approvals: `r:<uuid>:a` (approve) / `r:<uuid>:r` (reject).
 * 40 bytes total, well within Telegram's 64-byte callback data limit (ADR 0020).
 */
export function recommendationActionId(recommendationId: string, code: "a" | "r"): string {
  return `r:${recommendationId}:${code}`;
}

export function parseRecommendationActionId(
  id: string,
): { recommendationId: string; decision: RecommendationDecision } | undefined {
  const match = /^r:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([ar])$/.exec(
    id,
  );
  if (!match) return undefined;
  return {
    recommendationId: match[1]!,
    decision: match[2] === "a" ? "approved" : "rejected",
  };
}

/** Renders one Bahasa Indonesia approval card with Setuju / Tolak inline actions (ADR 0020, ADR 0022). */
export function renderApprovalCard(input: ApprovalCardInput): ApprovalCard {
  const changeText =
    input.changePct === null
      ? "baru"
      : `${input.changePct > 0 ? "+" : ""}${input.changePct.toLocaleString("id-ID", { maximumFractionDigits: 1 })}%`;
  const lines = [
    `⚠️ Persetujuan Prep (${input.targetDate})`,
    input.itemName,
    `Rekomendasi: ${input.prepQty} porsi (biasa ${input.usualPrepQty} porsi, ${changeText})`,
  ];
  if (input.confidence !== null) {
    lines.push(`Keyakinan: ${Math.round(input.confidence * 100)}%`);
  }
  if (input.reason && input.reason.trim().length > 0) {
    lines.push(`Alasan: ${input.reason.trim()}`);
  }
  return {
    text: lines.join("\n"),
    actions: [
      { id: recommendationActionId(input.recommendationId, "a"), label: "Setuju" },
      { id: recommendationActionId(input.recommendationId, "r"), label: "Tolak" },
    ],
  };
}

/** Renders the settled card text after a manager or owner approves or rejects (no buttons). */
export function renderDecidedCard(input: DecidedCardInput): ApprovalCard {
  const header =
    input.decision === "approved"
      ? `✅ Disetujui oleh ${input.deciderName}`
      : `❌ Ditolak oleh ${input.deciderName}`;
  return {
    text: `${header}\n${input.itemName} (${input.targetDate}): ${input.prepQty} porsi`,
  };
}
