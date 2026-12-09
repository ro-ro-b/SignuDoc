import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import { authorizeMainnetOperation } from "./mainnet-authority.ts";
import { withdrawalFeeIntent } from "./mainnet-operations.ts";
import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { copyApprovalAssignments } from "./approval-clone.ts";
import { randomUUID } from "node:crypto";

import {
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { buildManifest, type AgreementFacts } from "../dual-human/agreement.ts";
import { isEnvelopeExpired } from "../envelope-deadline.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { emailSchema } from "../schemas/common.ts";
import { recordAuditEvent } from "../services/audit.ts";
import { buildEnvelopeOriginalPdfKey } from "../services/storage-keys.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  assertManifestUnchanged,
  frozenApprovalOf,
  readApprovalSetting,
  readFacts,
  verifiedSourceSha256,
} from "./agreement.ts";
import {
  proveSender,
  type SenderPresence,
  type ViewerPresence,
} from "./authority.ts";
import type { TenantContext } from "./context.ts";
import {
  lockTenantEnvelope,
  readTenantEnvelopeRouting,
  requireTenantEnvelope,
} from "./draft.ts";
import {
  mixedRouting,
  routingGroupsOf,
  TenantError,
  tenantRecordOf,
} from "./protocol.ts";
import {
  proveCorrectionPrefix,
  readCorrectionPrefix,
} from "./correction-prefix.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { sha256Hex } from "./snapshot.ts";
import { readOwnTenantAgreement, type TenantAgreement } from "./store.ts";
import { provedCorrection, withdrawAgreement } from "./withdrawal.ts";

type Intent = {
  envelope_id: string;
  correction_position: number;
  corrected_email: string;
  correction_signed_count: number;
  replacement_id: string;
  replacement_created_at: number | null;
  state: string;
};
type Target = { position: number; email: string };
const conflict = (message: string) => new TenantError("conflict", message, 409);
const mismatch = () =>
  new TenantError(
    "mismatch",
    "The original agreement, withdrawal or replacement no longer matches the authorized correction.",
    409,
  );

function readIntent(db: DbExecutor, workspace: string, original: string) {
  return queryOne<Intent>(
    db,
    `SELECT envelope_id, correction_position, correction_signed_count, corrected_email, replacement_id, replacement_created_at, state
     FROM dual_tenant_withdrawals WHERE workspace_id = $1 AND envelope_id = $2 AND correction_position IS NOT NULL`,
    [workspace, original],
  );
}

function assertTarget(intent: Intent, target: Target) {
  if (
    intent.correction_position !== target.position ||
    intent.corrected_email.toLowerCase() !== target.email.toLowerCase()
  )
    throw conflict(
      "A different correction was already confirmed for this agreement.",
    );
}

function validateTarget(facts: AgreementFacts, target: Target) {
  const signed = facts.signers.filter(
    (s) => s.signedAt !== null || s.status === "signed",
  );
  if (
    signed.some(
      (s, i) =>
        s.signedAt === null ||
        s.status !== "signed" ||
        s.signOrder !== i + 1 ||
        s.signOrder === target.position,
    )
  ) {
    throw conflict(
      "A guest has already signed. Only a pending recipient after the confirmed signatures can be corrected.",
    );
  }
  if (
    !facts.signers.some((signer) => signer.signOrder === target.position) ||
    facts.signers.some(
      (signer) => signer.email.toLowerCase() === target.email.toLowerCase(),
    )
  )
    throw new TenantError(
      "invalid_request",
      "Choose an existing guest and an email address different from every current guest's.",
      400,
    );
  return signed.length;
}

/** The held original keeps one owner-authorized target, including during a lost template response. */
async function reserve(
  context: TenantContext,
  agreement: TenantAgreement,
  target: Target,
) {
  const { database } = context;
  const original = agreement.envelopeId;
  const facts = await readFacts(database, original);
  if (facts.signers.some((signer) => signer.signingWalletAddress))
    throw conflict("Withdraw this agreement and choose the new recipient’s wallet in a new draft.");
  if (facts.envelope.signatureLevel !== "simple") throw conflict("A certificate agreement must be withdrawn and issued again to change the recipient.");
  const count = validateTarget(facts, target);
  if (frozenCorrectionOf(agreement.manifest)?.startsWith("v2:"))
    throw conflict(
      "This continuation already carries signatures from an earlier version.",
    );
  await proveCorrectionPrefix(context, agreement, count);
  assertManifestUnchanged(agreement, facts);
  if (
    (await verifiedSourceSha256(context.storage(), facts)) !==
    agreement.sourceSha256
  )
    throw mismatch();

  await withTransaction(async (tx) => {
    const envelope = await lockTenantEnvelope(
      tx,
      agreement.workspaceId,
      original,
    );
    await tx.query("SELECT dual_tenant_withdrawal_lock($1)", [original]);
    const existing = await readIntent(tx, agreement.workspaceId, original);
    if (existing) return assertTarget(existing, target);
    if (
      envelope?.status !== "sent" ||
      isEnvelopeExpired(envelope, Math.floor(context.now() / 1000))
    )
      throw conflict(
        "Only a sent agreement before its deadline can be corrected.",
      );
    const locked = await readFacts(tx, original);
    if (validateTarget(locked, target) !== count)
      throw conflict(
        "A guest has already signed. Review the latest signature before correcting the agreement.",
      );
    await readCorrectionPrefix(tx, agreement, count, workspaceNetwork(context.transport.bases));
    assertManifestUnchanged(agreement, locked);
    const busy = await queryOne<{ busy: boolean }>(
      tx,
      `SELECT EXISTS(SELECT 1 FROM dual_tenant_invitations WHERE envelope_id = $1 AND state = 'leased')
       OR EXISTS(SELECT 1 FROM dual_tenant_writes WHERE envelope_id = $1 AND step NOT IN ('authority','template','issued')
         AND (settled IS NULL AND dispatch NOT IN ('none','rejected'))) AS busy`,
      [original],
    );
    if (busy?.busy)
      throw conflict(
        "A signature or invitation is in progress. Check the agreement again.",
      );
    const inserted = await tx.query(
      `INSERT INTO dual_tenant_withdrawals(envelope_id,workspace_id,native_template_name,created_at,updated_at,
         correction_position,corrected_email,replacement_id,correction_signed_count) VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8)
       ON CONFLICT(envelope_id) DO NOTHING`,
      [
        original,
        agreement.workspaceId,
        newPublicReceiptName(),
        context.now(),
        target.position,
        target.email,
        randomUUID(),
        count,
      ],
    );
    if (!inserted.rowCount)
      throw conflict(
        "A separate withdrawal has already started for this agreement.",
      );
  }, database);
}

async function originalFor(db: DbExecutor, workspace: string, id: string) {
  const original = await readOwnTenantAgreement(db, workspace, id);
  if (!original?.objectId)
    throw new TenantError(
      "not_found",
      "No such recorded agreement in this workspace.",
      404,
    );
  return original;
}

function remainingRouting(original: TenantAgreement, count: number) {
  const record = tenantRecordOf(original);
  if (!count || !record.routing.startsWith("mixed:")) return record.routing;
  const remaining = routingGroupsOf(record.routing, record.signerCount).slice(
    count,
  );
  return mixedRouting(remaining.map((group) => group - remaining[0]! + 1));
}

/** Compare the two private manifests with the one approved email and fresh envelope id substituted. */
async function assertClone(
  db: DbExecutor,
  original: TenantAgreement,
  intent: Intent,
  replacement: AgreementFacts,
) {
  const facts = await readFacts(db, original.envelopeId);
  assertManifestUnchanged(original, facts);
  const count = validateTarget(facts, {
    position: intent.correction_position,
    email: intent.corrected_email,
  });
  if (count !== intent.correction_signed_count) throw mismatch();
  const compare = { businessRef: "", salt: "" };
  const expected = buildManifest(
    {
      ...facts,
      envelope: { ...facts.envelope, id: intent.replacement_id },
      signers: facts.signers.slice(count).map((signer) => ({
        ...signer,
        signOrder: signer.signOrder - count,
        email:
          signer.signOrder === intent.correction_position
            ? intent.corrected_email
            : signer.email,
      })),
    },
    compare,
  );
  if (
    canonicalJson(expected) !==
      canonicalJson(buildManifest(replacement, compare)) ||
    remainingRouting(original, count) !==
      (await readTenantEnvelopeRouting(db, intent.replacement_id)) ||
    canonicalJson(frozenApprovalOf(original.manifest)) !==
      canonicalJson(await readApprovalSetting(db, intent.replacement_id))
  )
    throw mismatch();
}

async function materialize(
  context: TenantContext,
  original: TenantAgreement,
  intent: Intent,
) {
  const { priorVersion } = await provedCorrection(context, original);
  const count = intent.correction_signed_count;
  const storage = context.storage();
  const parent = await requireTenantEnvelope(
    context.database,
    original.workspaceId,
    original.envelopeId,
  );
  const pdf = (await storage.getObject(parent.sourcePdfKey)).body;
  if (sha256Hex(pdf) !== original.sourceSha256) throw mismatch();
  const id = intent.replacement_id;
  const key = buildEnvelopeOriginalPdfKey({
    envelopeId: id,
    userId: workspaceOwnerRef(original.workspaceId),
  });

  await withTransaction(async (tx) => {
    await lockTenantEnvelope(tx, original.workspaceId, original.envelopeId);
    const kept = await readIntent(
      tx,
      original.workspaceId,
      original.envelopeId,
    );
    if (!kept || kept.replacement_id !== id || kept.state !== "withdrawn")
      throw mismatch();
    if (kept.replacement_created_at !== null) return;
    // A separate deterministic key allows each envelope's own retention and deletion.
    // Retrying after a failed commit writes the same verified bytes to the same key.
    await storage.putObject({ body: pdf, contentType: "application/pdf", key });
    const args = [id, original.envelopeId];
    const at = Math.floor(context.now() / 1000);
    await tx.query(
      `INSERT INTO envelopes(id,workspace_id,title,status,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,
         source_pdf_hash,page_count,created_at,updated_at,tenant_record_version,tenant_routing,tenant_correction_of)
       SELECT $1,workspace_id,title,'draft',$3,source_pdf_filename,source_pdf_size_bytes,
         source_pdf_hash,page_count,$4,$4,2,$5,id FROM envelopes WHERE id=$2 AND status='voided'`,
      [...args, key, at, remainingRouting(original, count)],
    );
    await tx.query(
      `INSERT INTO envelope_pages(id,envelope_id,page_number,width_pt,height_pt)
       SELECT gen_random_uuid(),$1,page_number,width_pt,height_pt FROM envelope_pages WHERE envelope_id=$2`,
      args,
    );
    await tx.query(
      `INSERT INTO signers(id,envelope_id,name,email,sign_order,role,require_email_code,access_code_hash,created_at,updated_at)
       SELECT gen_random_uuid(),$1,name,CASE WHEN sign_order=$3 THEN $4 ELSE email END,sign_order-$6,role,
         require_email_code,access_code_hash,$5,$5 FROM signers WHERE envelope_id=$2 AND sign_order>$6`,
      [...args, kept.correction_position, kept.corrected_email, at, count],
    );
    await tx.query(
      `INSERT INTO fields(id,envelope_id,signer_id,type,page,x,y,width,height,required,label,options,group_id,created_at,updated_at)
       SELECT gen_random_uuid(),$1,n.id,f.type,f.page,f.x,f.y,f.width,f.height,f.required,f.label,f.options,f.group_id,f.created_at,$3
       FROM fields f JOIN signers s ON s.id=f.signer_id JOIN signers n ON n.envelope_id=$1 AND n.sign_order=s.sign_order-$4
       WHERE f.envelope_id=$2`,
      [...args, at, count],
    );
    await copyApprovalAssignments(
      tx,
      original.envelopeId,
      id,
      context.now(),
    );
    await assertClone(tx, original, kept, await readFacts(tx, id));
    await recordAuditEvent(
      {
        actorEmail: null,
        actorType: "sender",
        createdAt: at,
        envelopeId: id,
        event: "created",
        metadata: {
          correctedFrom: original.envelopeId,
          ...(priorVersion ? { priorVersion } : {}),
        },
      },
      tx,
    );
    await tx.query(
      "UPDATE dual_tenant_withdrawals SET replacement_created_at=$2 WHERE envelope_id=$1",
      [original.envelopeId, context.now()],
    );
  }, context.database);
}

export async function correctRecipient(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  body: Record<string, unknown>,
) {
  const original = await originalFor(
    context.database,
    presence.workspace.id,
    id,
  );
  const proved = await proveSender(context, presence);
  if (
    proved.organizationId !== original.organizationId ||
    proved.address !== original.ownerAddress ||
    proved.walletId !== original.walletId
  )
    throw mismatch();
  if (predecessorOf(original.manifest))
    throw new TenantError(
      "not_ready",
      "Recipient correction is unavailable for a linked contract successor. Its owner can still withdraw it.",
      409,
    );
  let intent = await readIntent(context.database, original.workspaceId, id);
  if (body.action === "correct") {
    const email = emailSchema.safeParse(body.email);
    if (
      body.confirm !== true ||
      !Number.isInteger(body.position) ||
      !email.success
    )
      throw new TenantError(
        "invalid_request",
        "Confirm the guest position and corrected email address.",
        400,
      );
    const target = { position: body.position as number, email: email.data };
    context = await authorizeMainnetOperation(context, original, "withdrawal", await withdrawalFeeIntent(context.database, original, target));
    if (intent) assertTarget(intent, target);
    else await reserve(context, original, target);
    intent = await readIntent(context.database, original.workspaceId, id);
  }
  if (!intent) throw conflict("There is no confirmed correction to resume.");
  if (intent.replacement_created_at !== null) return;
  await withdrawAgreement(context, presence, id, { confirm: true });
  intent = await readIntent(context.database, original.workspaceId, id);
  if (intent?.state === "withdrawn" && intent.replacement_created_at === null)
    await materialize(context, original, intent);
}

/** Resolve the parent from the held envelope in the owner's workspace, never from a client-supplied id. */
async function replacementSource(
  db: DbExecutor,
  workspace: string,
  child: string,
) {
  const row = await queryOne<{ parent: string | null }>(
    db,
    "SELECT tenant_correction_of AS parent FROM envelopes WHERE id=$1 AND workspace_id=$2",
    [child, workspace],
  );
  if (!row?.parent) return null;
  const original = await originalFor(db, workspace, row.parent);
  const intent = await readIntent(db, workspace, row.parent);
  if (
    !intent ||
    intent.replacement_id !== child ||
    intent.state !== "withdrawn" ||
    intent.replacement_created_at === null
  )
    throw mismatch();
  return { original, intent };
}

export async function freshCorrectionLink(
  context: TenantContext,
  workspace: string,
  child: string,
) {
  const source = await replacementSource(context.database, workspace, child);
  if (!source) return undefined;
  const proof = await provedCorrection(context, source.original);
  await checkPriorVersion(context.database, child, proof.priorVersion);
  return proof.pointer;
}

async function checkPriorVersion(
  db: DbExecutor,
  child: string,
  expected: Awaited<ReturnType<typeof provedCorrection>>["priorVersion"],
) {
  if (!expected) return;
  const entries = await db.query(
    "SELECT metadata->'priorVersion' AS prior FROM audit_events WHERE envelope_id=$1 AND event='created'",
    [child],
  );
  if (
    entries.rows.length !== 1 ||
    canonicalJson(entries.rows[0]?.prior) !== canonicalJson(expected)
  )
    throw mismatch();
}

export async function priorVersionForPublication(
  context: TenantContext,
  child: TenantAgreement,
) {
  const pointer = frozenCorrectionOf(child.manifest);
  if (!pointer?.startsWith("v2:")) return undefined;
  const source = await replacementSource(
    context.database,
    child.workspaceId,
    child.envelopeId,
  );
  if (!source) throw mismatch();
  const proof = await provedCorrection(context, source.original);
  if (proof.pointer !== pointer || !proof.priorVersion) throw mismatch();
  await checkPriorVersion(
    context.database,
    child.envelopeId,
    proof.priorVersion,
  );
  return proof.priorVersion;
}

/** Private preimages for the owner; all public evidence contains only their salted digests. */
export async function downloadPriorSignatures(
  context: TenantContext,
  presence: Pick<ViewerPresence, "workspace" | "role">,
  id: string,
) {
  if (presence.role !== "owner")
    throw new TenantError(
      "invalid_request",
      "Only the owner can download private original signature evidence.",
      403,
    );
  const original = await originalFor(
    context.database,
    presence.workspace.id,
    id,
  );
  if (
    original.walletId !== presence.workspace.walletId ||
    original.organizationId !== presence.workspace.organizationId
  )
    throw mismatch();
  const proof = await provedCorrection(context, original);
  if (!proof.priorVersion)
    throw conflict(
      "This agreement has no original signatures preserved by correction.",
    );
  return {
    schema: "signudoc-original-signatures-v1",
    businessRef: original.businessRef,
    sourceSha256: original.sourceSha256,
    manifestSha256: original.manifestSha256,
    manifestUtf8: original.manifest.toString("utf8"),
    withdrawal: proof.receipt,
    signatures: proof.prefix.slice(1).map((entry) => ({
      actionId: entry.actionId,
      evidenceSha256: entry.evidence,
      evidenceUtf8: entry.proof!.evidence.toString("utf8"),
    })),
  };
}

export async function verifyCorrectionDraft(
  db: DbExecutor,
  workspace: string,
  facts: AgreementFacts,
) {
  const source = await replacementSource(db, workspace, facts.envelope.id);
  if (source) await assertClone(db, source.original, source.intent, facts);
}

type AgreementReference = { envelopeId: string; businessRef: string | null };
export type TenantCorrectionView = {
  state: "available" | "pending" | "reissued" | "replacement";
  canCorrect: boolean;
  original: AgreementReference;
  replacement: AgreementReference | null;
} | null;

export async function tenantCorrectionView(
  db: DbExecutor,
  workspace: string,
  id: string,
  businessRef: string | null,
  available: boolean,
  owner: boolean,
): Promise<TenantCorrectionView> {
  const relation = await queryOne<{
    original: string;
    parent_ref: string;
    replacement: string | null;
    child_ref: string | null;
    made: number | null;
  }>(
    db,
    `SELECT w.envelope_id AS original,p.business_ref AS parent_ref,e.id AS replacement,a.business_ref AS child_ref,
        w.replacement_created_at AS made
     FROM dual_tenant_withdrawals w JOIN dual_tenant_agreements p ON p.envelope_id=w.envelope_id
     LEFT JOIN envelopes e ON e.id=w.replacement_id AND e.workspace_id=w.workspace_id
     LEFT JOIN dual_tenant_agreements a ON a.envelope_id=e.id
     WHERE w.workspace_id=$1 AND w.correction_position IS NOT NULL AND (w.envelope_id=$2 OR w.replacement_id=$2)
     ORDER BY (w.envelope_id=$2) DESC LIMIT 1`,
    [workspace, id],
  );
  if (!relation)
    return available
      ? {
          state: "available",
          canCorrect: owner,
          original: { envelopeId: id, businessRef },
          replacement: null,
        }
      : null;
  const child = id !== relation.original;
  return {
    state: child
      ? "replacement"
      : relation.made === null
        ? "pending"
        : "reissued",
    original: {
      envelopeId: relation.original,
      businessRef: relation.parent_ref,
    },
    replacement: relation.replacement
      ? { envelopeId: relation.replacement, businessRef: relation.child_ref }
      : null,
    canCorrect: owner && (child ? available : relation.made === null),
  };
}
