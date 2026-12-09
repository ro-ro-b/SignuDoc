import {
  findWorkspaceIssuer,
  sandboxNetwork,
} from "../../../public/verify/statement/issuer-directory.mjs";
import {
  sandboxWorkspaceIssuerName,
  type SandboxWorkspace,
} from "../../../public/verify/statement/receipt.mjs";
import { DUAL_ID_PATTERN } from "../dual-workspace/protocol.ts";

export function findSandboxWorkspaceIssuer(
  { organizationId, wallet }: SandboxWorkspace,
  now = Date.now(),
) {
  if (!DUAL_ID_PATTERN.test(organizationId) || !/^0x[a-f0-9]{40}$/i.test(wallet))
    return null;
  const workspace = {
    network: sandboxNetwork,
    organizationId,
    wallet: wallet.toLowerCase(),
  };
  return (
    findWorkspaceIssuer(workspace, undefined, now) ?? {
      ...workspace,
      kind: "sandbox-workspace" as const,
      name: sandboxWorkspaceIssuerName,
      domain: null,
    }
  );
}
