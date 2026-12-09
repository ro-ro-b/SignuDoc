import { outcomesAvailable } from "../agent-outcomes/available.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { currentSignuDocApp } from "../signudoc-app.ts";

export function usageAvailable(digestLookup = false) {
  if (!digestLookup) return outcomesAvailable();
  return (
    Boolean(currentSignuDocApp()) &&
    (process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() || "sandbox") ===
      "sandbox"
  );
}
export function requireUsageContext(
  context: TenantContext,
  actual: string,
  expected: string | null,
) {
  if (
    workspaceNetwork(context.transport.bases) !== "sandbox" ||
    workspaceNetwork(context.workspace.transport.bases) !== "sandbox"
  )
    throw new TenantError(
      "not_found",
      "Document usage is available on Sandbox.",
      404,
    );
  if (actual !== expected)
    throw new TenantError(
      "mismatch",
      "Reopen this page in its original workspace.",
      409,
    );
}
