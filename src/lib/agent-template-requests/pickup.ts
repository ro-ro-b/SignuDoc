import { createHmac } from "node:crypto";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { readTenantTemplateDraftIntent } from "../dual-tenant/templates.ts";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

export type WorkspaceBinding = readonly [
  workspaceId: string,
  origin: string,
  network: WorkspaceNetwork,
];
type Guest = { name: string; email: string };
type Choice = {
  templateId: string;
  templateSha256: string;
  grantId: string;
  sourceEnvelopeId?: string;
  title: string;
  guests: Guest[];
  routingValue?: number;
};
type ChoiceSource = Choice & {
  requestId: string;
  intentHash: string;
  note: string | null;
};
type Pickup = { grantId: string; templateId: string; pickupReadyUntil: number };

export function draftIntentHash(
  context: TenantContext,
  key: WorkspaceBinding,
  input: unknown,
) {
  return createHmac("sha256", context.key.key)
    .update(canonicalJson(["signudoc-agent-draft-request-v1", key, input]))
    .digest("hex");
}

export function activePickups(
  database: DbExecutor,
  grantIds: string[],
  now: number,
  templateId?: string,
) {
  return queryMany<Pickup>(
    database,
    `select grant_id as "grantId", template_id as "templateId", ready_until as "pickupReadyUntil"
       from public.signudoc_agent_draft_pickups
       where grant_id = any($1::uuid[]) and ready_until > $2
         and ($3::text is null or template_id=$3)`,
    [grantIds, now, templateId ?? null],
  );
}

export async function advertisePickup(
  database: DbExecutor,
  key: WorkspaceBinding,
  grantId: string,
  templateId: string,
  readyUntil: number,
) {
  // The caller has proved this installation's origin, network, workspace and
  // grant. The watched template must also belong to that workspace.
  const [workspaceId] = key;
  const result = await queryOne<{ pickupReadyUntil: number }>(
    database,
    `insert into public.signudoc_agent_draft_pickups (grant_id, template_id, ready_until)
       select $1,t.id,$4 from public.dual_tenant_agreement_templates t where t.id=$2 and t.workspace_id=$3
       on conflict (grant_id, template_id) do update set ready_until=greatest(signudoc_agent_draft_pickups.ready_until, excluded.ready_until)
       returning ready_until as "pickupReadyUntil"`,
    [grantId, templateId, workspaceId, readyUntil],
  );
  if (!result)
    throw new TenantError(
      "not_found",
      "This template is unavailable in the connected workspace.",
      404,
    );
  return result.pickupReadyUntil;
}

type ImportedSource = {
  templateId: string;
  sourceEnvelopeId: string;
  title: string;
  guests: Guest[];
};

async function importedSources(
  database: DbExecutor,
  workspaceId: string,
  templateIds: string[],
  lock: boolean,
) {
  if (!templateIds.length) return [];
  return queryMany<ImportedSource>(
    database,
    `select t.id as "templateId", e.id as "sourceEnvelopeId", e.title,
       (select jsonb_agg(jsonb_build_object('name',s.name,'email',s.email) order by s.sign_order)
          from public.signers s where s.envelope_id=e.id) as guests
       from public.docusign_draft_imports i
       join public.envelopes e on e.workspace_id=i.workspace_id and e.id=i.envelope_id
       join public.dual_tenant_agreement_templates t on t.workspace_id=i.workspace_id and t.id=i.template_id
       where i.workspace_id=$1 and t.id=any($2::text[])
         and e.status='draft' and e.source_pdf_hash=t.source_sha256
         and not exists (select 1 from public.signers s where s.envelope_id=e.id
           and to_jsonb(s)->>'signing_wallet_address' is not null)
       ${lock ? "for share of i,e,t" : ""}`,
    [workspaceId, templateIds],
  );
}

export async function importedDraftChoices(
  context: TenantContext,
  key: WorkspaceBinding,
  pickups: Pickup[],
): Promise<Choice[]> {
  const grantsByTemplate = new Map<string, string[]>();
  for (const pickup of pickups) {
    grantsByTemplate.set(pickup.templateId, [
      ...(grantsByTemplate.get(pickup.templateId) ?? []),
      pickup.grantId,
    ]);
  }
  const unambiguousTemplates = [...grantsByTemplate]
    .filter(([, grants]) => grants.length === 1)
    .map(([templateId]) => templateId);
  const sources = await importedSources(
    context.database,
    key[0],
    unambiguousTemplates,
    false,
  );
  const counts = new Map<string, number>();
  for (const { templateId } of sources)
    counts.set(templateId, (counts.get(templateId) ?? 0) + 1);

  const choices: Choice[] = [];
  for (const source of sources) {
    if (counts.get(source.templateId) !== 1 || !source.guests?.length) continue;
    const template = await currentTemplateForChoice(context, key, source);
    if (template) {
      choices.push({
        ...source,
        grantId: grantsByTemplate.get(source.templateId)![0]!,
        templateSha256: template.sha256,
      });
    }
  }
  return choices;
}

export async function assertImportedDraftChoice(
  database: DbExecutor,
  key: WorkspaceBinding,
  input: ImportedSource,
) {
  // Draft mutations lock the envelope before changing its recipients, so this
  // read and the request insert commit against the same owner-reviewed details.
  await database.query(
    "select id from public.envelopes where workspace_id=$1 and id=$2 for share",
    [key[0], input.sourceEnvelopeId],
  );
  const [source, other] = await importedSources(
    database,
    key[0],
    [input.templateId],
    true,
  );
  if (
    other ||
    source?.sourceEnvelopeId !== input.sourceEnvelopeId ||
    source.title !== input.title ||
    canonicalJson(source.guests) !== canonicalJson(input.guests)
  )
    throw new TenantError(
      "conflict",
      "The imported draft or its recipients changed. Review the current details before requesting a draft.",
      409,
    );
}

async function currentTemplateForChoice(
  context: TenantContext,
  key: WorkspaceBinding,
  input: {
    templateId: string;
    title: string;
    guests: Guest[];
    routingValue?: number;
  },
) {
  try {
    return await readTenantTemplateDraftIntent(
      context.database,
      key[0],
      input.templateId,
      input,
      false,
    );
  } catch (err) {
    if (
      !(err instanceof TenantError) ||
      !["invalid_request", "not_found", "conflict"].includes(err.code)
    )
      throw err;
    return null;
  }
}

// Recipients are removed from fulfilled request rows. Only offer a repeat if
// the recipients still in the draft reproduce the owner's original intent
// and the saved template still has its original fields, roles and routing.
export async function repeatChoices(
  context: TenantContext,
  key: WorkspaceBinding,
  grantIds: string[],
  templateId?: string,
): Promise<Choice[]> {
  if (!grantIds.length) return [];
  const candidates = await queryMany<ChoiceSource>(
    context.database,
    `with latest as (
       select distinct on (r.template_id) r.* from public.signudoc_agent_draft_requests r
        where r.workspace_id=$1 and r.origin=$2 and r.network=$3 and r.source_envelope_id is null
          and ($4::text is null or r.template_id=$4)
        order by r.template_id, r.created_at desc, r.request_id desc
     )
     select r.template_id as "templateId", r.template_sha256 as "templateSha256", r.grant_id as "grantId",
       r.request_id as "requestId", r.intent_hash as "intentHash", r.title, r.note, r.routing_value as "routingValue",
       (select jsonb_agg(jsonb_build_object('name',s.name,'email',s.email) order by s.sign_order)
          from public.signers s where s.envelope_id=e.id) as guests
       from latest r join public.envelopes e on e.workspace_id=r.workspace_id and e.id=r.envelope_id
       where e.title=r.title and r.grant_id=any($5::uuid[])
       order by r.created_at desc limit 100`,
    [...key, templateId ?? null, grantIds],
  );
  const choices: Choice[] = [];
  for (const row of candidates) {
    if (!row.guests?.length) continue;
    const choice: Choice = {
      templateId: row.templateId,
      templateSha256: row.templateSha256,
      grantId: row.grantId,
      title: row.title,
      guests: row.guests,
      routingValue: row.routingValue ?? undefined,
    };
    const input = {
      expectedWorkspace: key[0],
      requestId: row.requestId,
      grantId: row.grantId,
      templateId: row.templateId,
      title: row.title,
      guests: row.guests,
      routingValue: choice.routingValue,
      note: row.note ?? undefined,
    };
    if (draftIntentHash(context, key, input) !== row.intentHash) continue;
    const template = await currentTemplateForChoice(context, key, input);
    if (template?.sha256 === row.templateSha256) choices.push(choice);
  }
  return choices;
}
