import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import type { SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { authorizeMainnetOperation, mainnetOperationDigest } from "./mainnet-authority.ts";
import { TenantError } from "./protocol.ts";

export async function reviewWorkspaceOperation(
  context: TenantContext,
  presence: SenderPresence,
  operation: string,
  intent: unknown,
  confirmation: unknown,
  summary: string,
): Promise<
  | { context: TenantContext }
  | { mainnetReview: { digest: string; operation: string; summary: string } }
> {
  if (workspaceNetwork(context.transport.bases) !== "mainnet") return { context };
  const { workspace, session } = presence;
  if (!workspace.walletAddress || !session.row.walletId)
    throw new TenantError("forbidden", "Dual could not confirm the wallet for this workspace.", 403);
  const scope = {
    workspaceId: workspace.id,
    organizationId: workspace.organizationId,
    ownerAddress: workspace.walletAddress,
    walletId: session.row.walletId,
  };
  if (confirmation === undefined)
    return { mainnetReview: { digest: mainnetOperationDigest(scope, operation, intent), operation, summary } };
  if (typeof confirmation !== "string")
    throw new TenantError("invalid_request", "Review the operation again.", 400);
  return {
    context: await authorizeMainnetOperation(context, scope, operation, intent, { presence, digest: confirmation }),
  };
}
