import { mutationRoute } from "@/lib/dual-workspace/routes";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import {
  createInvitation,
  withdrawInvitation,
} from "@/lib/managed-provider/relations";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";

/**
 * The provider's owner makes a one-time connection code, shown once and
 * never emailed, or withdraws one that is still open.
 */
export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "managed_provider_invitation",
    limits: managedProviderLimits("managed-provider-invitation", 10),
    run: async ({ body, context, token }) => {
      if (body.action === "create") {
        return { body: await createInvitation(context, token, body) };
      }

      if (body.action === "withdraw") {
        await withdrawInvitation(context, token, body.id);
        return { body: { withdrawn: true } };
      }

      throw new WorkspaceError("invalid_request", "Unknown action.", 400);
    },
  });
}
