import { displayAmount, isBaseUnits, type DisplayAmount } from "./amount.ts";
import type { ClaimRow, ClaimState } from "./store.ts";

// How a faucet claim is described to the person who made it. Every state
// says plainly whether test DUAL was credited, and whether anything is
// still being settled.

export type ClaimTone = "accent" | "danger" | "neutral" | "success" | "warning";

export type ClaimView = {
  amount: DisplayAmount | null;
  balanceAfterClaim: DisplayAmount | null;
  balanceBefore: DisplayAmount | null;
  balanceReadback: DisplayAmount | null;
  /** Dual's claim answer and the balance read back afterwards disagree. */
  balancesDiffer: boolean;
  /** Something is still to be read back from Dual for this claim. */
  checkable: boolean;
  confirmedAt: number | null;
  dispatchedAt: number;
  explanation: string;
  id: string;
  label: string;
  nextClaimAt: number | null;
  /** Still to be settled: no other claim can start meanwhile. */
  open: boolean;
  organizationId: string;
  resolvedAt: number | null;
  state: ClaimState;
  tone: ClaimTone;
};

const DESCRIPTIONS: Record<
  ClaimState,
  { explanation: string; label: string; tone: ClaimTone }
> = {
  confirmed: {
    explanation:
      "Dual credited this claim, and the faucet now shows when the next one is due.",
    label: "Credited and confirmed",
    tone: "success",
  },
  cooldown: {
    explanation:
      "Dual answered that the faucet is not available right now. It allows one claim per organization every seven days, shared by every member. Nothing was credited by this request.",
    label: "Not credited",
    tone: "warning",
  },
  credited: {
    explanation:
      "Dual credited this claim. The faucet's own status has not confirmed it yet; check again to read it back.",
    label: "Credited",
    tone: "success",
  },
  dispatched: {
    explanation:
      "The claim was sent to Dual Sandbox once and is waiting for its answer. It is never sent again.",
    label: "Sending",
    tone: "accent",
  },
  not_applied: {
    explanation:
      "Dual still offers the faucet, so this claim did not take effect. Nothing was credited; you can claim again.",
    label: "Not credited",
    tone: "neutral",
  },
  rejected: {
    explanation: "Dual refused this claim. Nothing was credited.",
    label: "Refused",
    tone: "danger",
  },
  uncertain: {
    explanation:
      "Dual did not answer clearly. The claim is never sent again: check with Dual to find out whether it was credited.",
    label: "Not known yet",
    tone: "warning",
  },
};

function amountOrNull(value: string | null): DisplayAmount | null {
  return value !== null && isBaseUnits(value) ? displayAmount(value) : null;
}

export function claimView(claim: ClaimRow): ClaimView {
  const description = DESCRIPTIONS[claim.state];
  const balanceAfterClaim = amountOrNull(claim.balanceAfter);
  const balanceReadback = amountOrNull(claim.balanceReadback);

  return {
    amount: amountOrNull(claim.amount),
    balanceAfterClaim,
    balanceBefore: amountOrNull(claim.balanceBefore),
    balanceReadback,
    balancesDiffer:
      balanceAfterClaim !== null &&
      balanceReadback !== null &&
      balanceAfterClaim.baseUnits !== balanceReadback.baseUnits,
    checkable:
      claim.state === "dispatched" ||
      claim.state === "uncertain" ||
      claim.state === "credited",
    confirmedAt: claim.confirmedAt,
    dispatchedAt: claim.dispatchedAt,
    explanation: claim.detail
      ? `${description.explanation} ${claim.detail}`
      : description.explanation,
    id: claim.id,
    label: description.label,
    nextClaimAt: claim.nextClaimAt,
    open: claim.state === "dispatched" || claim.state === "uncertain",
    organizationId: claim.organizationId,
    resolvedAt: claim.resolvedAt,
    state: claim.state,
    tone: description.tone,
  };
}
