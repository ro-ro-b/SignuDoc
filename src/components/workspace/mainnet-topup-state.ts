import type { SignuDocApp } from "../../lib/signudoc-app.ts";
import {
  isFundingAmountCents,
  type CardFundingQuote,
} from "./mainnet-funding-quote.ts";

export type TopupReference = Pick<
  CardFundingQuote,
  "id" | "organizationId" | "usdAmountCents"
>;

export function topupReference(quote: TopupReference): TopupReference {
  const { id, organizationId, usdAmountCents } = quote;
  return { id, organizationId, usdAmountCents };
}

export function mainnetTopupStorageKey(
  app: SignuDocApp | null,
  organizationId: string,
): string {
  return `signudoc:${app ?? "legacy"}:mainnet:card-topup:${organizationId}`;
}

export function readStoredTopup(
  value: string | null,
  organizationId: string,
): TopupReference | null {
  try {
    const saved = JSON.parse(value ?? "null") as Partial<TopupReference> | null;
    if (
      typeof saved?.id === "string" &&
      saved.id.length > 0 &&
      saved.organizationId === organizationId &&
      isFundingAmountCents(saved.usdAmountCents)
    ) {
      return topupReference({
        id: saved.id,
        organizationId,
        usdAmountCents: saved.usdAmountCents,
      });
    }
  } catch {
    // An invalid reference cannot be checked.
  }
  return null;
}

export type TopupState = {
  state: string;
  paidAt: number | null;
  depositedAt: number | null;
  expiresAt: number | null;
};

function providerDate(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 8_640_000_000_000_000
    ? value
    : null;
}

export function readTopupState(
  payload: unknown,
  target: TopupReference,
): TopupState | null {
  if (typeof payload !== "object" || payload === null || !("topup" in payload))
    return null;
  const topup = payload.topup as Partial<
    TopupReference & Record<keyof TopupState, unknown>
  > | null;
  if (
    topup?.id !== target.id ||
    topup.organizationId !== target.organizationId ||
    topup.usdAmountCents !== target.usdAmountCents ||
    typeof topup.state !== "string" ||
    topup.state.length > 64 ||
    !/^[a-z0-9]+(?:[_-][a-z0-9]+)*$/i.test(topup.state)
  )
    return null;

  return {
    state: topup.state.toLowerCase(),
    paidAt: providerDate(topup.paidAt),
    depositedAt: providerDate(topup.depositedAt),
    expiresAt: providerDate(topup.expiresAt),
  };
}

export function topupStateLabel(topup: TopupState, checkedAt: number): string {
  switch (topup.state) {
    case "quoted":
      if (topup.expiresAt === null) return "Quote issued";
      return topup.expiresAt <= checkedAt
        ? "Quote expired"
        : "Awaiting payment";
    case "expired":
      return "Quote expired";
    case "completed":
    case "deposited":
    case "credited":
      return topup.depositedAt
        ? "Credit confirmed"
        : "Credit confirmation unavailable";
    case "paid":
      return topup.paidAt
        ? "Payment confirmed"
        : "Payment confirmation unavailable";
    default:
      return (
        topup.state[0].toUpperCase() +
        topup.state.slice(1).replace(/[_-]/g, " ")
      );
  }
}
