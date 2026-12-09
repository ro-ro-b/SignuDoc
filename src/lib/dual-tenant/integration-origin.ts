import { queryOne, type DbExecutor } from "../db/connection.ts";
import type { AgreementFacts } from "../dual-human/agreement.ts";
import { intakeDraftDigest } from "./intake-origin.ts";
import { TenantError } from "./protocol.ts";
export type IntegrationOrigin = {
  policy_object: string;
  policy_action: string;
  template_sha256: string;
};
export function frozenIntegrationOrigin(
  bytes: Buffer,
): IntegrationOrigin | undefined {
  return JSON.parse(bytes.toString("utf8")).integration;
}
export async function readIntegrationOrigin(
  db: DbExecutor,
  facts: AgreementFacts,
) {
  const ready = await queryOne<{ ok: boolean }>(
    db,
    "select to_regclass('public.dual_integration_drafts') is not null as ok",
  );
  if (!ready?.ok) return undefined;
  const link = await queryOne<{
    draft_sha256: string;
    origin: IntegrationOrigin;
  }>(
    db,
    "select draft_sha256,origin from dual_integration_drafts where envelope_id=$1",
    [facts.envelope.id],
  );
  if (!link) return undefined;
  if (link.draft_sha256 !== (await intakeDraftDigest(db, facts)))
    throw new TenantError(
      "mismatch",
      "This draft differs from its integration request.",
      409,
    );
  return link.origin;
}
