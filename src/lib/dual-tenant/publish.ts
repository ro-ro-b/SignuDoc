import { workspaceNetwork, workspaceNetworkOrigin } from "../dual-workspace/protocol.ts";
import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { frozenAssurance } from "./assurance.ts";
import { frozenAgreementType } from "./agreement-type.ts";
import { priorVersionForPublication } from "./correction.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { isPrivateFingerprintMode, nativeSnapshotFor } from "./private-fingerprint.ts";
import { linkedAgreementOpenings } from "./linked-agreement-openings.ts";
import { readHolderViewReports } from "./holder-view-reports.ts";
import { X509Certificate } from "node:crypto";
import { createHash, timingSafeEqual } from "node:crypto";

import { queryOne, type DbExecutor, type DbPool } from "../db/connection.ts";
import { getSealIdentity, trustedInstallSealPins } from "../services/seal-identity.ts";
import { checkCertificateAgreement, checkWorkspaceSeal, VERDICT } from "../../../public/verify/dual/lib/seal-check.js";
import { findSignatures } from "../services/pdf-incremental.ts";
import { readCms } from "../services/pdf-ltv.ts";
import { createStorageService, type StorageService } from "../services/storage.ts";
import type { EnvSource } from "../utils/env.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import type { TenantContext } from "./context.ts";
import {
  routingPlanOf,
  BUSINESS_REF_PATTERN,
  TENANT_SNAPSHOT_SCHEMA,
  TENANT_V2_SNAPSHOT_SCHEMA,
  TenantError,
  tenantRecordOf,
} from "./protocol.ts";
import {
  isPlainObject,
  isTenantV2Snapshot,
  tenantDataHash,
  tenantV2SnapshotProblems,
  v2CarriesForward,
} from "./snapshot.ts";
import {
  latestWrite,
  readTenantAgreement,
  readTenantAgreementByRef,
  readTenantWrites,
  tenantTablesExist,
} from "./store.ts";

// The app's own public record of each completed workspace agreement, for
// the verifier (public/verify/tenant) and for anyone else. It is built once,
// when the completion is confirmed on Dual and released, stored as text, and
// served exactly as stored.
//
// It holds public values only: the reference, the sender organization's
// Dual id, the custodial account that owns the object and took every action,
// the template, its digest, the object, each action with its number, digest
// and snapshot, the sealed PDF's SHA-256 and the install certificate's
// fingerprint. No name, no email address, no title, no document content.
// Each verifier should still read Dual itself, as the browser verifier does.
//
// An agreement recorded under owner-update-v1 says so (`policy`): a verifier
// then holds its template to Dual's owner rule and reads the object's whole
// public history. A legacy agreement's record is exactly as the release
// before published it, with no policy; one already published is served as
// stored and never built again.
//
// An owner-update-v2 agreement's record (1 to 10 guests) has the same
// fields, under record_schema signudoc-tenant-record-v2 and snapshot_schema
// signudoc-tenant-agreement-v2, with its policy and its number of guests
// (signer_count, a number), and one stage per action: issued, signed_1 …
// signed_N, completed. Still no name, address, title or document content.
// The registry and its entries keep their schema.

export const TENANT_RECORD_SCHEMA = "signudoc-tenant-record-v1";
export const TENANT_V2_RECORD_SCHEMA = "signudoc-tenant-record-v2";
/** A full opening, handed only to an authenticated owner or guest. Never public by ref. */
export const PRIVATE_AGREEMENT_RECEIPT_SCHEMA = "signudoc-private-agreement-receipt-v1";
export const TENANT_REGISTRY_SCHEMA = "signudoc-tenant-registry-v1";

const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** The install's seal certificate fingerprint: what a verifier pins. */
export async function installCertificateSha256(
  database: DbPool,
): Promise<string> {
  const identity = await getSealIdentity({ database });
  const pem = identity.certificateChainPem[0];

  if (!pem) {
    throw new TenantError(
      "not_ready",
      "The install has no seal certificate.",
      500,
    );
  }

  return new X509Certificate(pem).fingerprint256.replaceAll(":", "").toLowerCase();
}

type RetainedPdf = {
  bytes?: Uint8Array;
  env?: EnvSource;
  guestCount?: number;
  storage?: () => Pick<StorageService, "getObject">;
};

function pinRecoveryError(detail: string) {
  return new TenantError(
    "mismatch",
    detail +
      " Restore the exact completed PDF and its independently trusted original installation certificate or fingerprint before retrying publication.",
    409,
  );
}

/** Historical agreements can predate the completion audit's certificate pin.
 * Only a trusted installation certificate verifying the original full PDF can
 * establish that pin. Guest certificates and file-supplied keys grant no trust.
 */
async function recoverHistoricalSealPin(
  database: DbPool,
  envelopeId: string,
  fileSha256: string,
  source: RetainedPdf,
) {
  const envelope = await queryOne<{
    key: string | null;
    digest: string | null;
  }>(
    database,
    "SELECT signed_pdf_key AS key, signed_pdf_sha256 AS digest FROM envelopes WHERE id = $1",
    [envelopeId],
  );
  if (!envelope?.key || envelope.digest !== fileSha256) {
    throw pinRecoveryError(
      "The sealed PDF reference or original completion digest is unavailable or differs.",
    );
  }
  let bytes = source.bytes;
  if (!bytes) {
    try {
      bytes = (
        await (source.storage ?? createStorageService)().getObject(envelope.key)
      ).body;
    } catch {
      throw pinRecoveryError("The original sealed PDF could not be read.");
    }
  }
  if (createHash("sha256").update(bytes).digest("hex") !== fileSha256) {
    throw pinRecoveryError(
      "The retained PDF differs from the recorded completed file.",
    );
  }
  // Only attempt verification against enrolled certificates actually present in
  // the final revision. This keeps recovery independent of the number of rotations.
  let embedded: string[];
  try {
    const last = findSignatures(bytes).at(-1);
    if (!last || last.byteRange[2] + last.byteRange[3] !== bytes.length) {
      throw new Error("Missing full-file signature");
    }
    embedded = readCms(last.contents).certificates.map((cert) =>
      createHash("sha256").update(cert).digest("hex"),
    );
  } catch {
    throw pinRecoveryError(
      "The retained PDF has no readable installation seal covering its final revision.",
    );
  }
  const trusted = await trustedInstallSealPins(database, source.env);
  for (const pin of new Set(embedded)) {
    if (!trusted.has(pin)) continue;
    const input = { bytes, pinSha256: pin, expectedFileSha256: fileSha256 };
    const verified = source.guestCount
      ? await checkCertificateAgreement(input, source.guestCount)
      : await checkWorkspaceSeal(input);
    if (String(verified?.verdict) === VERDICT.VALID_PINNED) return pin;
  }
  throw pinRecoveryError(
    "No enrolled installation certificate verifies the retained PDF.",
  );
}

/** The original transaction records the exact certificate alongside the sealed digest. */
export async function retainedSealPin(database: DbPool, envelopeId: string, fileSha256: string, source: RetainedPdf = {}): Promise<string> {
  const row = await queryOne<{ pin: string | null; digest: string | null }>(database,
    `SELECT metadata->>'sealCertificateSha256' AS pin, metadata->>'signedPdfSha256' AS digest
       FROM audit_events WHERE envelope_id = $1 AND event = 'completed' AND metadata ? 'sealCertificateSha256'`,
    [envelopeId]);
  if (!row) return recoverHistoricalSealPin(database, envelopeId, fileSha256, source);
  if (row.digest !== fileSha256 || !row.pin || !/^[a-f0-9]{64}$/.test(row.pin)) {
    throw new TenantError("mismatch", "The stored seal fingerprint differs from the completed agreement.", 409);
  }
  return row.pin;
}

/** Built once at release. Throws unless every stage is confirmed. */
export async function buildTenantRegistration(
  context: TenantContext,
  envelopeId: string,
): Promise<string> {
  const agreement = await readTenantAgreement(context.database, envelopeId);
  const writes = await readTenantWrites(context.database, envelopeId);

  if (!agreement?.objectId || !agreement.templateId || !agreement.templateSha256) {
    throw new TenantError("not_ready", "The agreement is not recorded.", 409);
  }

  const record = tenantRecordOf(agreement);
  const { policy } = record;
  const stages = record.stages.map((stage) => {
    const write = latestWrite(writes, stage);

    if (write?.settled !== "confirmed" || !write.snapshot || !write.resultId) {
      throw new TenantError(
        "not_ready",
        `${stage} is not confirmed on Dual.`,
        409,
      );
    }

    const facts = write.facts ?? {};

    return {
      stage,
      action_id: write.resultId,
      nonce: write.nonce,
      data_hash: write.dataHash,
      prev_state_hash: facts.prev_state_hash ?? null,
      next_state_hash: facts.next_state_hash ?? null,
      state_change_id: facts.state_change_id ?? null,
      snapshot: write.snapshot,
    };
  });
  const finalSha256 = stages[stages.length - 1]!.snapshot.final_sha256;
  const completedOn = new Date(context.now()).toISOString().slice(0, 10);
  const registryEntry = {
    business_ref: agreement.businessRef,
    completed_on: completedOn,
    final_sha256: finalSha256,
    organization_id: agreement.organizationId,
  };

  if (record.version === 2) {
    // Published only as the exact chain it is: each stage's snapshot of its
    // own stage, linked to the one before, its digest the one Dual
    // committed to, and its action numbers rising.
    const privateMode = isPrivateFingerprintMode(agreement.nativeMode);
    const agreementType = frozenAgreementType(agreement.manifest);
    const problems = stages.flatMap((entry, index) => {
      const own = tenantV2SnapshotProblems(entry.snapshot, entry.stage, {
        businessRef: agreement.businessRef,
        organizationId: agreement.organizationId,
        signerCount: record.signerCount,
      });
      if ((entry.snapshot as { signer_assurance?: string }).signer_assurance !== frozenAssurance(agreement.manifest)) own.push("certificate policy differs from the frozen agreement");
      if ((entry.snapshot as { agreement_type?: string }).agreement_type !== agreementType) own.push("agreement type differs from the frozen agreement");
      if ((entry.snapshot as { routing_plan?: string }).routing_plan !== routingPlanOf(record.routing)) own.push("routing plan differs from the frozen agreement");
      if (
        (entry.snapshot as { predecessor?: string }).predecessor !==
        predecessorOf(agreement.manifest)
      )
        own.push("predecessor differs from frozen agreement");
      if ((entry.snapshot as { correction?: string }).correction !== frozenCorrectionOf(agreement.manifest)) own.push("correction differs from the frozen agreement");
      const before = stages[index - 1];

      if (
        before &&
        (!isTenantV2Snapshot(before.snapshot) ||
          !isTenantV2Snapshot(entry.snapshot) ||
          !v2CarriesForward(before.snapshot, entry.snapshot) ||
          !(Number(entry.nonce) > Number(before.nonce)))
      ) {
        own.push("it does not follow on from the stage before");
      }

      if (entry.data_hash !== tenantDataHash(nativeSnapshotFor(agreement, entry.snapshot, workspaceNetwork(context.transport.bases)))) {
        own.push("its digest is not its snapshot's");
      }

      return own.map((problem) => `${entry.stage}: ${problem}`);
    });

    if (problems.length > 0) {
      throw new TenantError(
        "mismatch",
        `The agreement's confirmed stages do not make one exact record (${problems.join("; ")}). Nothing was published; stop and investigate.`,
        409,
      );
    }

    const actions = String(stages.length);
    const priorVersion = await priorVersionForPublication(context,agreement);
    const browserViewReports = privateMode
      ? await readHolderViewReports(context.database, envelopeId, stages)
      : undefined;

    return jsonText({
      ...(privateMode ? {} : {registry_entry: registryEntry}),
      record: {
        record_schema: privateMode ? PRIVATE_AGREEMENT_RECEIPT_SCHEMA : TENANT_V2_RECORD_SCHEMA,
        ...(privateMode ? {
          ...(agreementType ? { agreement_type: agreementType } : {}),
          native_mode: agreement.nativeMode,
          salt: Buffer.from(agreement.privateFingerprintSalt!).toString("hex"),
          template_name: agreement.templateName,
          ...(browserViewReports === undefined ? {} : { browser_view_reports: browserViewReports }),
          ...await linkedAgreementOpenings(context, agreement),
        } : {}),
        network: `dual-${workspaceNetwork(context.transport.bases)}`,
        dual_origin: workspaceNetworkOrigin(context.transport.bases),
        snapshot_schema: TENANT_V2_SNAPSHOT_SCHEMA,
        policy,
        signer_count: record.signerCount,
        business_ref: agreement.businessRef,
        organization_id: agreement.organizationId,
        owner: agreement.ownerAddress,
        template_id: agreement.templateId,
        template_sha256: agreement.templateSha256,
        object_id: agreement.objectId,
        final_sha256: finalSha256,
        stages,
        ...(priorVersion ? {previous_signatures:priorVersion.signatures} : {}),
        seal: {
          certificate_sha256: await retainedSealPin(context.database, envelopeId, String(finalSha256), {
            storage: context.storage, guestCount: frozenAssurance(agreement.manifest) ? record.signerCount : undefined,
          }),
        },
        completed_on: completedOn,
        provenance: privateMode ? `Private holder receipt issued by the SignuDoc installation that sealed the PDF. Verify every signing step against its public fingerprint on Dual ${workspaceNetwork(context.transport.bases) === "mainnet" ? "Mainnet" : "Sandbox"}.` : `Published by the SignuDoc installation that sealed the PDF, once Dual Sandbox showed every stage. The object, its template and its ${actions} actions (the mint, one for each of the ${String(record.signerCount)} guests in signing order, and the completion) belong to the sender organization named here and were read back from Dual's public routes before publication. The template leaves update to Dual's owner rule, and the object's whole public history was exactly these ${actions} actions. Read Dual yourself to check them.`,
      },
    });
  }

  return jsonText({
    registry_entry: registryEntry,
    record: {
      record_schema: TENANT_RECORD_SCHEMA,
      network: `dual-${workspaceNetwork(context.transport.bases)}`,
      dual_origin: workspaceNetworkOrigin(context.transport.bases),
      snapshot_schema: TENANT_SNAPSHOT_SCHEMA,
      ...(policy === "legacy" ? {} : { policy }),
      business_ref: agreement.businessRef,
      organization_id: agreement.organizationId,
      owner: agreement.ownerAddress,
      template_id: agreement.templateId,
      template_sha256: agreement.templateSha256,
      object_id: agreement.objectId,
      final_sha256: finalSha256,
      stages,
      seal: {
        certificate_sha256: await retainedSealPin(context.database, envelopeId, String(finalSha256), { storage: context.storage }),
      },
      completed_on: completedOn,
      provenance:
        policy === "legacy"
          ? "Published by the SignuDoc installation that sealed the PDF, once Dual Sandbox showed every stage. The object, its template and its four actions belong to the sender organization named here and were read back from Dual's public routes before publication. Read Dual yourself to check them."
          : "Published by the SignuDoc installation that sealed the PDF, once Dual Sandbox showed every stage. The object, its template and its four actions belong to the sender organization named here and were read back from Dual's public routes before publication. The template leaves update to Dual's owner rule, and the object's whole public history was exactly these four actions. Read Dual yourself to check them.",
    },
  });
}

function storedParts(registration: string | null): Record<string, unknown> | null {
  if (!registration) {
    return null;
  }

  const parsed: unknown = JSON.parse(registration);

  return isPlainObject(parsed) ? parsed : null;
}

/**
 * Whether a stored registration publishes this agreement: a record and a
 * registry entry, both naming its reference. What the retention period
 * archives must be exactly that before anything private goes.
 */
export function isPublishedRegistration(
  registration: string | null,
  businessRef: string,
): boolean {
  let parts: Record<string, unknown> | null;

  try {
    parts = storedParts(registration);
  } catch {
    return false;
  }

  const record = parts?.record;
  const entry = parts?.registry_entry;

  return isPlainObject(record) && record.business_ref === businessRef && (
    record.record_schema === PRIVATE_AGREEMENT_RECEIPT_SCHEMA ||
    (isPlainObject(entry) && entry.business_ref === businessRef)
  );
}

// Published records of agreements whose private data the workspace's
// retention period removed (src/lib/dual-tenant/retention.ts): the same
// registration text, kept in a table of its own. A database the migration
// has not reached has none.
let archiveSeen = false;
let archiveMissingUntil = 0;

/** For tests that create or drop the table. */
export function forgetArchivedRecordsTableForTests() {
  archiveSeen = false;
  archiveMissingUntil = 0;
}

export async function archivedRecordsTableExists(database: DbExecutor) {
  if (archiveSeen) {
    return true;
  }

  if (Date.now() < archiveMissingUntil) {
    return false;
  }

  const result = await database.query<{ present: boolean }>(
    `SELECT to_regclass('public.dual_tenant_archived_records') IS NOT NULL AS present`,
  );

  archiveSeen = result.rows[0]?.present === true;
  archiveMissingUntil = archiveSeen ? 0 : Date.now() + 5_000;

  return archiveSeen;
}

/** The published record of one agreement, as JSON text, or null. */
export async function tenantRecordDocument(
  database: DbExecutor,
  businessRef: string,
): Promise<string | null> {
  if (
    !BUSINESS_REF_PATTERN.test(businessRef) ||
    !(await tenantTablesExist(database))
  ) {
    return null;
  }

  const agreement = await readTenantAgreementByRef(database, businessRef);
  let registration: string | null = null;

  if (agreement) {
    registration = agreement.completionReleasedAt
      ? agreement.registration
      : null;
  } else if (await archivedRecordsTableExists(database)) {
    const archived = await database.query<{ registration: string }>(
      `SELECT registration FROM dual_tenant_archived_records WHERE business_ref = $1`,
      [businessRef],
    );

    registration = archived.rows[0]?.registration ?? null;
  }

  const record = storedParts(registration)?.record;

  // Holder receipts never become public merely because the agreement later
  // moves to the archive table. The authenticated holder download is the
  // only delivery route for this opening.
  return isPlainObject(record) && record.record_schema !== PRIVATE_AGREEMENT_RECEIPT_SCHEMA
    ? jsonText(record)
    : null;
}

/**
 * The portable private opening for an authorised workspace holder. This is
 * intentionally keyed by the internal envelope id and workspace session,
 * never by business reference; it is not available from a public verifier or
 * archive lookup.
 */
export async function tenantHolderReceiptDocument(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<string | null> {
  if (!(await tenantTablesExist(database))) return null;
  const agreement = await readTenantAgreement(database, envelopeId);
  if (
    !agreement ||
    agreement.workspaceId !== workspaceId ||
    !agreement.completionReleasedAt
  ) {
    return null;
  }
  const record = storedParts(agreement.registration)?.record;
  return isPlainObject(record) && record.record_schema === PRIVATE_AGREEMENT_RECEIPT_SCHEMA
    ? jsonText(record)
    : null;
}

const HOLDER_OBJECT_ID = /^[0-9a-f]{24}$/;
const HOLDER_RECEIPT_SHA256 = /^[0-9a-f]{64}$/;

/**
 * Public, yes/no installation check for a holder-supplied receipt digest.
 * This deliberately reads no value from the request except an object id and
 * hash, and returns no reference, registration, or distinction between a
 * missing object and a wrong receipt.
 */
export async function confirmsHolderReceipt(
  database: DbExecutor,
  objectId: string,
  receiptSha256: string,
): Promise<boolean> {
  if (!HOLDER_OBJECT_ID.test(objectId) || !HOLDER_RECEIPT_SHA256.test(receiptSha256)) return false;
  if (!(await tenantTablesExist(database))) throw new Error("Receipt confirmation storage is unavailable.");
  const archive = await archivedRecordsTableExists(database);
  const result = await database.query<{ registration: string | null }>(
    archive
      ? `
          SELECT registration FROM dual_tenant_agreements
          WHERE object_id = $1 AND completion_released_at IS NOT NULL AND registration IS NOT NULL
          UNION ALL
          SELECT registration FROM dual_tenant_archived_records
          WHERE object_id = $1 AND registration IS NOT NULL
        `
      : `
          SELECT registration FROM dual_tenant_agreements
          WHERE object_id = $1 AND completion_released_at IS NOT NULL AND registration IS NOT NULL
        `,
    [objectId],
  );
  // An object has one agreement. Ambiguity is a failed confirmation rather
  // than an oracle about either private registration.
  if (result.rows.length !== 1) return false;
  const record = storedParts(result.rows[0]?.registration ?? null)?.record;
  if (
    !isPlainObject(record) ||
    record.record_schema !== PRIVATE_AGREEMENT_RECEIPT_SCHEMA ||
    record.object_id !== objectId
  ) {
    return false;
  }
  const actual = createHash("sha256").update(canonicalJson(record)).digest();
  const expected = Buffer.from(receiptSha256, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Every published agreement of this install, as JSON text. */
export async function tenantRegistry(database: DbExecutor, network: "sandbox" | "mainnet" = "sandbox"): Promise<string> {
  const agreements: unknown[] = [];

  if (await tenantTablesExist(database)) {
    const rows = await database.query<{ registration: string }>(
      (await archivedRecordsTableExists(database))
        ? `
            SELECT registration
            FROM (
              SELECT registration, completion_released_at, business_ref
              FROM dual_tenant_agreements
              WHERE completion_released_at IS NOT NULL AND registration IS NOT NULL
              UNION ALL
              SELECT registration, completion_released_at, business_ref
              FROM dual_tenant_archived_records
            ) published
            WHERE registration::jsonb ? 'registry_entry'
            ORDER BY completion_released_at ASC, business_ref ASC
            LIMIT 1000
          `
        : `
            SELECT registration
            FROM dual_tenant_agreements
            WHERE completion_released_at IS NOT NULL AND registration IS NOT NULL
              AND registration::jsonb ? 'registry_entry'
            ORDER BY completion_released_at ASC
            LIMIT 1000
          `,
    );

    for (const { registration } of rows.rows) {
      const parts = storedParts(registration);
      const entry = parts?.registry_entry;
      const record = parts?.record;

      if (isPlainObject(entry) && (!isPlainObject(record) || record.record_schema !== PRIVATE_AGREEMENT_RECEIPT_SCHEMA)) {
        agreements.push(entry);
      }
    }
  }

  return jsonText({
    registry_schema: TENANT_REGISTRY_SCHEMA,
    network: `dual-${network}`,
    record_path: "/api/dual-tenant/verify/{business_ref}",
    agreements,
  });
}
