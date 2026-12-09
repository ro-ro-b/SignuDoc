import { connectExistingOrganization } from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

export const maxDuration = 60;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "workspace_connect_organization",
    limits: ({token}) => [
      { category: "workspace-connect-ip", key: [clientAddress(request)], limit: 30, windowMs: 900_000 },
      { category: "workspace-connect-session", key: [sessionKey(token)], limit: 10, windowMs: 900_000 },
    ],
    run: ({body, context, token}) => connectExistingOrganization(context, token, {
      organizationId: body.organizationId, confirm: body.confirm,
    }),
  });
}
