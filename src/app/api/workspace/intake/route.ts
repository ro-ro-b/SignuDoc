import { reviewWorkspaceOperation } from "@/lib/dual-tenant/workspace-operation-review";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { intakeWorkspace, createIntake, parseIntakeCreation } from "@/lib/dual-tenant/intake";
export const GET = (request: Request) =>
  tenantOwnerRead(request, {
    category: "intake_manage",
    run: ({ context, presence }) => intakeWorkspace(context, presence),
  });
export const POST = (request: Request) =>
  tenantWrite(request, {
    category: "intake_publish",
    limits: { write: 8 },
    run: async ({ context, presence, body }) => {
      const { mainnetReviewSha256, ...fields } = body;
      const input = parseIntakeCreation(fields);
      const reviewed = await reviewWorkspaceOperation(context, presence,
        "intake:create", input, mainnetReviewSha256,
        "Publishing this request form records its policy on Dual Mainnet. Network fees apply.");
      if ("mainnetReview" in reviewed) return reviewed;
      return createIntake(reviewed.context, presence, input);
    },
  });
