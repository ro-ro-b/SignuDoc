import { buildManifest, type AgreementFacts } from "../dual-human/agreement.ts";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { sha256Hex } from "./snapshot.ts";
import { TenantError } from "./protocol.ts";

export type IntakeOrigin = {
  policy_object: string;
  policy_action: string;
  acceptance_object: string;
  acceptance_action: string;
  application_sha256: string;
  template_sha256: string;
};

// Other lifecycle stages can rebuild an already-issued manifest directly from
// its immutable bytes and current envelope facts, including inside the Send lock.
export function frozenIntakeOrigin(
  bytes: Uint8Array,
): IntakeOrigin | undefined {
  const manifest = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
    intake?: IntakeOrigin;
  };
  return manifest.intake;
}

export async function intakeDraftDigest(db: DbExecutor, facts: AgreementFacts) {
  const setting = await queryOne(
    db,
    `select e.tenant_record_version,e.tenant_routing,
       a.policy,a.template_id,a.template_sha256,a.approver_wallet_id,a.approver_member_id,a.approval_route
     from envelopes e left join dual_tenant_approvals a on a.envelope_id=e.id
     where e.id=$1`,
    [facts.envelope.id],
  );
  const manifest = buildManifest(facts, { businessRef: "", salt: "" });
  return sha256Hex(canonicalJson({ manifest, setting }));
}

export async function readIntakeOrigin(db: DbExecutor, facts: AgreementFacts) {
  const ready = await queryOne<{ ready: boolean }>(
    db,
    "SELECT to_regclass('public.dual_intake_drafts') IS NOT NULL AS ready",
  );
  if (!ready?.ready) return undefined;
  const link = await queryOne<{ origin: IntakeOrigin; draft_sha256: string }>(
    db,
    "SELECT origin,draft_sha256 FROM dual_intake_drafts WHERE envelope_id=$1",
    [facts.envelope.id],
  );
  if (!link) return undefined;
  if (link.draft_sha256 !== (await intakeDraftDigest(db, facts)))
    throw new TenantError(
      "mismatch",
      "The agreement differs from the reviewed intake draft.",
      409,
    );
  return link.origin;
}
