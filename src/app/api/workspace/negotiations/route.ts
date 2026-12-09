import { reviewWorkspaceOperation } from "@/lib/dual-tenant/workspace-operation-review";
import { tenantRead, tenantWrite } from "@/lib/dual-tenant/http";
import { listWorkOrders, openWorkOrder, parseWorkOrderOpening } from "@/lib/negotiations/work-orders";
export const maxDuration = 60;
export function GET(request: Request) {
  return tenantRead(request, {
    category: "work_orders_list",
    run: async ({ context, presence }) => ({
      role: presence.role,
      orders: await listWorkOrders(context, presence),
    }),
  });
}
export function POST(request: Request) {
  return tenantWrite(request, {
    category: "work_orders_open",
    maxBodyBytes: 64000,
    run: async ({ body, context, presence }) => {
      const { mainnetReviewSha256, ...fields } = body;
      const input = parseWorkOrderOpening(fields);
      const reviewed = await reviewWorkspaceOperation(context, presence,
        "negotiation:open", input, mainnetReviewSha256,
        "Opening this negotiation records these terms on Dual Mainnet. Network fees apply.");
      if ("mainnetReview" in reviewed) return reviewed;
      return { id: await openWorkOrder(reviewed.context, presence, input) };
    },
  });
}
