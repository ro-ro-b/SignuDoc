import { workspaceNetwork, workspaceNetworkOrigin } from "../dual-workspace/protocol.ts";
import { predecessorOf, SUCCESSOR_POINTER } from "../dual-contracts/successor-pointer.ts";
import type { TenantContext } from "./context.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { isPrivateFingerprintMode, nativeSnapshotFor, privateAgreementFingerprint } from "./private-fingerprint.ts";
import { TenantError, type StageSnapshot } from "./protocol.ts";
import { isPlainObject, sha256Hex, tenantDataHash } from "./snapshot.ts";
import { latestWrite, readOwnTenantAgreement, readTenantWrites, type TenantAgreement } from "./store.ts";

function mismatch(): never {
  throw new TenantError("mismatch", "The linked agreement's private proof could not be recovered.", 409);
}

/** A completed parent can reach the workspace retention limit while its child is being signed. */
async function retainedPredecessorOpening(context: TenantContext, agreement: TenantAgreement, pointer: string) {
  const match = SUCCESSOR_POINTER.exec(pointer);
  if (!match) mismatch();
  const [, , ref, objectId, actionId, finalSha256] = match;
  const { rows } = await context.database.query<{ registration: string; registration_sha256: string }>(
    `SELECT registration, registration_sha256 FROM dual_tenant_archived_records
     WHERE workspace_id = $1 AND organization_id = $2 AND object_id = $3 AND business_ref = $4`,
    [agreement.workspaceId, agreement.organizationId, objectId, ref],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row || sha256Hex(row.registration) !== row.registration_sha256) mismatch();
  const record: unknown = JSON.parse(row.registration)?.record;
  if (!isPlainObject(record) || record.dual_origin !== workspaceNetworkOrigin(context.transport.bases) ||
      record.network !== `dual-${workspaceNetwork(context.transport.bases)}` || record.business_ref !== ref || record.object_id !== objectId ||
      record.organization_id !== agreement.organizationId || typeof record.owner !== "string" ||
      record.owner.toLowerCase() !== agreement.ownerAddress.toLowerCase() ||
      record.final_sha256 !== finalSha256 || !Array.isArray(record.stages)) mismatch();
  const last: unknown = record.stages.at(-1);
  if (!isPlainObject(last) || last.stage !== "completed" || last.action_id !== actionId) mismatch();
  if (record.record_schema === "signudoc-tenant-record-v1" || record.record_schema === "signudoc-tenant-record-v2") return undefined;
  if (record.record_schema !== "signudoc-private-agreement-receipt-v1" ||
      !isPrivateFingerprintMode(record.native_mode) || typeof record.salt !== "string" ||
      !/^[0-9a-f]{64}$/.test(record.salt) || typeof record.template_name !== "string" ||
      !/^receipt-[0-9a-f]{32}$/.test(record.template_name) || !isPlainObject(last.snapshot)) mismatch();
  const fingerprint = privateAgreementFingerprint({
    issuer: record.owner, network: workspaceNetwork(context.transport.bases), salt: Buffer.from(record.salt, "hex"), snapshot: last.snapshot as StageSnapshot,
  });
  if (tenantDataHash({ fingerprint }) !== last.data_hash) mismatch();
  return { salt: record.salt, snapshot: last.snapshot, template_name: record.template_name };
}

/** Attach only the stage needed to open a linked object's fingerprint in the holder's receipt. */
export async function linkedAgreementOpenings(context: TenantContext, agreement: TenantAgreement) {
  if (!isPrivateFingerprintMode(agreement.nativeMode)) return {};
  const predecessor = predecessorOf(agreement.manifest);
  const correction = frozenCorrectionOf(agreement.manifest);
  const openings: Record<string, unknown> = {};
  const refs = [
    { key: "predecessor_opening", objectId: predecessor && SUCCESSOR_POINTER.exec(predecessor)?.[3], stage: "completed" },
    { key: "correction_opening", objectId: correction?.split(":")[1], stage: "issued" },
  ] as const;
  for (const { key, objectId, stage } of refs) {
    if (!objectId) continue;
    const { rows } = await context.database.query<{ envelope_id: string }>(
      "SELECT envelope_id FROM dual_tenant_agreements WHERE workspace_id = $1 AND object_id = $2",
      [agreement.workspaceId, objectId],
    );
    if (rows.length === 0 && key === "predecessor_opening" && predecessor) {
      const opening = await retainedPredecessorOpening(context, agreement, predecessor);
      if (opening) openings[key] = opening;
      continue;
    }
    if (rows.length !== 1) mismatch();
    const parent = await readOwnTenantAgreement(context.database, agreement.workspaceId, rows[0]!.envelope_id);
    if (!parent || parent.objectId !== objectId || parent.organizationId !== agreement.organizationId ||
        parent.ownerAddress.toLowerCase() !== agreement.ownerAddress.toLowerCase()) mismatch();
    if (!isPrivateFingerprintMode(parent.nativeMode)) continue;
    const entry = latestWrite(await readTenantWrites(context.database, parent.envelopeId), stage);
    if (!parent.privateFingerprintSalt || !entry?.snapshot || entry.settled !== "confirmed" ||
        entry.dataHash !== tenantDataHash(nativeSnapshotFor(parent, entry.snapshot, workspaceNetwork(context.transport.bases)))) mismatch();
    openings[key] = {
      salt: Buffer.from(parent.privateFingerprintSalt).toString("hex"),
      snapshot: entry.snapshot,
      template_name: parent.templateName,
    };
  }
  return openings;
}
