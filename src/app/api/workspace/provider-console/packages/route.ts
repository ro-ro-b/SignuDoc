import { mutationRoute } from "@/lib/dual-workspace/routes";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import { createPackage } from "@/lib/managed-provider/services";

/** The provider's owner creates a service package. */
export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "managed_provider_package",
    limits: managedProviderLimits("managed-provider-package", 20),
    run: async ({ body, context, token }) => {
      if (body.action !== "create") {
        throw new WorkspaceError("invalid_request", "Unknown action.", 400);
      }

      return { body: { package: await createPackage(context, token, body) } };
    },
  });
}
