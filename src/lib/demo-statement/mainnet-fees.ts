import { formatUnits } from "ethers";
import { z } from "zod";
import {
  outcomeError,
  withSession,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import { parseBalanceAmount } from "../dual-tenant/contract.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import type { DocumentType } from "./policy.ts";

export const MAINNET_DOCUMENT_ISSUANCE = "document_issuance";
export const MAINNET_DOCUMENT_LIMITS = { templates: 1, mints: 1 } as const;

const decimal = z.string().regex(/^\d{1,16}(?:\.\d{1,18})?$/);
const rateSchema = z
  .object({
    total_fee: decimal,
    total_fee_wei: z.string().regex(/^\d{1,60}$/),
    token_price: decimal,
  })
  .refine(
    (value) =>
      BigInt(value.total_fee_wei) > BigInt(0) &&
      Number(value.total_fee) > 0 &&
      Number(value.token_price) > 0,
  )
  .transform((value) => ({
    usdPerAction: value.total_fee,
    baseUnitsPerAction: value.total_fee_wei,
    tokenPriceUsd: value.token_price,
  }));

export type MainnetDocumentRate = z.output<typeof rateSchema>;

export function mainnetDocumentIntent(input: {
  requestId: string;
  documentType: DocumentType;
  fileSha256: string;
  privateTitle?: string;
  issuer: string;
  rate: MainnetDocumentRate;
}) {
  return {
    requestId: input.requestId,
    documentType: input.documentType,
    fileSha256: input.fileSha256,
    privateTitle: input.privateTitle || null,
    issuer: input.issuer,
    custody: "issuer-held",
    limits: MAINNET_DOCUMENT_LIMITS,
    rate: input.rate,
  };
}

export async function readMainnetDocumentPricing(
  context: TenantContext,
  presence: SenderPresence,
) {
  const [rate, balance] = await Promise.all([
    callTenantDual(
      "readNetworkFees",
      { credential: { kind: "none" } },
      context.transport,
    ),
    withSession(
      context,
      presence,
      "readBalance",
      { params: { organizationId: presence.workspace.organizationId } },
      { read: true },
    ),
  ]);
  const parsed = rate.kind === "ok" ? rateSchema.safeParse(rate.json) : null;
  if (!parsed?.success) {
    throw new TenantError(
      "not_ready",
      "The current Mainnet network fee rate is unavailable. Review the fees again before publishing.",
      409,
    );
  }
  if (balance.kind !== "ok")
    throw outcomeError(balance, "reading the organization's Mainnet balance");
  const units = parseBalanceAmount(balance.json);
  if (units < BigInt(parsed.data.baseUnitsPerAction)) {
    throw new TenantError(
      "not_ready",
      "This organization's Mainnet balance is below the current published network fee rate.",
      409,
    );
  }
  return {
    rate: parsed.data,
    networkFeeRate: {
      ...parsed.data,
      dualPerAction: formatUnits(parsed.data.baseUnitsPerAction, 18),
      checkedAt: new Date(context.now()).toISOString(),
    },
    organizationBalance: {
      baseUnits: units.toString(),
      dual: formatUnits(units, 18),
    },
  };
}
