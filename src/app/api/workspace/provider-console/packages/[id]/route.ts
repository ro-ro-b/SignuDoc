import { mutationRoute } from "@/lib/dual-workspace/routes";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import {
  archivePackage,
  mapPackage,
  prepareHandoff,
  unmapPackage,
  updatePackage,
} from "@/lib/managed-provider/services";

type Params = { params: Promise<{ id: string }> };

/**
 * One service package: edit or archive it (owner), map it to one of a
 * client's own templates (owner, with that client's grant), or prepare a
 * handoff for a client's owner to start (owner, or a teammate where the
 * client allowed the provider's team).
 */
export async function POST(request: Request, { params }: Params) {
  const { id } = await params;

  return mutationRoute(request, {
    category: "managed_provider_package",
    limits: managedProviderLimits("managed-provider-package", 20),
    run: async ({ body, context, token }) => {
      switch (body.action) {
        case "update":
          return {
            body: { package: await updatePackage(context, token, id, body) },
          };
        case "archive":
          await archivePackage(context, token, id);
          return { body: { archived: true } };
        case "map":
          return {
            body: { mapping: await mapPackage(context, token, id, body) },
          };
        case "unmap":
          await unmapPackage(context, token, id, body);
          return { body: { unmapped: true } };
        case "prepare":
          return { body: await prepareHandoff(context, token, id, body) };
        default:
          throw new WorkspaceError("invalid_request", "Unknown action.", 400);
      }
    },
  });
}
