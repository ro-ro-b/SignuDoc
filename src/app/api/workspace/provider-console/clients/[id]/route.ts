import { mutationRoute } from "@/lib/dual-workspace/routes";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import { endRelationship } from "@/lib/managed-provider/relations";

type Params = { params: Promise<{ id: string }> };

/** The provider's owner ends its relationship with one client. */
export async function POST(request: Request, { params }: Params) {
  const { id } = await params;

  return mutationRoute(request, {
    category: "managed_provider_client",
    limits: managedProviderLimits("managed-provider-client", 10),
    run: async ({ body, context, token }) => {
      if (body.action !== "end") {
        throw new WorkspaceError("invalid_request", "Unknown action.", 400);
      }

      await endRelationship(context, token, id, body);

      return { body: { ended: true } };
    },
  });
}
