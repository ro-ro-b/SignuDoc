import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { deskConfirmation, denied, routeBinding } from "./desks.ts";
import {
  deskActions,
  type DraftDelivery,
  type ReceivedApprovalDetails,
} from "./contracts.ts";
import {
  verifyOutcomeApproval,
  type OutcomeApproval,
  type OutcomeNativeReceipt,
} from "./dual.ts";

export type DeliveryEnvelope = {
  permissionId: string;
  approval: OutcomeApproval;
  receipt: OutcomeNativeReceipt;
  deliverable: DraftDelivery;
};
export function digest(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
// The private first-party transport binds the whole envelope. Native authority is checked separately.
export function transportSignature(key: Buffer, envelope: unknown) {
  return createHmac("sha256", key)
    .update("agent-outcome-delivery/v1|")
    .update(digest(envelope))
    .digest("hex");
}
export function authenticDelivery(
  key: Buffer,
  value: unknown,
  sig: string | null,
) {
  return (
    sig !== null &&
    /^[a-f0-9]{64}$/.test(sig) &&
    timingSafeEqual(
      Buffer.from(sig, "hex"),
      Buffer.from(transportSignature(key, value), "hex"),
    )
  );
}
const wire = z.strictObject({
  permissionId: z.uuid(),
  approval: z
    .object({ approvalId: z.uuid(), revision: z.number().int().positive() })
    .passthrough(),
  receipt: z.object({ objectId: z.string().min(1) }).passthrough(),
  deliverable: z.strictObject({
    evidenceRevision: z.string().regex(/^[a-f0-9]{64}$/),
    goal: z.string().min(1).max(8000),
    action: z.enum(deskActions),
    selectedOption: z.string().min(1).max(500),
    draft: z.string().min(1).max(40000),
  }),
});
export function parseDelivery(raw: unknown): DeliveryEnvelope {
  if (!wire.safeParse(raw).success)
    throw new TenantError(
      "invalid_request",
      "This delivery envelope is incomplete.",
      400,
    );
  return raw as DeliveryEnvelope;
}
export async function currentApproval(
  db: DbExecutor,
  id: string,
  permissionId: string,
  lock = false,
) {
  const row = await queryOne<{
    case_id: string;
    version: number;
    approval: OutcomeApproval;
  }>(
    db,
    `select a.case_id,a.version,a.approval from agent_outcome_approvals a
    join agent_outcome_cases c on c.id=a.case_id where a.id=$1 and a.permission_id=$2` +
      (lock ? " for share of c" : ""),
    [id, permissionId],
  );
  if (!row) throw denied();
  // At READ COMMITTED a separate statement after locking sees an edit committed while we waited.
  const newer = await db.query(
    "select 1 from agent_outcome_versions where case_id=$1 and version>$2 limit 1",
    [row.case_id, row.version],
  );
  if (newer.rowCount)
    throw new TenantError(
      "conflict",
      "The source has a newer revision. Review it before handing it off.",
      409,
    );
  return row;
}
type RequestRow = {
  id: string;
  ordinal: string;
  binding_digest: string;
  action: DraftDelivery["action"];
};
export async function receiveOutcome(
  context: TenantContext,
  envelope: DeliveryEnvelope,
  verify = verifyOutcomeApproval,
) {
  const { permissionId, approval, receipt, deliverable } = envelope;
  const bindingDigest = digest(envelope);
  async function existing(db: DbExecutor) {
    const stored = await queryOne<RequestRow>(
      db,
      "select id,ordinal,binding_digest,action from agent_receiving_requests where approval_id=$1",
      [approval.approvalId],
    );
    if (!stored) return null;
    if (stored.binding_digest !== bindingDigest)
      throw new TenantError(
        "mismatch",
        "The approval already belongs to another delivery.",
        409,
      );
    return deskConfirmation(stored.id, stored.ordinal, stored.action);
  }
  // A verified, byte-identical replay only reads its original confirmation.
  const replay = await existing(context.database);
  if (replay) return replay;
  const route = await routeBinding(context.database, permissionId);
  const trusted = await currentApproval(
    context.database,
    approval.approvalId,
    permissionId,
  );
  if (
    trusted.version !== approval.revision ||
    canonicalJson(trusted.approval) !== canonicalJson(approval) ||
    deliverable.action !== route.action
  )
    throw denied();
  const native = await verify(
    context,
    approval,
    receipt,
    {
      approvalId: approval.approvalId,
      revision: trusted.version,
      deliverableSha256: digest(deliverable),
      action: route.action,
      issuer: route.issuer,
      destination: route.destination,
    },
    context.now,
  );
  return withTransaction(async (db) => {
    await routeBinding(db, permissionId, true);
    await currentApproval(db, approval.approvalId, permissionId, true);
    if (context.now() >= approval.expiresAt) throw denied();
    const approvalDetails: ReceivedApprovalDetails = {
      sender: route.sender,
      organizationId: approval.issuer.organizationId,
      version: approval.revision,
      approvedAt: approval.approvedAt,
      deliverableSha256: approval.deliverableSha256,
    };
    const inserted = await queryOne<RequestRow>(
      db,
      `insert into agent_receiving_requests(id,desk_id,approval_id,permission_id,binding_digest,action,deliverable,receipt)
      values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(approval_id) do nothing returning id,ordinal,action`,
      [
        randomUUID(),
        route.deskId,
        approval.approvalId,
        permissionId,
        bindingDigest,
        route.action,
        JSON.stringify(deliverable),
        JSON.stringify({ ...native, approvalDetails }),
      ],
    );
    if (inserted)
      return deskConfirmation(inserted.id, inserted.ordinal, inserted.action);
    const duplicate = await existing(db);
    if (!duplicate)
      throw new TenantError(
        "not_ready",
        "The receiving desk is confirming the original request.",
        503,
      );
    return duplicate;
  }, context.database);
}
