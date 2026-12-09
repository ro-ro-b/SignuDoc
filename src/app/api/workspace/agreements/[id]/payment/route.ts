import { z } from "zod";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { readTenantEnvelope } from "@/lib/dual-tenant/draft";
import {
  configured,
  draftReview,
  owner,
  paymentStatus,
  recordPayment,
  setTerms,
} from "@/lib/payments/flow";
import { currency, paymentForEnvelope } from "@/lib/payments/terms";
type Params = { params: Promise<{ id: string }> };
const action = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("terms"),
      amount: z.number().int(),
      currency,
      position: z.number().int(),
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      payerId: z.uuid(),
      confirm: z.literal(true),
    })
    .strict(),
  z.object({ action: z.literal("receipt"), confirm: z.literal(true) }).strict(),
]);
export const maxDuration = 60;
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  return tenantOwnerRead(req, {
    category: "agreement_payment_view",
    run: async ({ context, presence }) => {
      const provider = configured();
      if (!provider || provider.binding.workspace !== presence.workspace.id)
        return { enabled: false };
      await owner(context, presence, provider);
      if (
        !(await readTenantEnvelope(context.database, presence.workspace.id, id))
      )
        throw new TenantError("not_found", "Agreement unavailable.", 404);
      const p = await paymentForEnvelope(context.database, id);
      const draft = await draftReview(
        context.database,
        presence.workspace.id,
        id,
      );
      if (!p) return { enabled: true, payment: null, draft };
      return {
        enabled: true,
        draft,
        payment: {
          amount: p.amount,
          currency: p.currency,
          position: p.position,
          ...(await paymentStatus(context, context.database, p, provider)),
        },
      };
    },
  });
}
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  return tenantWrite(req, {
    category: "agreement_payment_change",
    run: async ({ context, presence, body }) => {
      const input = action.safeParse(body),
        provider = configured();
      if (!provider || !input.success)
        throw new TenantError(
          "invalid_request",
          "Confirm a supported test payment action.",
          400,
        );
      if (input.data.action === "receipt")
        return recordPayment(context, presence, id, provider);
      await setTerms(
        context,
        presence,
        id,
        input.data.amount,
        input.data.currency,
        input.data.position,
        { digest: input.data.digest, payerId: input.data.payerId },
        provider,
      );
      return { saved: true };
    },
  });
}
