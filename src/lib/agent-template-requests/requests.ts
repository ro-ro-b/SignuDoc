import { z } from "zod";
import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { tenantAgreementPath } from "../dual-tenant/fields.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  createTenantDraftFromTemplate,
  readTenantTemplateDraftIntent,
} from "../dual-tenant/templates.ts";
import {
  confirmWorkspaceMcpOwner,
  readWorkspaceDraftGrants,
  workspaceMcpOwnerInstallation,
  type WorkspaceMcpGrantAuthority,
  type WorkspaceMcpInstallation,
} from "../product-mcp/grants.ts";
import {
  emailSchema,
  envelopeTitleSchema,
  nameSchema,
  optionalTrimmedString,
} from "../schemas/common.ts";
import {
  activePickups,
  advertisePickup,
  assertImportedDraftChoice,
  draftIntentHash,
  importedDraftChoices,
  repeatChoices,
  type WorkspaceBinding,
} from "./pickup.ts";

export const agentDraftRequestsPath = "/api/workspace/agent-draft-requests";
const uuid = z.uuid().transform((value) => value.toLowerCase());
const guest = z.strictObject({ name: nameSchema, email: emailSchema });
const routingValue = z.union([
  z.number().int().min(0).max(999_999_999),
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,8})$/)
    .transform(Number),
]);
const requestInput = z.strictObject({
  expectedWorkspace: z.string().min(1).max(200),
  requestId: uuid,
  templateId: uuid,
  grantId: uuid,
  title: envelopeTitleSchema,
  guests: z.array(guest).min(1).max(10),
  routingValue: routingValue.optional(),
  note: optionalTrimmedString(500),
  requirePickup: z.literal(true).optional(),
  sourceEnvelopeId: uuid.optional(),
  expectedTemplateSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
const requestFilter = z.union([
  z.strictObject({ templateId: uuid }),
  z.strictObject({ envelopeId: uuid }),
  z.strictObject({ requestId: uuid }),
  z.strictObject({}),
]);
type RequestFilter = {
  templateId?: string;
  envelopeId?: string;
  requestId?: string;
};

type RequestRow = {
  request_id: string;
  template_id: string;
  template_name: string;
  template_sha256: string;
  source_envelope_id: string | null;
  grant_id: string;
  grant_name: string;
  intent_hash: string;
  title: string;
  note: string | null;
  created_at: number;
  fulfilled_at: number | null;
  envelope_id: string | null;
  envelope_available: boolean;
  failure_reason: string | null;
};
type RequestIntent = RequestRow & {
  guests: z.output<typeof guest>[] | null;
  routing_value: number | null;
};

const requestSource = `
  from public.signudoc_agent_draft_requests r
  left join public.envelopes e on e.workspace_id=r.workspace_id and e.id=r.envelope_id
  where r.workspace_id=$1 and r.origin=$2 and r.network=$3`;
const requestColumns = `r.request_id, r.template_id, r.template_name, r.template_sha256, r.source_envelope_id,
  r.grant_id, r.grant_name, r.intent_hash, r.title, r.note, r.created_at, r.fulfilled_at,
  r.envelope_id, r.failure_reason, e.id is not null as envelope_available`;

function view(row: RequestRow) {
  return {
    requestId: row.request_id,
    templateId: row.template_id,
    templateName: row.template_name,
    templateSha256: row.template_sha256,
    sourceEnvelopeId: row.source_envelope_id,
    grantId: row.grant_id,
    grantName: row.grant_name,
    title: row.title,
    note: row.note,
    status: row.envelope_id
      ? ("fulfilled" as const)
      : row.failure_reason
        ? ("failed" as const)
        : ("pending" as const),
    ...(row.failure_reason ? { failureReason: row.failure_reason } : {}),
    createdAt: row.created_at,
    fulfilledAt: row.fulfilled_at,
    envelopeId: row.envelope_id,
    redirectPath:
      row.envelope_id && row.envelope_available
        ? tenantAgreementPath(row.envelope_id)
        : null,
  };
}

function binding(
  presence: SenderPresence,
  installation: WorkspaceMcpInstallation,
): WorkspaceBinding {
  return [
    presence.workspace.id,
    installation.origin,
    installation.network,
  ] as const;
}

function ownedRequest(
  database: DbExecutor,
  key: readonly [string, string, string],
  requestId: string,
) {
  return queryOne<RequestRow>(
    database,
    `select ${requestColumns} ${requestSource} and r.request_id=$4`,
    [...key, requestId],
  );
}

export async function listOwnerAgentDraftRequests(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
) {
  const installation = workspaceMcpOwnerInstallation(
    request,
    context,
    presence,
    agentDraftRequestsPath,
    true,
  );
  const params = new URL(request.url).searchParams;
  const filters = requestFilter.safeParse(Object.fromEntries(params));
  if (!filters.success || params.size > 1) {
    throw new TenantError(
      "invalid_request",
      "Choose one template ID or one agreement ID to filter the requests.",
      400,
    );
  }
  const { templateId, envelopeId, requestId }: RequestFilter = filters.data;
  await confirmWorkspaceMcpOwner(context, presence);

  const grants = await readWorkspaceDraftGrants(
    context.database,
    context,
    presence,
    installation,
    {
      ownerSessionId: presence.session.row.id,
    },
  );
  const requests = await queryMany<RequestRow>(
    context.database,
    `select ${requestColumns} ${requestSource}
      and ($4::text is null or r.template_id=$4)
      and ($5::text is null or r.envelope_id=$5)
      and ($6::uuid is null or r.request_id=$6)
      order by r.created_at desc, r.request_id limit 100`,
    [
      ...binding(presence, installation),
      templateId ?? null,
      envelopeId ?? null,
      requestId ?? null,
    ],
  );
  const grantIds = grants.map((grant) => grant.id);
  const targetTemplate =
    templateId ?? (requestId ? requests[0]?.template_id : undefined);
  const pickups =
    envelopeId || (requestId && !targetTemplate)
      ? []
      : await activePickups(
          context.database,
          grantIds,
          context.now(),
          targetTemplate,
        );
  const key = binding(presence, installation);
  const [importChoices, repeats] =
    envelopeId || requestId
      ? [[], []]
      : await Promise.all([
          importedDraftChoices(context, key, pickups),
          repeatChoices(context, key, grantIds, templateId),
        ]);
  const importedTemplates = new Set(
    importChoices.map(({ templateId }) => templateId),
  );
  const savedChoices = [
    ...importChoices,
    ...repeats.filter(({ templateId }) => !importedTemplates.has(templateId)),
  ];
  return {
    workspaceId: presence.workspace.id,
    grants: grants.map((grant) => ({
      ...grant,
      pickupReadyUntil: targetTemplate
        ? (pickups.find((item) => item.grantId === grant.id)
            ?.pickupReadyUntil ?? null)
        : null,
    })),
    pickups,
    savedChoices,
    savedChoice: templateId ? (savedChoices[0] ?? null) : null,
    requests: requests.map(view),
  };
}

export async function requestAgentDraft(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
) {
  const installation = workspaceMcpOwnerInstallation(
    request,
    context,
    presence,
    agentDraftRequestsPath,
  );
  const parsed = requestInput.safeParse(body);
  if (!parsed.success || request.method !== "POST") {
    throw new TenantError(
      "invalid_request",
      "Choose a template, agent connection, agreement title and recipient for each role.",
      400,
    );
  }
  const { requirePickup, expectedTemplateSha256, ...input } = parsed.data;
  if (
    input.sourceEnvelopeId &&
    (!expectedTemplateSha256 ||
      !requirePickup ||
      input.routingValue !== undefined)
  ) {
    throw new TenantError(
      "invalid_request",
      "Review the imported draft details before sending this request.",
      400,
    );
  }
  if (input.expectedWorkspace !== presence.workspace.id) {
    throw new TenantError(
      "conflict",
      "Your workspace changed. Reload before requesting a draft.",
      409,
    );
  }
  await confirmWorkspaceMcpOwner(context, presence);

  const key = binding(presence, installation);
  const intent = draftIntentHash(context, key, input);
  const conflict = () =>
    new TenantError(
      "conflict",
      "This request ID already belongs to another draft request.",
      409,
    );
  const receipt = (row: RequestRow | null) => {
    if (
      row?.intent_hash !== intent ||
      (expectedTemplateSha256 && row.template_sha256 !== expectedTemplateSha256)
    )
      throw conflict();
    return { request: view(row) };
  };

  return withTransaction(async (tx) => {
    const existing = await ownedRequest(tx, key, input.requestId);
    if (existing) return receipt(existing);

    const grants = await readWorkspaceDraftGrants(
      tx,
      context,
      presence,
      installation,
      {
        grantId: input.sourceEnvelopeId ? undefined : input.grantId,
        ownerSessionId: presence.session.row.id,
        lock: true,
      },
    );
    const grant = grants.find(({ id }) => id === input.grantId);
    if (!grant) {
      throw new TenantError(
        "forbidden",
        "Choose an active connection in this workspace with permission to prepare agreements.",
        403,
      );
    }
    const ready = requirePickup
      ? await activePickups(
          tx,
          grants.map(({ id }) => id),
          context.now(),
          input.templateId,
        )
      : [];
    if (requirePickup && !ready.some(({ grantId }) => grantId === grant.id)) {
      throw new TenantError(
        "not_ready",
        "Your agent is offline. Wait for it to reconnect before requesting this draft.",
        409,
      );
    }
    if (input.sourceEnvelopeId) {
      if (ready.length !== 1) {
        throw new TenantError(
          "conflict",
          "More than one agent is listening. Choose the connection in draft details.",
          409,
        );
      }
      await assertImportedDraftChoice(tx, key, {
        ...input,
        sourceEnvelopeId: input.sourceEnvelopeId,
      });
    }
    const template = await readTenantTemplateDraftIntent(
      tx,
      presence.workspace.id,
      input.templateId,
      input,
    );
    if (expectedTemplateSha256 && template.sha256 !== expectedTemplateSha256) {
      throw new TenantError(
        "conflict",
        "The template has changed. Review its roles and recipients before requesting another draft.",
        409,
      );
    }
    await tx.query(
      `insert into public.signudoc_agent_draft_requests
        (workspace_id,origin,network,request_id,intent_hash,grant_id,grant_name,
         template_id,template_name,template_sha256,title,note,guests,routing_value,created_at,source_envelope_id)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        on conflict (workspace_id,request_id) do nothing`,
      [
        ...key,
        input.requestId,
        intent,
        grant.id,
        grant.name,
        input.templateId,
        template.name,
        template.sha256,
        input.title,
        input.note ?? null,
        JSON.stringify(input.guests),
        input.routingValue ?? null,
        context.now(),
        input.sourceEnvelopeId ?? null,
      ],
    );
    return receipt(await ownedRequest(tx, key, input.requestId));
  }, context.database);
}

async function assertDraftGrant(
  database: DbExecutor,
  { context, presence, grant }: WorkspaceMcpGrantAuthority,
  lock = false,
) {
  const [active] = await readWorkspaceDraftGrants(
    database,
    context,
    presence,
    grant,
    {
      grantId: grant.id,
      audiencePath: grant.audiencePath,
      lock,
    },
  );
  if (!active)
    throw new TenantError(
      "forbidden",
      "This connection can no longer prepare drafts.",
      403,
    );
  return active;
}

export async function listAssignedAgentDraftRequests(
  authority: WorkspaceMcpGrantAuthority,
  watchTemplateId?: string,
) {
  const { context, presence, grant } = authority;
  const active = await assertDraftGrant(context.database, authority);
  const templateId = watchTemplateId?.toLowerCase();
  const pickupReadyUntil = templateId
    ? await advertisePickup(
        context.database,
        binding(presence, grant),
        grant.id,
        templateId,
        Math.min(context.now() + 30_000, active.expiresAt),
      )
    : undefined;
  const requests = await queryMany<RequestRow>(
    context.database,
    `select ${requestColumns} ${requestSource}
      and r.grant_id=$4 and r.envelope_id is null and r.failure_reason is null
      and ($5::text is null or r.template_id=$5)
      order by r.created_at asc, r.request_id limit 100`,
    [...binding(presence, grant), grant.id, templateId ?? null],
  );
  return {
    requests: requests.map(view),
    ...(templateId
      ? {
          grantId: grant.id,
          workspaceId: presence.workspace.id,
          network: grant.network,
          templateId,
          pickupReadyUntil,
        }
      : {}),
  };
}

class DraftAlreadyFulfilled extends Error {}

export async function fulfilAssignedAgentDraftRequest(
  authority: WorkspaceMcpGrantAuthority,
  requestId: string,
) {
  const { context, presence, grant } = authority;
  await assertDraftGrant(context.database, authority);
  const keys = [...binding(presence, grant), requestId.toLowerCase(), grant.id];
  const read = () =>
    queryOne<RequestIntent>(
      context.database,
      `select ${requestColumns}, r.guests, r.routing_value ${requestSource}
      and r.request_id=$4 and r.grant_id=$5`,
      keys,
    );
  const row = await read();
  if (!row)
    throw new TenantError(
      "not_found",
      "No draft request with this ID is assigned to this connection.",
      404,
    );
  if (row.envelope_id) return { request: view(row) };
  if (row.failure_reason)
    throw new TenantError("conflict", row.failure_reason, 409);

  try {
    await createTenantDraftFromTemplate(
      context,
      presence,
      row.template_id,
      {
        title: row.title,
        guests: row.guests,
        routingValue: row.routing_value ?? undefined,
      },
      {
        expectedTemplateSha256: row.template_sha256,
        linkSource: async (tx, envelopeId) => {
          // Re-prove the persisted grant and session in the transaction that
          // makes the draft. A concurrent revocation either precedes this link or waits.
          await assertDraftGrant(tx, authority, true);
          const updated = await tx.query(
            `update public.signudoc_agent_draft_requests set envelope_id=$6, fulfilled_at=$7, guests=null
            where workspace_id=$1 and origin=$2 and network=$3 and request_id=$4 and grant_id=$5
              and envelope_id is null and failure_reason is null`,
            [...keys, envelopeId, context.now()],
          );
          if (updated.rowCount !== 1) throw new DraftAlreadyFulfilled();
        },
      },
    );
  } catch (error) {
    if (
      error instanceof TenantError &&
      ["not_found", "mismatch", "conflict", "invalid_request"].includes(
        error.code,
      )
    ) {
      const message =
        "The saved template or its signing details changed. Review the template and request a new draft.";
      const failed = await withTransaction(async (tx) => {
        await assertDraftGrant(tx, authority, true);
        return tx.query(
          `update public.signudoc_agent_draft_requests set failure_reason=$6, guests=null
           where workspace_id=$1 and origin=$2 and network=$3 and request_id=$4 and grant_id=$5
             and envelope_id is null and failure_reason is null`,
          [...keys, message],
        );
      }, context.database);
      if (failed.rowCount) throw error;
    } else if (!(error instanceof DraftAlreadyFulfilled)) throw error;
    await assertDraftGrant(context.database, authority);
  }

  const fulfilled = await read();
  if (!fulfilled?.envelope_id)
    throw new TenantError(
      "not_ready",
      "The draft request could not be confirmed. Retry with the same request ID.",
      503,
    );
  return { request: view(fulfilled) };
}
