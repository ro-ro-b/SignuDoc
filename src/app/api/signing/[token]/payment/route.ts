import { NextResponse } from "next/server";
import { z } from "zod";
import { guestRoute, noStore } from "@/lib/payments/http";
import { payerChallenge } from "@/lib/payments/guest";
import { viaToken } from "@/lib/payments/flow";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { hashOpaqueToken } from "@/lib/services/opaque-tokens";
export async function POST(
  req: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  return guestRoute(req, hashOpaqueToken(token), async (c, provider) => {
    const requested = z
      .discriminatedUnion("action", [
        z.object({ action: z.literal("request") }).strict(),
        z
          .object({
            action: z.literal("verify"),
            code: z.string().regex(/^\d{6}$/),
          })
          .strict(),
      ])
      .safeParse(await req.json().catch(() => null));
    if (!requested.success)
      throw new TenantError("invalid_request", "Choose an access check.", 400);
    const p = await viaToken(c, token);
    if (
      !p ||
      p.workspace_id !== provider.binding.workspace ||
      p.account_id !== provider.binding.account
    )
      throw new TenantError("forbidden", "Payment unavailable.", 403);
    const result = await payerChallenge(
        c,
        token,
        provider,
        requested.data.action === "verify" ? requested.data.code : undefined,
      ),
      res = NextResponse.json({ id: result.id }, { headers: noStore });
    if (result.cookie)
      res.cookies.set(result.cookie.name, result.cookie.value, {
        httpOnly: true,
        sameSite: "lax",
        secure: provider.binding.app.startsWith("https:"),
        path: "/",
        maxAge: result.cookie.maxAge,
      });
    return res;
  });
}
