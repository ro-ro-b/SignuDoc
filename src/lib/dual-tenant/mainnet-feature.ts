import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import type { TenantContext } from "./context.ts";
import { TenantError } from "./protocol.ts";

/**
 * Policies such as bulk dispatch and webhooks mint their own Dual objects.
 * They are deliberately not covered by the reviewed per-agreement Mainnet
 * authorization. Keep their reads available, but do not let a Mainnet UI
 * imply that pressing a button can spend DUAL or create an unreviewed object.
 */
export function requireSandboxFeature(
  context: Pick<TenantContext, "transport">,
  feature: string,
): void {
  if (workspaceNetwork(context.transport.bases) !== "mainnet") return;

  throw new TenantError(
    "not_ready",
    `${feature} is not enabled for this Mainnet installation. It would create a separate Dual policy outside an agreement's approved fee review. Use the Sandbox workspace for this workflow, or configure and review a Mainnet policy authorization first.`,
    409,
  );
}

export function workspaceNetworkName(
  context: Pick<TenantContext, "transport">,
): "Dual Mainnet" | "Dual Sandbox" {
  return workspaceNetwork(context.transport.bases) === "mainnet"
    ? "Dual Mainnet"
    : "Dual Sandbox";
}
