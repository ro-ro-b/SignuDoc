import { issuerDocumentLabels } from "../../../../public/verify/statement/receipt.mjs";
import { queryMany, type DbExecutor } from "../../db/connection.ts";
import type { ProviderNetwork } from "./access.ts";
import {
  countItem,
  emptySection,
  maskedReference,
  PER_CLIENT_LIMIT,
  safeStepFor,
  summaryFor,
  type DualWriteState,
  type OperationsEvidence,
  type OperationsItem,
  type QueueSection,
} from "./queue.ts";
import { PROVIDER_SCOPE_CTE, scopeParams, type ScopedClient } from "./scope.ts";

/**
 * The issuance journal and status-change journal as operations metadata: the
 * journal state, the native identifiers and the reference. The PDF, private
 * title, upload digest, receipt fingerprint and proof stay out of this read.
 */
export type IssuanceJournalState = {
  requestId: string;
  reference: string;
  documentType: string | null;
  templateDispatched: boolean;
  templateId: string | null;
  mintNonce: number | null;
  actionId: string | null;
  issued: boolean;
  objectId: string | null;
  createdAt: number;
  /** The active status change, if any (not one Dual declined). */
  change: {
    action: "replace" | "withdraw";
    nonce: number | null;
    actionId: string | null;
  } | null;
  /** Dual declined the latest status change and none is active since. */
  changeDeclined: boolean;
  total: number;
};

const typeLabels = new Map(Object.entries({ ...issuerDocumentLabels, other: "Document" }));

export function documentLabel(documentType: string | null): string {
  return documentType === null
    ? "Issued statement (demo)"
    : `Issued document · ${typeLabels.get(documentType) ?? "Document"}`;
}

type Classified = {
  stage: string;
  urgency: OperationsItem["urgency"];
  dualWrite: { state: DualWriteState; detail: string };
  next: OperationsItem["next"];
};

/** The issuance and status-change journals mapped to an operations state. */
export function classifyIssuance(row: IssuanceJournalState): Classified | null {
  const owner = (label: string) => ({ party: "client_owner" as const, label });
  if (!row.issued) {
    if (row.templateId === null && !row.templateDispatched)
      return {
        stage: "Reserved, not recorded on Dual",
        urgency: "action",
        dualWrite: {
          state: "none",
          detail:
            "No Dual write is in flight. A request Dual declined returns to this state, so resuming with the same request is safe.",
        },
        next: owner("Resume the saved issuance request"),
      };
    if (row.templateId === null)
      return {
        stage: "Receipt template outcome uncertain",
        urgency: "attention",
        dualWrite: {
          state: "uncertain",
          detail:
            "The receipt template was requested once and its result is not yet known. Resuming reads it back by its exact name before anything is sent.",
        },
        next: owner("Resume to read the template back from Dual"),
      };
    if (row.mintNonce === null)
      return {
        stage: "Receipt template ready, not minted",
        urgency: "action",
        dualWrite: {
          state: "none",
          detail:
            "The template is confirmed and no mint is in flight. Resuming prepares the single mint for this request.",
        },
        next: owner("Resume the saved issuance request"),
      };
    if (row.actionId === null)
      return {
        stage: "Receipt mint outcome uncertain",
        urgency: "attention",
        dualWrite: {
          state: "uncertain",
          detail:
            "A mint was sent with a fixed action number and its result is not yet known. Resuming reconciles that number on Dual; it is never minted twice.",
        },
        next: owner("Resume to reconcile the mint on Dual"),
      };
    return {
      stage: "Receipt minted, readback pending",
      urgency: "action",
      dualWrite: {
        state: "pending",
        detail:
          "Dual accepted the mint. The issued record is confirmed once its exact readback matches.",
      },
      next: owner("Resume to confirm the mint on Dual"),
    };
  }
  if (row.change?.nonce != null && row.change.actionId === null)
    return {
      stage:
        row.change.action === "replace"
          ? "Replacement outcome uncertain"
          : "Withdrawal outcome uncertain",
      urgency: "attention",
      dualWrite: {
        state: "uncertain",
        detail:
          "A status change was sent with a fixed action number and its result is not yet known. Checking the same request reads it back from Dual.",
      },
      next: owner("Check the saved status request on Dual"),
    };
  if (row.change && row.change.nonce === null && row.change.actionId === null)
    return {
      stage: "Status change saved, not sent",
      urgency: "action",
      dualWrite: {
        state: "none",
        detail:
          "The status request is saved and no Dual write is in flight for it.",
      },
      next: owner("Check the saved status request"),
    };
  if (!row.change && row.changeDeclined)
    return {
      stage: "Status change declined by Dual",
      urgency: "attention",
      dualWrite: {
        state: "failed",
        detail:
          "Dual declined the last status change, so the document’s status did not change. A new status request is needed if the change still applies.",
      },
      next: owner("Review the document status"),
    };
  return null;
}

function evidenceOf(row: IssuanceJournalState): OperationsEvidence[] {
  const evidence: OperationsEvidence[] = [];
  if (row.templateId)
    evidence.push({
      kind: "template",
      label: "Receipt template",
      value: row.templateId,
    });
  if (row.objectId)
    evidence.push({
      kind: "object",
      label: "Receipt object",
      value: row.objectId,
    });
  if (row.actionId)
    evidence.push({
      kind: "action",
      label: "Mint action",
      value: row.actionId,
    });
  if (row.change?.actionId)
    evidence.push({
      kind: "action",
      label: "Status action",
      value: row.change.actionId,
    });
  return evidence;
}

export function documentItem(
  client: Pick<ScopedClient, "workspaceId" | "name">,
  row: IssuanceJournalState,
): OperationsItem | null {
  const state = classifyIssuance(row);
  if (!state) return null;
  return {
    key: `document:${client.workspaceId}:${row.requestId}`,
    kind: "document",
    clientWorkspaceId: client.workspaceId,
    clientName: client.name,
    label: documentLabel(row.documentType),
    handle: maskedReference(row.reference),
    stage: state.stage,
    urgency: state.urgency,
    next: state.next,
    dualWrite: state.dualWrite,
    safeStep: safeStepFor(state.dualWrite.state),
    evidence: evidenceOf(row),
    deadline: null,
    handoff: {
      path:
        row.documentType === null
          ? "/workspace/statements"
          : "/workspace/issue",
      label:
        row.documentType === null
          ? "Statements in the client workspace"
          : "Issued documents in the client workspace",
    },
    since: row.createdAt,
  };
}

/** Issued-document items for one scoped client, in the caller's snapshot. */
export async function readClientDocumentQueue(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
): Promise<QueueSection> {
  const section = emptySection();
  const summary = summaryFor(section.summaries, client.workspaceId);
  const rows = await queryMany<IssuanceJournalState>(
    db,
    `WITH ${PROVIDER_SCOPE_CTE},
     journal AS (
       SELECT d.request_id::text AS "requestId", d.reference,
              d.document_type AS "documentType",
              d.template_dispatched AS "templateDispatched",
              d.template_id AS "templateId", d.mint_nonce::float8 AS "mintNonce",
              d.action_id AS "actionId", d.anchor IS NOT NULL AS issued,
              d.anchor->>'objectId' AS "objectId", d.created_at::float8 AS "createdAt",
              active.change, COALESCE(declined.latest, false) AS "changeDeclined"
       FROM provider_scope s
       JOIN public.signudoc_demo_statements d ON d.workspace_id = s.workspace_id
       LEFT JOIN LATERAL (
         SELECT jsonb_build_object('action', c.action, 'nonce', c.action_nonce,
                                   'actionId', c.action_id) AS change
         FROM public.signudoc_document_status_changes c
         WHERE c.workspace_id = d.workspace_id AND c.reference = d.reference
           AND NOT c.not_applied
         LIMIT 1
       ) active ON d.anchor IS NOT NULL
       LEFT JOIN LATERAL (
         SELECT true AS latest
         FROM public.signudoc_document_status_changes c
         WHERE c.workspace_id = d.workspace_id AND c.reference = d.reference
           AND c.not_applied
         LIMIT 1
       ) declined ON d.anchor IS NOT NULL
       WHERE d.anchor IS NULL
          OR (active.change IS NOT NULL AND active.change->>'actionId' IS NULL)
          OR (active.change IS NULL AND declined.latest)
     )
     SELECT *, count(*) OVER ()::int AS total
     FROM journal
     ORDER BY "createdAt" DESC, "requestId"
     LIMIT $4`,
    [...scopeParams({ network, clients: [client] }), PER_CLIENT_LIMIT],
  );
  if (rows.length)
    summary.notExamined += Math.max(0, rows[0].total - rows.length);
  for (const row of rows) {
    const item = documentItem(client, row);
    if (item) countItem(section, item);
  }
  return section;
}
