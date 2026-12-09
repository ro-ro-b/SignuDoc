import { checkNamedApproval, decideNamedApproval } from "@/lib/dual-tenant/approval";
import { tenantApproverWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { tenantAgreementView } from "@/lib/dual-tenant/view";

// The decision of the teammate an agreement names to approve it, with their
// own session and account. Nobody else may use it: not the owner (who
// decides their own approvals on the agreement's page), not another member.
// On an approval route, each member on it decides their own step here, only
// once every step before theirs is approved and read back on Dual.
//   {"action": "approve" | "reject", "confirm": true}
//                          their final decision on the recorded draft,
//                          minted once on Dual with their own account
//   {"action": "check"}    reads their decision back from Dual; writes
//                          nothing and never sends or signs anything

// Deciding reads Dual back for a little while.
export const maxDuration = 60;

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantApproverWrite(request, {
    category: "dual_tenant_approval",
    run: async ({ body, context, presence }) => {
      if (Object.keys(body).some((key) => key !== "action" && key !== "confirm")) {
        throw new TenantError("invalid_request", "Send only the action and its confirmation.", 400);
      }

      switch (body.action) {
        case "approve":
        case "reject":
          await decideNamedApproval(context, presence, id, {
            confirm: body.confirm,
            decision: body.action === "approve" ? "approved" : "rejected",
          });
          break;
        case "check":
          await checkNamedApproval(context, presence, id);
          break;
        default:
          throw new TenantError("invalid_request", "Unknown action.", 400);
      }

      return {
        view: await tenantAgreementView(
          context.database,
          presence.workspace.id,
          id,
          context.now(),
          { role: "member", walletId: presence.session.row.walletId },
          context,
        ),
      };
    },
  });
}
