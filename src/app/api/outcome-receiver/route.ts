import { outcomesAvailable } from "@/lib/agent-outcomes/available";
import {
  authenticDelivery,
  parseDelivery,
  receiveOutcome,
} from "@/lib/agent-outcomes/receiver";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import { tenantErrorResponse } from "@/lib/dual-tenant/http";
import {
  clientAddress,
  limitRequest,
  NO_STORE,
  readJsonObject,
} from "@/lib/dual-workspace/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export async function POST(request: Request) {
  if (!outcomesAvailable() || process.env.SIGNUDOC_RECEIVER_DESK !== "1")
    return new Response(null, { status: 404 });
  const context = requireTenantContext();
  try {
    const signature = request.headers.get("x-signudoc-delivery");
    if (!signature || !/^[a-f0-9]{64}$/.test(signature))
      return Response.json(
        { error: "Delivery credential required." },
        { status: 401, headers: NO_STORE },
      );
    const blocked = await limitRequest(request, [
      {
        category: "outcome_receiver",
        key: [clientAddress(request)],
        limit: 90,
        windowMs: 60000,
      },
    ]);
    if (blocked) return blocked;
    const raw = await readJsonObject(request, 100_000);
    if (!authenticDelivery(context.key.key, raw, signature))
      return Response.json(
        { error: "Delivery could not be authenticated." },
        { status: 401, headers: NO_STORE },
      );
    const envelope = parseDelivery(raw);
    const confirmation = await receiveOutcome(context, envelope);
    return Response.json(
      {
        approvalId: envelope.approval.approvalId,
        deliverableSha256: envelope.approval.deliverableSha256,
        confirmation,
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    return tenantErrorResponse(error, request, "outcome_receiver", context);
  }
}
