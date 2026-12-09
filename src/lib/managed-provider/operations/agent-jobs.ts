import { queryMany, type DbExecutor } from "../../db/connection.ts";
import type { PrivateJobProgress } from "../../private-agent-room/store.ts";
import { projectJobProgress } from "../../workspace-progress/jobs.ts";
import type { ProviderNetwork } from "./access.ts";
import {
  countItem,
  emptySection,
  PER_CLIENT_LIMIT,
  shortHandle,
  summaryFor,
  type NextParty,
  type OperationsItem,
  type QueueSection,
} from "./queue.ts";
import { PROVIDER_SCOPE_CTE, scopeParams, type ScopedClient } from "./scope.ts";

export type OpenJobState = {
  jobId: string;
  status:
    "requested" | "quoted" | "working" | "delivered" | "correction_requested";
  reviewerConnected: boolean;
  workflow: boolean;
  updatedAt: number;
  total: number;
};

/**
 * The existing job progress projection, fed only the fields that decide an
 * open job's stage. The brief, title, quote, delivery and files are not read.
 */
export function openJobProgress(job: OpenJobState) {
  const input: PrivateJobProgress = {
    jobId: job.jobId,
    title: "",
    status: job.status,
    workflow: job.workflow,
    reviewerConnected: job.reviewerConnected,
    reviewRevoked: false,
    quoteId: null,
    deliveryId: null,
    deliverySha256: null,
    workflowSha256: null,
    acceptanceId: null,
    receiptStarted: false,
    receiptObjectId: null,
    receiptActionId: null,
    receiptFingerprint: null,
    signedWorkflow: null,
    events: [],
  };
  return projectJobProgress(input);
}

export function jobItem(
  client: Pick<ScopedClient, "workspaceId" | "name">,
  job: OpenJobState,
): OperationsItem | null {
  const record = openJobProgress(job);
  if (record.next?.who !== "workspace") return null;
  const party: NextParty = "client_owner";
  return {
    key: `job:${client.workspaceId}:${job.jobId}`,
    kind: "job",
    clientWorkspaceId: client.workspaceId,
    clientName: client.name,
    label: job.workflow ? "Private review job" : "Private job quote",
    handle: shortHandle(job.jobId),
    stage: record.stage,
    urgency: "action",
    next: { party, label: record.next.label },
    dualWrite: null,
    safeStep: null,
    evidence: [],
    deadline: null,
    handoff: {
      path: `/agent-jobs/${encodeURIComponent(job.jobId)}`,
      label: "Private room for the client owner",
    },
    since: job.updatedAt,
  };
}

/** Open private jobs for one scoped client, waiting on its owner first. */
export async function readClientJobQueue(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
): Promise<QueueSection> {
  const section = emptySection();
  const summary = summaryFor(section.summaries, client.workspaceId);
  const rows = await queryMany<OpenJobState>(
    db,
    `WITH ${PROVIDER_SCOPE_CTE}
     SELECT j.job_id::text AS "jobId", j.status,
            j.seller_key IS NOT NULL AS "reviewerConnected",
            j.brief ? 'workflow' AS workflow, j.updated_at::float8 AS "updatedAt",
            count(*) OVER ()::int AS total
     FROM provider_scope s
     JOIN public.private_agent_jobs j ON j.workspace_id = s.workspace_id
     WHERE j.status IN ('requested', 'quoted', 'working', 'delivered', 'correction_requested')
       AND NOT j.workflow_review_revoked
     ORDER BY (j.status IN ('quoted', 'delivered')) DESC, j.updated_at ASC, j.job_id
     LIMIT $4`,
    [...scopeParams({ network, clients: [client] }), PER_CLIENT_LIMIT],
  );
  if (rows.length)
    summary.notExamined += Math.max(0, rows[0].total - rows.length);
  for (const row of rows) {
    const item = jobItem(client, row);
    if (item) countItem(section, item);
    else summary.onTrack += 1;
  }
  return section;
}
