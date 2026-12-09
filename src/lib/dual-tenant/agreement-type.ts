import {
  AGREEMENT_TYPE_LABELS,
  agreementTypeMatchesLinks,
} from "../../../public/verify/tenant/private-receipt-check.js";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { TenantError } from "./protocol.ts";

export type AgreementType = keyof typeof AGREEMENT_TYPE_LABELS;
export type GeneratedAgreementType = Extract<AgreementType, "service_quote" | "service_quote_amendment">;

function mismatch(): never {
  throw new TenantError("mismatch", "The agreement type does not match its recorded workflow.", 409);
}

/** Freeze the server-generated draft intent after checking the draft's links under its row lock. */
export async function freezeAgreementType(
  database: DbExecutor,
  envelopeId: string,
  predecessor: string | undefined,
  correction: string | undefined,
): Promise<AgreementType> {
  const row = await queryOne<{ type: unknown }>(
    database,
    `SELECT metadata->'agreementType' AS type FROM audit_events
     WHERE envelope_id = $1 AND event = 'created' AND actor_type = 'sender' AND metadata ? 'agreementType'`,
    [envelopeId],
  );
  let type: AgreementType;
  if (row) {
    if (row.type !== "service_quote" && row.type !== "service_quote_amendment") mismatch();
    type = row.type;
  } else if (correction) {
    type = "corrected_agreement";
  } else if (predecessor) {
    type = predecessor.startsWith("renewal:") ? "renewal" : "amendment";
  } else {
    type = "agreement";
  }
  if (!agreementTypeMatchesLinks(type, predecessor, correction)) mismatch();
  return type;
}

/** Older manifests carry no agreement type. Preserve their exact snapshots and fingerprints. */
export function frozenAgreementType(manifest: Buffer): AgreementType | undefined {
  const { agreement_type: type } = JSON.parse(manifest.toString("utf8"));
  if (type === undefined) return undefined;
  if (!agreementTypeMatchesLinks(type, predecessorOf(manifest), frozenCorrectionOf(manifest))) mismatch();
  return type as AgreementType;
}
