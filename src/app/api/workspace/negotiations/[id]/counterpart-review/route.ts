import { tenantWrite } from "@/lib/dual-tenant/http";
import {
  approveCounterpartProposal,
  workOrderView,
} from "@/lib/negotiations/work-orders";

export const maxDuration = 60;
export async function POST(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  const { id } = await route.params;
  return tenantWrite(request, {
    category: "work_order_counterpart_fee_review",
    run: async ({ body, context, presence }) => {
      await approveCounterpartProposal(context, presence, id, body);
      return {
        role: "owner",
        order: await workOrderView(context, { ...presence, role: "owner" }, id),
      };
    },
  });
}
