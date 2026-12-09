import { mutationRoute } from "@/lib/dual-workspace/routes";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import { cancelHandoff } from "@/lib/managed-provider/services";

type Params = { params: Promise<{ id: string }> };

/** The provider withdraws a prepared draft its client has not started. */
export async function POST(request: Request, { params }: Params) {
  const { id } = await params;

  return mutationRoute(request, {
    category: "managed_provider_handoff",
    limits: managedProviderLimits("managed-provider-handoff", 20),
    run: async ({ body, context, token }) => {
      if (body.action !== "cancel") {
        throw new WorkspaceError("invalid_request", "Unknown action.", 400);
      }

      await cancelHandoff(context, token, id);

      return { body: { cancelled: true } };
    },
  });
}
