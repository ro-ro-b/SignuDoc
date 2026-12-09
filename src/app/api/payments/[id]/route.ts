import { NextResponse } from "next/server";
import { z } from "zod";
import {
  authorizePayer,
  checkout,
  payerIdentity,
  paymentStatus,
} from "@/lib/payments/flow";
import { readPayment } from "@/lib/payments/terms";
import { guestRoute, noStore } from "@/lib/payments/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
type Params = { params: Promise<{ id: string }> };
export const maxDuration = 60;
async function run(req: Request, { params }: Params) {
  const { id } = await params;
  return guestRoute(req, id, async (c, provider) => {
    const p = z.uuid().safeParse(id).success
      ? await readPayment(c.database, id)
      : null;
    if (
      !p ||
      p.workspace_id !== provider.binding.workspace ||
      p.account_id !== provider.binding.account
    )
      throw new TenantError(
        "forbidden",
        "Verified payer access is required.",
        403,
      );
    const cookie = req.headers.get("cookie");
    authorizePayer(p, await payerIdentity(c, c.database, p), cookie, c.now());
    if (req.method === "POST")
      return NextResponse.json(
        { url: await checkout(c, id, cookie, provider) },
        { headers: noStore },
      );
    return NextResponse.json(
      {
        amount: p.amount,
        currency: p.currency,
        ...(await paymentStatus(c, c.database, p, provider)),
      },
      { headers: noStore },
    );
  });
}
export { run as GET, run as POST };
