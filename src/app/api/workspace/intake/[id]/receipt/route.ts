import { tenantWrite } from "@/lib/dual-tenant/http";
import { checkIntakeReceipt } from "@/lib/dual-tenant/intake";
export const maxDuration = 30;
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return tenantWrite(request, {
    receiptLookup: true,
    category: "intake_receipt",
    limits: { write: 45 },
    run: ({ context, presence, body }) =>
      checkIntakeReceipt(context, presence, id, body),
  });
}
