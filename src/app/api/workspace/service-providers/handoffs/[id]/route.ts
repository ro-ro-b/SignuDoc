import { tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { dismissHandoff, startHandoff } from "@/lib/managed-provider/services";

type Params = { params: Promise<{ id: string }> };

/**
 * The client's owner starts a prepared draft from their own template, in
 * their own session, or sets it aside. Starting makes an ordinary unsent
 * draft; recording and sending stay on the agreement's own page.
 */
export async function POST(request: Request, { params }: Params) {
  const { id } = await params;

  return tenantWrite(request, {
    category: "managed_provider_handoff_start",
    limits: { write: 10 },
    maxBodyBytes: 16 * 1024,
    run: async ({ body, context, presence }) => {
      if (body.action === "start") {
        return startHandoff(context, presence, id, body);
      }

      if (body.action === "dismiss") {
        await dismissHandoff(context, presence, id);
        return { dismissed: true };
      }

      throw new TenantError("invalid_request", "Unknown action.", 400);
    },
  });
}
