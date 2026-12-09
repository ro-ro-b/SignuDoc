import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { DUAL_SANDBOX_ORIGIN } from "@/lib/dual-workspace/protocol";
import { configured } from "@/lib/notarization/settings";
import { fairfaxProvider } from "@/lib/notarization/case";
import { manageFairfax, operation } from "@/lib/notarization/flow";
export const maxDuration = 60;
function provider(workspace: string, sandbox: string) {
  const config = configured();
  if (
    !config ||
    config.policy.workspaceId !== workspace ||
    sandbox !== DUAL_SANDBOX_ORIGIN
  )
    throw new TenantError("not_found", "Notarization is unavailable.", 404);
  return { policy: config.policy, provider: fairfaxProvider(config.key) };
}
export function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "fairfax_qa_case",
    run: async ({ context, presence }) => {
      const conf = provider(
        presence.workspace.id,
        context.transport.bases.sandbox,
      );
      return manageFairfax(context, presence, conf.policy, conf.provider);
    },
  });
}
export function POST(request: Request) {
  return tenantWrite(request, {
    category: "fairfax_qa_action",
    maxBodyBytes: 1500000,
    run: async ({ context, presence, body }) => {
      const conf = provider(
        presence.workspace.id,
        context.transport.bases.sandbox,
      );
      const parsed = operation.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Review the case and required evidence.",
          400,
        );
      return manageFairfax(
        context,
        presence,
        conf.policy,
        conf.provider,
        parsed.data,
      );
    },
  });
}
