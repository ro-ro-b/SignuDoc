import { formatUnits, parseUnits } from "ethers";
import { z } from "zod";

import { DUAL_MAINNET_ORIGIN } from "./protocol.ts";

export const mainnetFeeUrl = `${DUAL_MAINNET_ORIGIN}/public/network/fees`;
const decimal = z.string().regex(/^\d{1,16}(?:\.\d{1,18})?$/);
const publicRate = z.object({
  total_fee: decimal,
  total_fee_wei: z.string().regex(/^\d{1,60}$/),
  token_price: decimal,
});
const unit = BigInt(10) ** BigInt(18);
const cent = unit / BigInt(100);

// Token totals are approximate; round only the displayed token quantity.
function rounded(value: bigint): string {
  const cents = (value + cent / BigInt(2)) / cent;
  return `${cents / BigInt(100)}.${(cents % BigInt(100)).toString().padStart(2, "0")}`;
}

function dollars(value: bigint): string {
  const [whole, fraction = ""] = formatUnits(value, 18).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}

export function signingEstimates(payload: unknown) {
  const result = publicRate.safeParse(payload);
  if (!result.success) return null;
  const usdPerAction = parseUnits(result.data.total_fee, 18);
  const tokensPerAction = BigInt(result.data.total_fee_wei);
  const tokenPrice = parseUnits(result.data.token_price, 18);
  if (usdPerAction <= 0 || tokensPerAction <= 0 || tokenPrice <= 0) return null;

  // One historical Mainnet mint carried an extra US cent; ordinary updates had
  // no surcharge. This assumption belongs to the illustration, never to consent.
  const issueExtraTokens = (cent * unit) / tokenPrice;
  return Array.from({ length: 10 }, (_, index) => {
    const signers = index + 1;
    const actions = BigInt(signers + 2);
    return {
      signers,
      usd: dollars(usdPerAction * actions + cent),
      tokens: rounded(tokensPerAction * actions + issueExtraTokens),
      issueUsd: dollars(usdPerAction + cent),
      signaturesUsd: dollars(usdPerAction * BigInt(signers)),
      sealUsd: dollars(usdPerAction),
    };
  });
}

export type SigningEstimates = NonNullable<ReturnType<typeof signingEstimates>>;

export async function readSigningEstimate() {
  try {
    const response = await fetch(mainnetFeeUrl, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return null;
    const estimates = signingEstimates(await response.json());
    if (!estimates) return null;
    return { estimates, checkedAt: new Date().toISOString() };
  } catch {
    return null;
  }
}
