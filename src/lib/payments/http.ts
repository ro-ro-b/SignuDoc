import { NextResponse } from "next/server";
import {
  tenantContextOrNull,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { getClientIpAddress } from "../security/request.ts";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "../security/route-controls.ts";
import { configured } from "./flow.ts";
import type { Stripe } from "./stripe.ts";
export const noStore = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
};
export async function guestRoute(
  request: Request,
  key: string,
  run: (c: TenantContext, provider: Stripe) => Promise<NextResponse>,
) {
  const c = tenantContextOrNull(),
    provider = configured();
  if (!c || !provider)
    return NextResponse.json(
      { error: "Payment unavailable." },
      { status: 404, headers: noStore },
    );
  try {
    if (
      request.method === "POST" &&
      request.headers.get("origin") !== provider.binding.app
    )
      return NextResponse.json(
        { error: "Open the payment on this site." },
        { status: 403, headers: noStore },
      );
    const limit = await applyRateLimit({
      category: "agreement_payment",
      key: buildRateLimitKey([
        "agreement_payment",
        getClientIpAddress(request.headers),
        key,
      ]),
      request,
      limit: 40,
      windowMs: 600000,
    });
    if (limit) return limit;
    return await run(c, provider);
  } catch (e) {
    return NextResponse.json(
      {
        error:
          e instanceof TenantError
            ? e.message
            : "Payment could not be verified.",
      },
      { headers: noStore, status: e instanceof TenantError ? e.status : 409 },
    );
  }
}
