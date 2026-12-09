import { queryOne, type DbExecutor } from "../db/connection.ts";
import type { SigningFieldSubmission } from "../schemas/field.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { ACTION_ID_PATTERN, DUAL_ID_PATTERN, TenantError } from "./protocol.ts";
import { sha256Hex } from "./snapshot.ts";
import type { WalletConsentScope } from "./wallet-consent.ts";

const ADDRESS = /^0x[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;

function mismatch() {
  return new TenantError(
    "mismatch",
    "The wallet assignment could not be matched to this agreement’s Dual record.",
    409,
  );
}

export function assignedWallets(
  addresses: readonly (string | null | undefined)[],
) {
  if (addresses.every((address) => address == null)) return undefined;
  if (
    addresses.length > 10 ||
    addresses.some(
      (address) => !address || !ADDRESS.test(address) || /^0x0+$/.test(address),
    ) ||
    new Set(addresses).size !== addresses.length
  )
    throw mismatch();
  return addresses as readonly string[];
}

export function frozenWallets(manifest: Buffer) {
  const value = JSON.parse(manifest.toString("utf8"))?.participant_wallets;
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((address) => typeof address !== "string")
  )
    throw mismatch();
  return assignedWallets(value);
}

export async function participantWalletAddress(
  database: DbExecutor,
  signerId: string,
): Promise<string | null> {
  const row = await queryOne<{ address: string | null }>(
    database,
    "SELECT to_jsonb(s)->>'signing_wallet_address' AS address FROM signers s WHERE id=$1",
    [signerId],
  );
  return row?.address ?? null;
}

export function walletAnswersSha256(fields: readonly SigningFieldSubmission[]) {
  return sha256Hex(
    Buffer.from(
      canonicalJson(
        [...fields].sort((a, b) =>
          a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0,
        ),
      ),
    ),
  );
}

/** The installation's database is the network boundary, including guest routes
 * that do not have a workspace session. Old unmarked databases are Sandbox. */
export async function walletConsentNetwork(database: DbExecutor): Promise<"mainnet" | "sandbox"> {
  const marker = await queryOne<{ marked: boolean }>(database, "SELECT to_regclass('public.signudoc_network_binding') IS NOT NULL AS marked");
  if (!marker?.marked) return "sandbox";
  const binding = await queryOne<{ network: string }>(database, "SELECT network FROM public.signudoc_network_binding WHERE singleton");
  if (binding?.network !== "mainnet") throw mismatch();
  return "mainnet";
}

/** Build the same intent for the wallet prompt and for consumption under the signing lock. */
export async function readWalletConsentScope(
  database: DbExecutor,
  target: {
    envelopeId: string;
    signerId: string;
    tokenSha256: string;
    answersSha256: string;
    viewSha256?: string;
  },
): Promise<WalletConsentScope | null> {
  const row = await queryOne<{
    address: string | null;
    position: number | string;
    signerStatus: string;
    envelopeStatus: string;
    tokenSha256: string | null;
    tokenExpiresAt: number | string | null;
    agreementExpiresAt: number | string | null;
    organizationId: string | null;
    objectId: string | null;
    sourceSha256: string | null;
    manifest: Buffer | null;
    manifestSha256: string | null;
    issuedActionId: string | null;
    issuedObjectId: string | null;
    issued: {
      stage?: string;
      organization_id?: string;
      manifest_sha256?: string;
      source_sha256?: string;
    } | null;
  }>(
    database,
    `SELECT to_jsonb(s)->>'signing_wallet_address' AS address,
       s.sign_order AS position, s.status AS "signerStatus",
       e.status AS "envelopeStatus", s.signing_token_hash AS "tokenSha256",
       s.signing_token_expires_at AS "tokenExpiresAt",
       e.expires_at AS "agreementExpiresAt",
       a.organization_id AS "organizationId", a.object_id AS "objectId",
       a.source_sha256 AS "sourceSha256", a.manifest,
       a.manifest_sha256 AS "manifestSha256", w.result_id AS "issuedActionId",
       w.object_id AS "issuedObjectId",
       w.snapshot AS issued
     FROM signers s JOIN envelopes e ON e.id=s.envelope_id
     LEFT JOIN dual_tenant_agreements a ON a.envelope_id=e.id
     LEFT JOIN dual_tenant_writes w ON w.envelope_id=e.id AND w.step='issued' AND w.settled='confirmed'
     WHERE s.id=$1 AND e.id=$2 AND s.role='signer'`,
    [target.signerId, target.envelopeId],
  );
  if (!row) throw mismatch();
  const expected = row.manifest ? frozenWallets(row.manifest) : undefined;
  if (!row.address && !expected) return null;
  const position = Number(row.position);
  if (
    !row.address ||
    !row.manifest ||
    !expected ||
    expected[position - 1] !== row.address ||
    row.signerStatus !== "notified" ||
    row.envelopeStatus !== "sent" ||
    row.tokenSha256 !== target.tokenSha256 ||
    !row.tokenExpiresAt ||
    !row.objectId ||
    !DUAL_ID_PATTERN.test(row.objectId) ||
    row.issuedObjectId !== row.objectId ||
    !row.organizationId ||
    !DUAL_ID_PATTERN.test(row.organizationId) ||
    !row.issuedActionId ||
    !ACTION_ID_PATTERN.test(row.issuedActionId) ||
    !row.manifestSha256 ||
    row.manifestSha256 !== sha256Hex(row.manifest) ||
    !row.sourceSha256 ||
    !DIGEST.test(row.sourceSha256) ||
    row.issued?.stage !== "issued" ||
    row.issued.organization_id !== row.organizationId ||
    row.issued.manifest_sha256 !== row.manifestSha256 ||
    row.issued.source_sha256 !== row.sourceSha256
  )
    throw mismatch();
  const network = await walletConsentNetwork(database);
  return {
    ...(network === "mainnet" ? { network } : {}),
    agreementObjectId: row.objectId,
    answersSha256: target.answersSha256,
    ...(target.viewSha256 ? { viewSha256: target.viewSha256 } : {}),
    documentSha256: row.sourceSha256,
    expiresAt: Math.min(
      Number(row.tokenExpiresAt),
      row.agreementExpiresAt == null
        ? Infinity
        : Number(row.agreementExpiresAt),
    ),
    invitationSha256: target.tokenSha256,
    issuedActionId: row.issuedActionId,
    manifestSha256: row.manifestSha256,
    organizationId: row.organizationId,
    signerPosition: position,
    walletAddress: row.address,
  };
}
