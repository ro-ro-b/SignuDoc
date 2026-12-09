import { reviewWorkspaceOperation } from "@/lib/dual-tenant/workspace-operation-review";
import {
  tenantApproverWrite,
  tenantRead,
  tenantWrite,
} from "@/lib/dual-tenant/http";
import { changeWorkOrder, parseWorkOrderChange, stageCounterpartProposal, workOrderView } from "@/lib/negotiations/work-orders";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
export const maxDuration = 60;
type Params = { params: Promise<{ id: string }> };
export async function GET(request: Request, route: Params) {
  const { id } = await route.params;
  return tenantRead(request, {
    category: "work_order_view",
    run: async ({ context, presence }) => ({
      role: presence.role,
      order: await workOrderView(context, presence, id),
    }),
  });
}
export async function POST(request: Request, route: Params) {
  const { id } = await route.params;
  return tenantWrite(request, {
    category: "work_order_owner",
    run: async ({ body, context, presence }) => {
      const { mainnetReviewSha256, ...fields } = body;
      const input = parseWorkOrderChange(fields);
      const reviewed = input.action === "generate"
        ? { context }
        : await reviewWorkspaceOperation(context, presence, `negotiation:${input.action}`,
            { orderId: id, command: input }, mainnetReviewSha256,
            "Recording this negotiation stage on Dual Mainnet incurs network fees.");
      if ("mainnetReview" in reviewed) return reviewed;
      await changeWorkOrder(reviewed.context, presence, id, input);
      return {
        role: "owner",
        order: await workOrderView(reviewed.context, { ...presence, role: "owner" }, id),
      };
    },
  });
}
export async function PATCH(request: Request, route: Params) {
  const { id } = await route.params;
  return tenantApproverWrite(request, {
    category: "work_order_counterpart",
    maxBodyBytes: 64000,
    run: async ({ body, context, presence }) => {
      if (workspaceNetwork(context.transport.bases) === "mainnet" && body.action === "propose") {
        await stageCounterpartProposal(context, presence, id, body);
      } else {
        // Explicit submission uses the persisted request unchanged; the domain checks
        // the current owner approval under the same lock as the native journal.
        const intent = body.action === "submit-counterpart" ? { ...body, action: "propose" } : body;
        await changeWorkOrder(context, presence, id, intent);
      }
      return {
        role: "member",
        order: await workOrderView(context, presence, id),
      };
    },
  });
}
