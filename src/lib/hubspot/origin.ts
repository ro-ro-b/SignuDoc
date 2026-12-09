import { queryOne, type DbExecutor } from "../db/connection.ts";
import type { AgreementFacts } from "../dual-human/agreement.ts";
import { intakeDraftDigest } from "../dual-tenant/intake-origin.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
export async function verifyHubspotDraft(
  db: DbExecutor,
  facts: AgreementFacts,
) {
  const ready = await queryOne<{ ready: boolean }>(
    db,
    "select to_regclass('public.dual_hubspot_deals') is not null as ready",
  );
  if (!ready?.ready) return;
  const row = await queryOne<{ draft_digest: string }>(
    db,
    "select draft_digest from dual_hubspot_deals where envelope_id=$1",
    [facts.envelope.id],
  );
  if (row && row.draft_digest !== (await intakeDraftDigest(db, facts)))
    throw new TenantError(
      "mismatch",
      "The agreement differs from the draft approved for this HubSpot deal.",
      409,
    );
}
