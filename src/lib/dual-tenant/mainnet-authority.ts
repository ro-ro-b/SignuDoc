import type { DbExecutor } from "../db/connection.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import { authorizeMainnetAgreementWrites, type TenantContext } from "./context.ts";
import { TenantError } from "./protocol.ts";
import { sha256Hex } from "./snapshot.ts";
import type { TenantAgreement } from "./store.ts";

export async function authorizedAgreementContext(context: TenantContext, agreement: TenantAgreement) {
  if (workspaceNetwork(context.transport.bases) !== "mainnet") return context;
  if (agreement.nativeMode !== "private-fingerprint-v1" ||
      !(await recordedMainnetApproval(context.database, agreement.envelopeId, agreement.workspaceId, agreement.organizationId))) {
    throw new TenantError("not_ready", "The owner must approve the Mainnet fee review for this agreement.", 409);
  }
  return authorizeMainnetAgreementWrites(context, agreement.organizationId);
}

export async function recordedMainnetApproval(database: DbExecutor, envelopeId: string, workspaceId: string, organizationId: string) {
  const result = await database.query<{digest: string}>(
    "select review_sha256 as digest from public.signudoc_mainnet_fee_reviews where envelope_id=$1 and workspace_id=$2 and organization_id=$3",
    [envelopeId, workspaceId, organizationId],
  );
  return result.rows[0]?.digest;
}

/** An optional charge always has its own exact owner, organization and intent.
 * Agreement scope can be passed directly; include its immutable record binding
 * in the intent. Workspace operations can use the same contract without an
 * agreement. No transport flag, including the standard signing grant, is consent. */
export type MainnetFeeScope = {
  workspaceId: string;
  organizationId: string;
  ownerAddress: string;
  walletId: string;
};
export type MainnetOperationApproval = {
  presence: SenderPresence;
  digest: string;
  allowLegacyMainnetOwner?: boolean;
};

export function mainnetOperationDigest(scope: MainnetFeeScope, operation: string, intent: unknown): string {
  return sha256Hex(canonicalJson({
    schema: "signudoc.mainnet.operation-fee-review.v1",
    network: "mainnet",
    workspaceId: scope.workspaceId,
    organizationId: scope.organizationId,
    ownerAddress: scope.ownerAddress.toLowerCase(),
    walletId: scope.walletId,
    operation,
    intent,
  }));
}

/** Existing identical consent permits only the operation's own idempotent
 * continuation. Unknown outcomes remain the responsibility of its native
 * journal; this never retries or dispatches a network mutation itself. */
export async function authorizeMainnetOperation(
  context: TenantContext,
  scope: MainnetFeeScope,
  operation: string,
  intent: unknown,
  approval?: MainnetOperationApproval,
): Promise<TenantContext> {
  if (workspaceNetwork(context.transport.bases) !== "mainnet") return context;
  const digest = mainnetOperationDigest(scope, operation, intent);
  if (approval) {
    if (approval.digest !== digest) throw new TenantError("conflict", "The operation changed. Review its Mainnet fees again.", 409);
    const proved = await proveSender(context, approval.presence, {
      allowLegacyMainnetOwner: approval.allowLegacyMainnetOwner,
    });
    if (approval.presence.workspace.id !== scope.workspaceId ||
        proved.organizationId !== scope.organizationId ||
        proved.address.toLowerCase() !== scope.ownerAddress.toLowerCase() ||
        proved.walletId !== scope.walletId) {
      throw new TenantError("forbidden", "Only this workspace's owner can authorize its Mainnet fees.", 403);
    }
    await context.database.query(
      `INSERT INTO signudoc_mainnet_operation_fee_reviews
       (workspace_id, organization_id, operation, review_sha256, owner_address, wallet_id)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [scope.workspaceId, scope.organizationId, operation, digest, scope.ownerAddress.toLowerCase(), scope.walletId],
    );
  }
  const result = await context.database.query(
    `SELECT 1 FROM signudoc_mainnet_operation_fee_reviews
     WHERE workspace_id=$1 AND organization_id=$2 AND operation=$3 AND review_sha256=$4
       AND owner_address=$5 AND wallet_id=$6`,
    [scope.workspaceId, scope.organizationId, operation, digest, scope.ownerAddress.toLowerCase(), scope.walletId],
  );
  if (!result.rowCount) throw new TenantError("not_ready", "The owner must review and authorize the additional Mainnet fees for this operation.", 409);
  return {
    ...context,
    transport: {
      ...context.transport,
      mainnetAgreementWrites: undefined,
      mainnetOperationWrites: { organizationId: scope.organizationId, operation, digest },
    },
  };
}
