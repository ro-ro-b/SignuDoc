import { tenantWrite } from "@/lib/dual-tenant/http";
import { saveTenantTemplate } from "@/lib/dual-tenant/templates";

// Keeps one of the workspace's agreements, a draft or a signed one, as an
// agreement template: {"name": "...", "roleNames": ["Supplier", "Buyer"],
// "routing": "ordered" | "parallel"}, one label per guest in role order,
// optional ("First signer", "Second signer" and so on otherwise), and how a
// draft from it invites its guests ("ordered" when left out; "parallel":
// all at Send, in any order, kept as a record version 2 template). Its PDF
// as uploaded, its fields and its record version are kept; its guests, what
// they entered and its record stay with the agreement. "approvalRequired":
// true makes each draft from it wait for approval on Dual, by the owner, or,
// with "approverWalletId", by that one accepted member (checked against
// Dual's member list now); the answer's template then says who decides
// ("approvalApprover", null for the owner). Instead of one approver,
// "approvalRoute": [{"kind": "owner"} | {"kind": "member", "walletId": "..."}]
// names 2 to 5 approvers who decide in that order (the owner at most once,
// each member once, every member checked against Dual's member list now);
// the answer's template then lists them ("approvalRoute").

// Saving copies the PDF and reads the copy back.
export const maxDuration = 30;

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantWrite(request, {
    category: "dual_tenant_template_save",
    run: async ({ body, context, presence }) => ({
      redirectPath: "/workspace/agreements/templates",
      template: await saveTenantTemplate(context, presence, id, body),
    }),
  });
}
