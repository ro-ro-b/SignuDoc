import { tenantApproverWrite, tenantWrite } from "@/lib/dual-tenant/http";
import { checkWorkOrderReceipt } from "@/lib/negotiations/work-orders";
type Route = { params: Promise<{ id: string }> };
export const maxDuration = 30;
export async function POST(request: Request, { params }: Route) {
  const { id } = await params;
  return tenantWrite(request, {
    receiptLookup: true,
    category: "opening_receipt",
    limits: { write: 45 },
    run: ({ context, presence, body }) =>
      checkWorkOrderReceipt(context, presence, id, body),
  });
}
export async function PATCH(request: Request, { params }: Route) {
  const { id } = await params;
  return tenantApproverWrite(request, {
    receiptLookup: true,
    category: "proposal_receipt",
    run: ({ context, presence, body }) =>
      checkWorkOrderReceipt(context, presence, id, body),
  });
}
