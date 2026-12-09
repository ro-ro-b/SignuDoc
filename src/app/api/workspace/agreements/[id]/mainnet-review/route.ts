import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { readMainnetAgreementReview } from "@/lib/dual-tenant/mainnet-review";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return tenantOwnerRead(request, {
    category: "dual_tenant_mainnet_review",
    run: async ({ context, presence }) => ({
      review: await readMainnetAgreementReview(context, presence, id),
    }),
  });
}
