import { mutationRoute } from "@/lib/dual-workspace/routes";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import {
  narrowRelationship,
  revokeRelationship,
} from "@/lib/managed-provider/relations";

type Params = { params: Promise<{ id: string }> };

/** The client's owner narrows or revokes one provider's access. */
export async function POST(request: Request, { params }: Params) {
  const { id } = await params;

  return mutationRoute(request, {
    category: "managed_provider_grant",
    limits: managedProviderLimits("managed-provider-grant", 20),
    run: async ({ body, context, token }) => {
      if (body.action === "revoke") {
        await revokeRelationship(context, token, id, body);
        return { body: { revoked: true } };
      }

      if (body.action === "narrow") {
        await narrowRelationship(context, token, id, body);
        return { body: { narrowed: true } };
      }

      throw new WorkspaceError("invalid_request", "Unknown action.", 400);
    },
  });
}
