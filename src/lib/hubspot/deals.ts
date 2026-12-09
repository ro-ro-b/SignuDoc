import { createHmac } from "node:crypto";
import { queryOne, queryMany, type DbExecutor } from "../db/connection.ts";
import { proveSignedAgreement } from "../dual-contracts/proof.ts";
import { readAgreementFacts } from "../dual-human/agreement.ts";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { readTenantEnvelope } from "../dual-tenant/draft.ts";
import { intakeDraftDigest } from "../dual-tenant/intake-origin.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { readOwnTenantAgreement } from "../dual-tenant/store.ts";
import {
  createTenantDraftFromTemplate,
  listTenantTemplates,
} from "../dual-tenant/templates.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  type Crm,
  type Customer,
  deployment,
  hubspot,
  recordId,
} from "./client.ts";

const conflict = (s: string) => new TenantError("conflict", s, 409);
const missing = () =>
  new TenantError(
    "not_found",
    "This HubSpot connection is unavailable in this workspace.",
    404,
  );
export function configured(workspace: string) {
  const target = deployment();
  return target && target.workspaceId === workspace ? hubspot(target) : null;
}
async function authorize(c: TenantContext, p: SenderPresence, crm: Crm) {
  if (crm.binding.workspaceId !== p.workspace.id) throw missing();
  const owner = await proveSender(c, p);
  if (
    owner.organizationId !== p.workspace.organizationId ||
    owner.address !== p.workspace.walletAddress?.toLowerCase()
  )
    throw missing();
}
const keyed = (c: TenantContext, parts: unknown) =>
  createHmac("sha256", c.key.key)
    .update("signudoc/hubspot/review/v1\n")
    .update(canonicalJson(parts))
    .digest("hex");
type Selection = { deal: string; contact: string; template: string };
export type Review = Selection & {
  dealName: string;
  customer: Customer;
  templateName: string;
  role: string;
  digest: string;
};
type Link = {
  workspace_id: string;
  portal_id: string;
  deal_id: string;
  contact_id: string;
  template_id: string;
  review_digest: string;
  contact_digest: string;
  draft_digest: string;
  envelope_id: string;
  public_reference: string | null;
  completion_receipt: string | null;
  attempted_at: number | null;
  verified_at: number | null;
};
const getLink = (db: DbExecutor, crm: Crm, deal: string) =>
  queryOne<Link>(
    db,
    "select * from dual_hubspot_deals where workspace_id=$1 and portal_id=$2 and deal_id=$3",
    [crm.binding.workspaceId, crm.binding.portalId, deal],
  );
async function templateDefinition(
  db: DbExecutor,
  workspace: string,
  id: string,
  locked = false,
) {
  const item = await queryOne<{ definition: Record<string, unknown> }>(
    db,
    `select to_jsonb(t) as definition from dual_tenant_agreement_templates t
 where id=$1 and workspace_id=$2 and tenant_record_version=2 and jsonb_array_length(roles)=1 and routing in ('ordered','parallel') and not approval_required and not named_approval_required ${locked ? "for share" : ""}`,
    [id, workspace],
  );
  if (!item)
    throw conflict(
      "Select an ordinary one-signer template from this workspace.",
    );
  return item.definition;
}
const contactDigest = (c: TenantContext, crm: Crm, s: Selection, u: Customer) =>
  keyed(c, [crm.binding, s.deal, s.contact, u]);
async function selection(
  c: TenantContext,
  p: SenderPresence,
  s: Selection,
  crm: Crm,
) {
  if (
    !recordId.safeParse(s.deal).success ||
    !recordId.safeParse(s.contact).success
  )
    throw conflict("Select a numeric deal ID and contact ID.");
  await crm.account();
  const deal = await crm.deal(s.deal, s.contact);
  if (deal.reference || deal.receipt)
    throw conflict(
      "This deal already has a SignuDoc reference or completion receipt.",
    );
  const customer = await crm.contact(s.contact);
  const def = await templateDefinition(c.database, p.workspace.id, s.template),
    digest = keyed(c, [crm.binding, s, deal.name, customer, def]);
  const role = (def.roles as { name: string }[])[0]!.name;
  return {
    review: {
      ...s,
      dealName: deal.name,
      customer,
      templateName: String(def.name),
      role,
      digest,
    } satisfies Review,
    definition: canonicalJson(def),
  };
}
export async function review(
  c: TenantContext,
  p: SenderPresence,
  s: Selection,
  crm: Crm,
) {
  await authorize(c, p, crm);
  return (await selection(c, p, s, crm)).review;
}
export async function createLinkedDraft(
  c: TenantContext,
  p: SenderPresence,
  s: Selection,
  digest: string,
  crm: Crm,
) {
  await authorize(c, p, crm);
  const existing = async () => {
    const l = await getLink(c.database, crm, s.deal);
    if (!l) return null;
    if (
      l.review_digest !== digest ||
      l.contact_id !== s.contact ||
      l.template_id !== s.template
    )
      throw conflict("This deal already has a different reviewed agreement.");
    if (!(await readTenantEnvelope(c.database, p.workspace.id, l.envelope_id)))
      throw conflict(
        "The linked draft was deleted. This deal remains reserved.",
      );
    return l.envelope_id;
  };
  const old = await existing();
  if (old) return old;
  const { review: r, definition } = await selection(c, p, s, crm);
  if (r.digest !== digest)
    throw conflict(
      "The deal, contact or template changed. Review the current details.",
    );
  try {
    return (
      await createTenantDraftFromTemplate(
        c,
        p,
        s.template,
        { title: r.dealName, guests: [r.customer] },
        {
          beforeCreate: async () => {
            await authorize(c, p, crm);
            const fresh = await selection(c, p, s, crm);
            if (fresh.review.digest !== digest)
              throw conflict(
                "The deal, contact or template changed before the draft was created.",
              );
          },
          linkSource: async (tx, id) => {
            if (
              canonicalJson(
                await templateDefinition(tx, p.workspace.id, s.template, true),
              ) !== definition
            )
              throw conflict("The reviewed template changed.");
            const facts = await readAgreementFacts(id, tx);
            if (!facts) throw conflict("The draft could not be read.");
            if (
              facts.envelope.title !== r.dealName ||
              facts.signers.length !== 1 ||
              facts.signers[0]?.email !== r.customer.email ||
              facts.signers[0]?.name !== r.customer.name
            )
              throw conflict(
                "The draft differs from the reviewed CRM contact.",
              );
            const linked = await tx.query(
              `insert into dual_hubspot_deals(workspace_id,portal_id,deal_id,contact_id,template_id,review_digest,contact_digest,draft_digest,envelope_id,created_at)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing`,
              [
                p.workspace.id,
                crm.binding.portalId,
                s.deal,
                s.contact,
                s.template,
                digest,
                contactDigest(c, crm, s, r.customer),
                await intakeDraftDigest(tx, facts),
                id,
                c.now(),
              ],
            );
            if (linked.rowCount !== 1)
              throw conflict("This deal has already been claimed.");
          },
        },
      )
    ).envelopeId;
  } catch (error) {
    const saved = await existing();
    if (saved) return saved;
    throw error;
  }
}
export async function overview(
  c: TenantContext,
  p: SenderPresence,
  crm: Crm | null,
) {
  if (!crm)
    return { configured: false, portal: null, templates: [], deals: [] };
  await authorize(c, p, crm);
  const templates = (await listTenantTemplates(c.database, p.workspace.id))
    .filter(
      (t) =>
        t.roleNames.length === 1 &&
        !t.approvalRequired &&
        (t.routing === "ordered" || t.routing === "parallel"),
    )
    .map((t) => ({ id: t.id, name: t.name, role: t.roleNames[0]! }));
  const deals = await queryMany<{
    deal: string;
    contact: string;
    envelope: string;
    state: string;
    reference: string | null;
    receipt: string | null;
  }>(
    c.database,
    `select l.deal_id as deal,l.contact_id as contact,l.envelope_id as envelope,l.public_reference as reference,l.completion_receipt as receipt,
 case when l.verified_at is not null then 'verified' when l.attempted_at is not null then 'confirming' else coalesce(e.status,'deleted') end as state
 from dual_hubspot_deals l left join envelopes e on e.id=l.envelope_id and e.workspace_id=l.workspace_id where l.workspace_id=$1 and l.portal_id=$2 order by l.created_at desc limit 50`,
    [p.workspace.id, crm.binding.portalId],
  );
  return { configured: true, portal: crm.binding.portalId, templates, deals };
}
export async function writeback(
  c: TenantContext,
  p: SenderPresence,
  dealId: string,
  crm: Crm,
) {
  await authorize(c, p, crm);
  const l = await getLink(c.database, crm, dealId);
  if (!l) throw missing();
  const [a, e, facts] = await Promise.all([
    readOwnTenantAgreement(c.database, p.workspace.id, l.envelope_id),
    readTenantEnvelope(c.database, p.workspace.id, l.envelope_id),
    readAgreementFacts(l.envelope_id, c.database),
  ]);
  if (
    !a?.completionReleasedAt ||
    !a.objectId ||
    !a.registration ||
    !e ||
    e.status !== "completed" ||
    !facts ||
    a.ownerAddress !== p.workspace.walletAddress?.toLowerCase() ||
    a.organizationId !== p.workspace.organizationId ||
    l.draft_digest !== (await intakeDraftDigest(c.database, facts))
  )
    throw conflict(
      "The reviewed agreement has not reached a verified completion.",
    );
  const proof = await proveSignedAgreement(c, c.storage(), {
    agreement: a,
    envelopeId: e.id,
    signedPdfKey: e.signedPdfKey,
    workspaceId: p.workspace.id,
  });
  if (proof.outcome !== "pass" || !proof.completion)
    throw conflict(
      "The sealed PDF and Dual completion could not both be verified.",
    );
  const last = JSON.parse(a.registration).record.stages.at(-1);
  if (
    last?.action_id !== proof.completion.actionId ||
    !last.state_change_id ||
    !last.next_state_hash ||
    last.snapshot?.manifest_sha256 !== a.manifestSha256
  )
    throw conflict("The completion receipt does not verify.");
  const reference = a.businessRef,
    receipt = canonicalJson({
      schema: "signudoc.deal-completed.v1",
      organization_id: a.organizationId,
      object_id: a.objectId,
      completion_action_id: proof.completion.actionId,
      state_change_id: last.state_change_id,
      state_hash: last.next_state_hash,
      manifest_sha256: a.manifestSha256,
      sealed_pdf_sha256: proof.completion.finalSha256,
    });
  if (
    l.attempted_at !== null &&
    (l.public_reference !== reference || l.completion_receipt !== receipt)
  )
    throw conflict("The completion differs from the saved writeback.");
  await crm.account();
  const read = () => crm.deal(l.deal_id, l.contact_id);
  const current = await read(),
    customer = await crm.contact(l.contact_id);
  if (
    l.contact_digest !==
    contactDigest(
      c,
      crm,
      { deal: l.deal_id, contact: l.contact_id, template: l.template_id },
      customer,
    )
  )
    throw conflict("The selected HubSpot contact has changed.");
  const matches = (d: typeof current) =>
    d.reference === reference && d.receipt === receipt;
  const verified = async () => {
    await c.database.query(
      "update dual_hubspot_deals set verified_at=$4 where portal_id=$1 and deal_id=$2 and workspace_id=$3 and public_reference=$5 and completion_receipt=$6",
      [l.portal_id, l.deal_id, l.workspace_id, c.now(), reference, receipt],
    );
    return { state: "verified" as const, reference, receipt };
  };
  if (l.attempted_at !== null) {
    if (matches(current)) return verified();
    if (l.verified_at !== null)
      await c.database.query(
        "update dual_hubspot_deals set verified_at=null where portal_id=$1 and deal_id=$2 and workspace_id=$3 and verified_at=$4",
        [l.portal_id, l.deal_id, l.workspace_id, l.verified_at],
      );
    throw conflict(
      "The previous write has not been confirmed on this deal. Check again to read its current properties.",
    );
  }
  if (current.reference || current.receipt)
    throw conflict(
      "The deal already has a reference or receipt. Its properties were preserved.",
    );
  await authorize(c, p, crm);
  const claimed = await c.database.query(
    "update dual_hubspot_deals set public_reference=$4,completion_receipt=$5,attempted_at=$6 where workspace_id=$1 and portal_id=$2 and deal_id=$3 and attempted_at is null",
    [l.workspace_id, l.portal_id, l.deal_id, reference, receipt, c.now()],
  );
  if (claimed.rowCount !== 1)
    throw conflict("Another request is confirming this deal. Check it again.");
  try {
    await crm.write(l.deal_id, reference, receipt);
  } catch {
    /* A response can be lost after acceptance. Read back the exact properties. */
  }
  await crm.account();
  if (!matches(await read()))
    throw conflict(
      "The write has not been confirmed on this deal. Check again to read its current properties.",
    );
  return verified();
}
