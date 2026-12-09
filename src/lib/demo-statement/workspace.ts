import { findSandboxWorkspaceIssuer } from "./sandbox-issuer";
import type { WorkspaceIdentity } from "@/lib/dual-workspace/console";
import { DUAL_NETWORK_NAME } from "@/lib/dual-workspace/protocol";

import { canIssueDemoStatement } from "./policy";
import { findMainnetWorkspaceIssuer } from "./mainnet-issuer";

export function canOpenStatementIssuer(identity: WorkspaceIdentity) {
  return (
    identity.role === "owner" &&
    canIssueDemoStatement({
      network:
        identity.network.name === DUAL_NETWORK_NAME ? "sandbox" : "mainnet",
      organizationId: identity.workspace.organizationId,
      walletAddress: identity.account.address,
    })
  );
}

export function workspaceDocumentIssuer(identity: WorkspaceIdentity) {
  if (identity.role !== "owner") return null;
  const workspace = {
    organizationId: identity.workspace.organizationId,
    wallet: identity.account.address ?? "",
  };
  const record =
    identity.network.name === DUAL_NETWORK_NAME
      ? findSandboxWorkspaceIssuer(workspace)
      : identity.network.name === "Dual Mainnet"
        ? findMainnetWorkspaceIssuer(workspace)
        : null;
  return (
    record && {
      name: record.name,
      kind: record.kind,
      domain: record.domain,
    }
  );
}
