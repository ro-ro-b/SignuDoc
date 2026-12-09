import { reviewWorkspaceOperation } from "@/lib/dual-tenant/workspace-operation-review";
import { tenantWrite } from "@/lib/dual-tenant/http";
import {
  convertIntake,
  revokeIntake,
  publishIntake,
} from "@/lib/dual-tenant/intake";
import { TenantError } from "@/lib/dual-tenant/protocol";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return tenantWrite(request, {
    category: "intake_manage_action",
    limits: { write: 12 },
    run: async ({ context, presence, body }) => {
      const { action, confirm, requestId, reference, check, mainnetReviewSha256 } = body;
      if (action === "finish_draft" && check)
        return convertIntake(context, presence, id, { confirm: true, requestId: reference }, check);
      if (confirm !== true || (action !== "publish" && action !== "revoke" && action !== "convert"))
        throw new TenantError("invalid_request", "Choose a confirmed form action.", 400);
      if (action === "convert" && typeof requestId !== "string")
        throw new TenantError("invalid_request", "Select the request to convert.", 400);
      const intent = action === "convert" ? { formId: id, requestId } : { formId: id };
      const reviewed = await reviewWorkspaceOperation(context, presence,
        `intake:${action}`, intent, mainnetReviewSha256,
        `Confirm the ${action} action for this request form on Dual Mainnet. Network fees apply.`);
      if ("mainnetReview" in reviewed) return reviewed;
      if (action === "convert")
        return convertIntake(reviewed.context, presence, id, { confirm, requestId });
      return action === "revoke"
        ? revokeIntake(reviewed.context, presence, id)
        : publishIntake(reviewed.context, presence, id);
    },
  });
}
