import { randomUUID } from "node:crypto";
import { z } from "zod";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import { signingFieldSubmissionSchema, type SigningFieldSubmission } from "../schemas/field.ts";
import type { TenantContext } from "./context.ts";
import { recheckStage } from "./record.ts";
import { latestWrite, readTenantAgreement, readTenantWrites, type TenantAgreement } from "./store.ts";
import { tenantRecordOf } from "./protocol.ts";

export const signingProgressInput = z.object({
  revision: z.uuid().nullable(),
  fields: z.array(signingFieldSubmissionSchema).max(300),
}).strict();

type Subject = { envelopeId: string; signerId: string; tokenHash: string };
type SavedRow = {
  manifest_sha256: string;
  revision: string;
  saved_at: string;
  seal_key_id: string;
  sealed_fields: Buffer;
};

const purpose = (subject: Subject, agreement: TenantAgreement) =>
  `guest-signing-progress|${subject.envelopeId}|${subject.tokenHash}|${agreement.manifestSha256}`;

export async function signingProgressAvailable(db: DbExecutor): Promise<boolean> {
  return (await queryOne<{ present: boolean }>(
    db, "select to_regclass('public.dual_tenant_signing_progress') is not null as present",
  ))?.present === true;
}

export async function readSigningProgress(context: TenantContext, db: DbExecutor, subject: Subject) {
  const row = await queryOne<SavedRow>(
    db,
    `select d.revision::text, d.manifest_sha256, d.saved_at, d.seal_key_id, d.sealed_fields
      from dual_tenant_signing_progress d
      join signers s on s.id=d.signer_id and s.envelope_id=d.envelope_id
      join envelopes e on e.id=d.envelope_id
      where d.signer_id=$1 and d.envelope_id=$2 and d.token_sha256=$3
        and s.signing_token_hash=$3 and s.status='notified' and e.status='sent'
        and not dual_tenant_withdrawal_held(e.id)`,
    [subject.signerId, subject.envelopeId, subject.tokenHash],
  );
  if (!row || row.seal_key_id !== context.key.keyId) return undefined;
  const agreement = await confirmedAgreement(context, db, subject.envelopeId);
  if (!agreement || row.manifest_sha256 !== agreement.manifestSha256) return undefined;
  const parsed = signingProgressInput.shape.fields.safeParse(
    openJson(context.key.key, row.sealed_fields, subject.signerId, purpose(subject, agreement)),
  );
  return parsed.success
    ? { fields: parsed.data, revision: row.revision, savedAt: Number(row.saved_at) }
    : undefined;
}

async function confirmedAgreement(context: TenantContext, db: DbExecutor, envelopeId: string) {
  const agreement = await readTenantAgreement(db, envelopeId);
  if (!agreement) return null;
  const record = tenantRecordOf(agreement);
  if (record.version !== 2) return null;
  const writes = await readTenantWrites(db, envelopeId);
  const stage = record.stages.findLast((step) => latestWrite(writes, step)?.settled === "confirmed");
  return stage && (await recheckStage(context, agreement, stage, db)).ok ? agreement : null;
}

export async function storeSigningProgress(
  context: TenantContext,
  db: DbExecutor,
  subject: Subject,
  fields: SigningFieldSubmission[],
  expected: string | null,
) {
  const agreement = await confirmedAgreement(context, db, subject.envelopeId);
  if (!agreement) return { state: "unavailable" } as const;

  const previous = await queryOne<{ revision: string }>(
    db, "select revision::text from dual_tenant_signing_progress where signer_id=$1",
    [subject.signerId],
  );
  if ((previous?.revision ?? null) !== expected) return { state: "conflict" } as const;
  const revision = randomUUID();
  const savedAt = context.now();
  await db.query(
    `insert into dual_tenant_signing_progress (
      signer_id,envelope_id,token_sha256,manifest_sha256,revision,saved_at,seal_key_id,sealed_fields
    ) values ($1,$2,$3,$4,$5,$6,$7,$8)
    on conflict (signer_id) do update set revision=excluded.revision, saved_at=excluded.saved_at,
      seal_key_id=excluded.seal_key_id, sealed_fields=excluded.sealed_fields`,
    [
      subject.signerId, subject.envelopeId, subject.tokenHash, agreement.manifestSha256,
      revision, savedAt, context.key.keyId,
      sealJson(context.key.key, fields, subject.signerId, purpose(subject, agreement)),
    ],
  );
  return { state: "saved", revision, savedAt } as const;
}
