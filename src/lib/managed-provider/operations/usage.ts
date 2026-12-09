import { queryMany, type DbExecutor } from "../../db/connection.ts";
import { ACTION_ID_PATTERN } from "../../dual-tenant/protocol.ts";
import {
  readWorkspaceTenantWrites,
  type TenantWrite,
} from "../../dual-tenant/store.ts";
import {
  confirmedAgreementStages,
  type AgreementJournal,
} from "../../workspace-progress/agreements.ts";
import type { ProviderNetwork } from "./access.ts";
import { documentLabel } from "./documents.ts";
import { maskedReference, shortHandle } from "./queue.ts";
import type { UsageKind } from "./rates.ts";
import { PROVIDER_SCOPE_CTE, scopeParams, type ScopedClient } from "./scope.ts";

/** One Dual action that belongs to a usage item, and whose fee it costs. */
export type UsageAction = {
  actionId: string;
  /** The issuance step it confirmed, such as "issued" or "completed". */
  step: string;
  /** The account the client's own journal says took the action. */
  expectedAccount: string | null;
};

export type UsageItem = {
  key: string;
  /** The envelope id of an agreement, or the request id of a document. */
  itemId: string;
  usageKind: UsageKind;
  clientWorkspaceId: string;
  label: string;
  handle: string;
  /** When Dual confirmed the usage, in milliseconds since the epoch. */
  usedAt: number;
  actions: UsageAction[];
};

export type PendingUsage = {
  key: string;
  itemId: string;
  usageKind: UsageKind;
  clientWorkspaceId: string;
  label: string;
  handle: string;
  reason: string;
};

export type ClientUsage = { items: UsageItem[]; pending: PendingUsage[] };

export type StatementPeriod = { start: number; end: number; label: string };

type AgreementUsageRow = AgreementJournal & {
  envelopeId: string;
  ownerAddress: string | null;
  releasedAt: number | null;
};

const ACCOUNT = /^0x[0-9a-f]{40}$/;

function account(value: unknown): string | null {
  return typeof value === "string" && ACCOUNT.test(value.toLowerCase())
    ? value.toLowerCase()
    : null;
}

/**
 * A completed agreement counts once, at the later of Dual confirming its
 * completion and its release, and only if every stage before it is confirmed
 * by exact readback. Counting at that moment keeps an earlier period's
 * statement from changing when a held completion is released later. Each
 * stage contributes the one action its confirmed attempt names; retried and
 * unapplied attempts contribute nothing.
 */
export function agreementUsage(
  client: Pick<ScopedClient, "workspaceId">,
  row: AgreementUsageRow,
  writes: readonly TenantWrite[],
): { item: UsageItem } | { pending: PendingUsage } {
  const base = {
    key: `agreement:${client.workspaceId}:${row.envelopeId}`,
    itemId: row.envelopeId,
    usageKind: "agreement_completed" as const,
    clientWorkspaceId: client.workspaceId,
    label: "Completed agreement",
    handle: shortHandle(row.envelopeId),
  };
  const confirmed = confirmedAgreementStages(row, writes);
  const completion = confirmed.get("completed");
  if (
    !completion ||
    !row.released ||
    completion.confirmedAt === null ||
    row.releasedAt === null
  )
    return {
      pending: {
        ...base,
        reason: !completion
          ? "Signed; Dual has not confirmed the completion yet."
          : "Dual confirmed the completion; release of the finished agreement is pending.",
      },
    };
  const actions: UsageAction[] = [];
  const seen = new Set<string>();
  for (const [step, write] of confirmed) {
    if (!write.resultId || !ACTION_ID_PATTERN.test(write.resultId)) continue;
    if (seen.has(write.resultId)) continue;
    seen.add(write.resultId);
    actions.push({
      actionId: write.resultId,
      step,
      expectedAccount: account(write.facts?.account) ?? row.ownerAddress,
    });
  }
  return {
    item: {
      ...base,
      usedAt: Math.max(completion.confirmedAt, row.releasedAt),
      actions,
    },
  };
}

async function readAgreementUsage(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
  period: StatementPeriod,
  includePending: boolean,
): Promise<ClientUsage> {
  const rows = await queryMany<AgreementUsageRow>(
    db,
    `WITH ${PROVIDER_SCOPE_CTE},
     completed AS (
       SELECT a.*, e.tenant_record_version, to_jsonb(e)->>'tenant_routing' AS tenant_routing,
              (SELECT max(w.confirmed_at) FROM public.dual_tenant_writes w
                WHERE w.envelope_id = a.envelope_id AND w.step = 'completed'
                  AND w.settled = 'confirmed') AS completion_confirmed_at
       FROM provider_scope s
       JOIN public.dual_tenant_agreements a ON a.workspace_id = s.workspace_id
       JOIN public.envelopes e ON e.id = a.envelope_id AND e.workspace_id = s.workspace_id
       WHERE e.status = 'completed' AND a.created_at >= $7::bigint
     )
     SELECT envelope_id AS "envelopeId", business_ref AS "businessRef",
            organization_id AS "organizationId", object_id AS "objectId", manifest,
            manifest_sha256 AS "manifestSha256", source_sha256 AS "sourceSha256", policy,
            signer_count::int AS "signerCount", tenant_record_version::int AS "recordVersion",
            COALESCE(tenant_routing, 'ordered') AS "draftRouting",
            completion_released_at IS NOT NULL AND registration IS NOT NULL AS released,
            release_problem AS "releaseProblem", lower(owner_address) AS "ownerAddress",
            completion_released_at::float8 AS "releasedAt"
     FROM completed
     WHERE (GREATEST(completion_confirmed_at, completion_released_at) >= $4
            AND GREATEST(completion_confirmed_at, completion_released_at) < $5)
        OR ($6::boolean AND (completion_confirmed_at IS NULL
             OR completion_released_at IS NULL OR registration IS NULL))
     ORDER BY GREATEST(completion_confirmed_at, completion_released_at) NULLS LAST, envelope_id`,
    [
      ...scopeParams({ network, clients: [client] }),
      period.start,
      period.end,
      includePending,
      client.acceptedAt,
    ],
  );
  if (!rows.length) return { items: [], pending: [] };
  const writes = await readWorkspaceTenantWrites(
    db,
    client.workspaceId,
    rows.map(({ envelopeId }) => envelopeId),
  );
  const usage: ClientUsage = { items: [], pending: [] };
  for (const row of rows) {
    const result = agreementUsage(
      client,
      row,
      writes.filter(({ envelopeId }) => envelopeId === row.envelopeId),
    );
    if ("item" in result) {
      if (result.item.usedAt >= period.start && result.item.usedAt < period.end)
        usage.items.push(result.item);
    } else if (includePending) usage.pending.push(result.pending);
  }
  return usage;
}

type DocumentUsageRow = {
  requestId: string;
  reference: string;
  documentType: string | null;
  actionId: string | null;
  anchorActionId: string | null;
  publishingWallet: string;
  issuedAt: number | null;
  issued: boolean;
  templateDispatched: boolean;
  templateId: string | null;
  mintNonce: number | null;
};

/** An issued document counts once, by its confirmed mint; others are pending. */
export function documentUsage(
  client: Pick<ScopedClient, "workspaceId">,
  row: DocumentUsageRow,
): { item: UsageItem } | { pending: PendingUsage } | null {
  const base = {
    key: `document:${client.workspaceId}:${row.requestId}`,
    itemId: row.requestId,
    usageKind: "document_issued" as const,
    clientWorkspaceId: client.workspaceId,
    label: documentLabel(row.documentType),
    handle: maskedReference(row.reference),
  };
  if (!row.issued) {
    // A reservation Dual never received is not usage, not even pending usage.
    if (!row.templateDispatched && row.templateId === null) return null;
    return {
      pending: {
        ...base,
        reason:
          row.mintNonce === null
            ? "Reserved on Dual; the receipt has not been minted."
            : "The receipt mint is not confirmed by readback yet.",
      },
    };
  }
  if (
    row.issuedAt === null ||
    !row.actionId ||
    row.anchorActionId !== row.actionId ||
    !ACTION_ID_PATTERN.test(row.actionId)
  )
    return {
      pending: {
        ...base,
        reason: "The issued record does not name one exact mint action.",
      },
    };
  return {
    item: {
      ...base,
      usedAt: row.issuedAt,
      actions: [
        {
          actionId: row.actionId,
          step: "mint",
          expectedAccount: account(row.publishingWallet),
        },
      ],
    },
  };
}

async function readDocumentUsage(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
  period: StatementPeriod,
  includePending: boolean,
): Promise<ClientUsage> {
  const rows = await queryMany<DocumentUsageRow>(
    db,
    `WITH ${PROVIDER_SCOPE_CTE},
     journal AS (
       SELECT d.*, CASE WHEN d.anchor IS NOT NULL THEN
                (extract(epoch FROM (d.anchor->>'issuedAt')::timestamptz) * 1000)::float8
              END AS issued_ms
       FROM provider_scope s
       JOIN public.signudoc_demo_statements d ON d.workspace_id = s.workspace_id
       WHERE d.created_at >= $7::bigint
     )
     SELECT request_id::text AS "requestId", reference, document_type AS "documentType",
            action_id AS "actionId", anchor->>'actionId' AS "anchorActionId",
            publishing_wallet AS "publishingWallet", issued_ms AS "issuedAt",
            anchor IS NOT NULL AS issued, template_dispatched AS "templateDispatched",
            template_id AS "templateId", mint_nonce::float8 AS "mintNonce"
     FROM journal
     WHERE (anchor IS NOT NULL AND issued_ms >= $4 AND issued_ms < $5)
        OR ($6::boolean AND anchor IS NULL)
     ORDER BY issued_ms NULLS LAST, request_id`,
    [
      ...scopeParams({ network, clients: [client] }),
      period.start,
      period.end,
      includePending,
      client.acceptedAt,
    ],
  );
  const usage: ClientUsage = { items: [], pending: [] };
  for (const row of rows) {
    const result = documentUsage(client, row);
    if (!result) continue;
    if ("item" in result) usage.items.push(result.item);
    else if (includePending) usage.pending.push(result.pending);
  }
  return usage;
}

/** Usage for one scoped client and period, in the caller's read snapshot. */
export async function readClientUsage(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
  period: StatementPeriod,
  includePending: boolean,
): Promise<ClientUsage> {
  if (!client.billingGranted || client.acceptedAt >= period.end)
    return { items: [], pending: [] };
  // A journal that started before consent stays out even if a retry or
  // delayed release confirms it after consent. Earlier post-consent pending
  // work can still appear as pending in the current period.
  const eligiblePeriod = {
    ...period,
    start: Math.max(period.start, client.acceptedAt),
  };
  const agreements = await readAgreementUsage(
    db,
    network,
    client,
    eligiblePeriod,
    includePending,
  );
  const documents = await readDocumentUsage(
    db,
    network,
    client,
    eligiblePeriod,
    includePending,
  );
  return {
    items: [...agreements.items, ...documents.items],
    pending: [...agreements.pending, ...documents.pending],
  };
}
