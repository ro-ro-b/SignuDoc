import { createHash } from "node:crypto";

import { queryOne, type DbExecutor } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  createTenantDraft,
  guestsFromForm,
  validateV2Guests,
} from "../dual-tenant/draft.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { normalizeAgreementInput } from "./input.ts";
import { buildAgreementPdf } from "./pdf.ts";

export async function saveAgreementLibraryDraft(
  context: TenantContext,
  presence: { workspace: { id: string } },
  request: { requestId: string; document: unknown },
  form: FormData,
): Promise<{ envelopeId: string }> {
  const { guests: rawGuests, recordVersion } = guestsFromForm(form);
  if (rawGuests.length !== 1) {
    throw new TenantError(
      "invalid_request",
      "Name one guest who will sign this agreement.",
      400,
    );
  }
  const guests = validateV2Guests(rawGuests);
  const document = normalizeAgreementInput(request.document);
  const digest = createHash("sha256")
    .update(canonicalJson({ version: 1, document, guests, recordVersion }))
    .digest("hex");
  const key = [presence.workspace.id, request.requestId];

  async function existingDraft(db: DbExecutor) {
    const existing = await queryOne<{
      intent_sha256: string;
      envelope_id: string | null;
    }>(
      db,
      `SELECT intent_sha256, envelope_id FROM agreement_library_saves
       WHERE workspace_id = $1 AND request_id = $2`,
      key,
    );
    if (!existing) return null;
    if (existing.intent_sha256 !== digest) {
      throw new TenantError(
        "mismatch",
        "This save request was already used for different agreement details.",
        409,
      );
    }
    if (!existing.envelope_id) {
      throw new TenantError(
        "not_found",
        "The draft from this save request was deleted.",
        410,
      );
    }
    return { envelopeId: existing.envelope_id };
  }

  // The first read avoids re-rendering completed saves. The locked read is
  // authoritative for simultaneous requests that both missed the first read.
  const existing = await existingDraft(context.database);
  if (existing) return existing;
  const { title, filename, pdf } = await buildAgreementPdf(document);
  return createTenantDraft(
    context,
    presence,
    { title, filename, pdf, guests, recordVersion },
    {
      lookupExisting: async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 31))",
          [JSON.stringify(key)],
        );
        return existingDraft(tx);
      },
      linkSource: async (tx, envelopeId) => {
        await tx.query(
          `INSERT INTO agreement_library_saves (workspace_id, request_id, intent_sha256, envelope_id)
         VALUES ($1, $2, $3, $4)`,
          [...key, digest, envelopeId],
        );
      },
    },
  );
}
