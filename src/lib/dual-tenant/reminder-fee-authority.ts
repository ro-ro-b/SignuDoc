import { withTransaction } from "../db/connection.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import type { Scope, TimerScope, Kind } from "./delegation-native.ts";
import {
  mainnetOperationDigest,
  type MainnetFeeScope,
} from "./mainnet-authority.ts";
import { TenantError } from "./protocol.ts";

type ReminderScope = Scope | TimerScope;
export type ReminderFeeReview = {
  digest: string;
  operation: string;
  summary: string;
};
const operation = (s: ReminderScope, kind: Kind) => `${s.schema}:${kind}`;
const stages = (kind: Kind) =>
  kind === "revoke" ? ["execute"] : ["template", "execute"];
const intent = (s: ReminderScope, kind: Kind) => ({
  scope: s,
  kind,
  stages: stages(kind),
  approvalLifetimeSeconds: kind === "revoke" ? 3600 : null,
});
const feeScope = (p: SenderPresence): MainnetFeeScope => ({
  workspaceId: p.workspace.id,
  organizationId: p.workspace.organizationId,
  ownerAddress: p.workspace.walletAddress!,
  walletId: p.workspace.walletId,
});
const denied = () =>
  new TenantError(
    "not_ready",
    "The owner must review and authorize the Mainnet fees for this exact reminder stage.",
    409,
  );

/** Review before any native write. A delegated reminder includes the named
 * member's single exercise. Revocation is a separate owner-approved stage. */
export async function reviewReminderFees(
  c: TenantContext,
  p: SenderPresence,
  scope: ReminderScope,
  kind: "grant" | "revoke",
  supplied?: unknown,
): Promise<ReminderFeeReview | null> {
  if (workspaceNetwork(c.transport.bases) !== "mainnet") return null;
  const owner = feeScope(p);
  const kinds: Kind[] =
    kind === "grant" && scope.schema === "signudoc-agreement-reminder-v1"
      ? ["grant", "exercise"]
      : [kind];
  const op = operation(scope, kind);
  const digest = mainnetOperationDigest(owner, op, {
    scope,
    stages: kinds.map((k) => intent(scope, k)),
  });
  if (supplied === undefined) {
    const existing = await c.database.query(
      `SELECT 1 FROM signudoc_mainnet_worker_operation_grants WHERE workspace_id=$1 AND organization_id=$2
       AND operation=$3 AND target_id=$4 AND intent_sha256=$5 AND owner_address=$6 AND wallet_id=$7 AND revoked_at IS NULL
       AND (expires_at>$8 OR consumed_native_actions>0)`,
      [
        owner.workspaceId,
        owner.organizationId,
        op,
        scope.grant_id,
        mainnetOperationDigest(owner, op, intent(scope, kind)),
        owner.ownerAddress.toLowerCase(),
        owner.walletId,
        Math.floor(c.now() / 1000),
      ],
    );
    if (existing.rowCount) return null;
    return {
      digest,
      operation: op,
      summary:
        kind === "revoke"
          ? "Authorize the additional Mainnet network fee to revoke this exact reminder policy. Delivery stops immediately while revocation is reviewed. This approves one revocation attempt within the next hour."
          : scope.schema === "signudoc-agreement-reminder-v1"
            ? "Authorize Mainnet network fees for this exact reminder grant and this member's one reminder authorization. Each stage may create one policy template and one object. Authority expires with the displayed grant; changed recipients, members or agreement stages need a new review. Revocation has a separate fee review."
            : "Authorize Mainnet network fees to create this exact scheduled reminder policy: one template and one object. The worker may send one reminder in the displayed window after verifying this policy and the unchanged guest turn; that mail handoff performs zero native writes. Revocation has a separate fee review.",
    };
  }
  if (supplied !== digest)
    throw new TenantError(
      "conflict",
      "The reminder changed. Review its Mainnet fees again.",
      409,
    );
  const proof = await proveSender(c, p);
  if (
    proof.address.toLowerCase() !== owner.ownerAddress.toLowerCase() ||
    proof.walletId !== owner.walletId ||
    proof.organizationId !== owner.organizationId
  )
    throw denied();
  await withTransaction(async (tx) => {
    for (const k of kinds) {
      const stageOp = operation(scope, k);
      await tx.query(
        `INSERT INTO signudoc_mainnet_worker_operation_grants
       (workspace_id,organization_id,operation,target_id,intent_sha256,owner_address,wallet_id,expires_at,max_native_actions)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (workspace_id,organization_id,operation,target_id,intent_sha256)
         DO UPDATE SET expires_at=EXCLUDED.expires_at
         WHERE signudoc_mainnet_worker_operation_grants.operation LIKE '%:revoke'
           AND signudoc_mainnet_worker_operation_grants.consumed_native_actions=0
           AND signudoc_mainnet_worker_operation_grants.revoked_at IS NULL`,
        [
          owner.workspaceId,
          owner.organizationId,
          stageOp,
          scope.grant_id,
          mainnetOperationDigest(owner, stageOp, intent(scope, k)),
          owner.ownerAddress.toLowerCase(),
          owner.walletId,
          k === "revoke" ? Math.floor(c.now() / 1000) + 3600 : scope.expires_at,
          stages(k).length,
        ],
      );
    }
  }, c.database);
  return null;
}

/** Revocation disables the worker immediately, even before Dual can be reached. */
export async function stopReminderFees(
  c: TenantContext,
  workspaceId: string,
  scope: ReminderScope,
) {
  if (workspaceNetwork(c.transport.bases) !== "mainnet") return;
  await c.database.query(
    `UPDATE signudoc_mainnet_worker_operation_grants SET revoked_at=COALESCE(revoked_at,now())
     WHERE workspace_id=$1 AND organization_id=$2 AND target_id=$3 AND operation=$4`,
    [
      workspaceId,
      scope.organization_id,
      scope.grant_id,
      operation(scope, "exercise"),
    ],
  );
}

/** A timer's mail-only worker still needs the exact durable owner authorization. */
export async function assertReminderWorkerFees(
  c: TenantContext,
  owner: MainnetFeeScope,
  scope: TimerScope,
) {
  if (workspaceNetwork(c.transport.bases) !== "mainnet") return;
  const op = operation(scope, "grant");
  const result = await c.database.query(
    `SELECT 1 FROM signudoc_mainnet_worker_operation_grants WHERE workspace_id=$1 AND organization_id=$2
     AND operation=$3 AND target_id=$4 AND intent_sha256=$5 AND owner_address=$6 AND wallet_id=$7
     AND revoked_at IS NULL AND expires_at>$8`,
    [
      owner.workspaceId,
      owner.organizationId,
      op,
      scope.grant_id,
      mainnetOperationDigest(owner, op, intent(scope, "grant")),
      owner.ownerAddress.toLowerCase(),
      owner.walletId,
      Math.floor(c.now() / 1000),
    ],
  );
  if (!result.rowCount) throw denied();
}

/** Load persisted authority from the owner record, never the worker's session.
 * Reservation is an independent autocommit before a network mutation. */
export async function reminderNativeAuthority(
  c: TenantContext,
  p: SenderPresence,
  scope: ReminderScope,
  kind: Kind,
) {
  if (workspaceNetwork(c.transport.bases) !== "mainnet")
    return {
      context: c,
      reserve: async (_stage: string) => {
        void _stage;
      },
    };
  const owner = feeScope(p),
    op = operation(scope, kind);
  const digest = mainnetOperationDigest(owner, op, intent(scope, kind));
  const values = [
    owner.workspaceId,
    owner.organizationId,
    op,
    scope.grant_id,
    digest,
    owner.ownerAddress.toLowerCase(),
    owner.walletId,
  ];
  const exists = await c.database.query(
    `SELECT 1 FROM signudoc_mainnet_worker_operation_grants WHERE workspace_id=$1 AND organization_id=$2
     AND operation=$3 AND target_id=$4 AND intent_sha256=$5 AND owner_address=$6 AND wallet_id=$7`,
    values,
  );
  if (!exists.rowCount) throw denied();
  return {
    context: {
      ...c,
      transport: {
        ...c.transport,
        mainnetAgreementWrites: undefined,
        mainnetOperationWrites: {
          organizationId: owner.organizationId,
          operation: op,
          digest,
        },
      },
    },
    reserve: async (stage: string) => {
      if (!stages(kind).includes(stage)) throw denied();
      const claimed = await c.database.query(
        `UPDATE signudoc_mainnet_worker_operation_grants
         SET dispatched_stages=array_append(dispatched_stages,$8),consumed_native_actions=consumed_native_actions+1
         WHERE workspace_id=$1 AND organization_id=$2 AND operation=$3 AND target_id=$4 AND intent_sha256=$5
         AND owner_address=$6 AND wallet_id=$7 AND revoked_at IS NULL AND expires_at>$9
         AND consumed_native_actions<max_native_actions AND NOT ($8=ANY(dispatched_stages)) RETURNING target_id`,
        [...values, stage, Math.floor(c.now() / 1000)],
      );
      if (!claimed.rowCount)
        throw new TenantError(
          "not_ready",
          "This native reminder stage is expired, revoked, or already reserved. Reconcile the saved request; it cannot be dispatched again.",
          409,
        );
    },
  };
}
