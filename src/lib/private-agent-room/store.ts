import {
  validSellerSignature,
  verifySignedDelivery,
} from "./verify-delivery.ts";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  defaultWorkflowReceiptVisibility,
  validateWorkflowDeclaration,
  validateWorkflowOutput,
  type WorkflowScalar,
} from "../agent-workflows/definition.ts";
import {
  acceptQuoteBody,
  answerBody,
  buyerRequest,
  correctionBody,
  deliveryBody,
  fileBody,
  maxFileBytes,
  messageBody,
  privateBrief,
  quoteBody,
  reviewBody,
  sellerKey,
  sellerRequest,
  uuid,
  type BuyerRequest,
  type AcceptanceReceipt,
  type BuyerDecisionAuthority,
  type JobEvent,
  type JobFile,
  type JobPreview,
  type JobRoom,
  type JobStatus,
  type PrivateBrief,
  type PrivateJobInput,
  type Quote,
  type SellerRequest,
  type WorkflowAcceptanceReceipt,
} from "./protocol.ts";

export type { PrivateJobInput } from "./protocol.ts";

type Job = {
  created_at: number;
  job_id: string;
  workspace_id: string;
  workspace_name: string;
  brief: PrivateBrief;
  invite_nonce: string;
  seller_key: string | null;
  hosted_reviewer_key: string | null;
  status: JobStatus;
  version: number;
  latest_quote_id: string | null;
  latest_delivery_id: string | null;
  workflow_review_revoked: boolean;
};
const unavailable = () =>
  new TenantError(
    "not_found",
    "This private job is unavailable with these credentials.",
    404,
  );
const mismatch = (message: string) => new TenantError("conflict", message, 409);
const invalid = (message: string) =>
  new TenantError("invalid_request", message, 400);
const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid(message);
  return parsed.data;
}
function inviteToken(context: TenantContext, job: Job) {
  return createHmac("sha256", context.key.key)
    .update(
      canonicalJson([
        "signudoc.private-job.invitation.v1",
        job.job_id,
        job.workspace_id,
        job.invite_nonce,
      ]),
    )
    .digest("base64url");
}
function inviteUrl(context: TenantContext, job: Job) {
  return `/agent-jobs/${job.job_id}#invite=${inviteToken(context, job)}`;
}
function requireInvitation(
  context: TenantContext,
  job: Job,
  token: string | null,
) {
  if (
    !token ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    !timingSafeEqual(Buffer.from(token), Buffer.from(inviteToken(context, job)))
  )
    throw unavailable();
}

async function loadJob(db: DbExecutor, id: string, lock = false) {
  if (!uuid.safeParse(id).success) throw unavailable();
  const row = await queryOne<Job>(
    db,
    `select j.*, w.organization_name as workspace_name
    from private_agent_jobs j join dual_workspaces w on w.id=j.workspace_id and w.status='active'
    where j.job_id=$1 ${lock ? "for update of j" : ""}`,
    [id],
  );
  if (!row) throw unavailable();
  return row;
}
function requireOwner(job: Job, workspaceId: string) {
  if (job.workspace_id !== workspaceId) throw unavailable();
}
function requireConnected(job: Job, key: string) {
  if (job.seller_key !== key) throw unavailable();
}
function isWorkflow(job: Job) {
  return !!job.brief.workflow;
}
function requireWorkflowReviewOpen(job: Job) {
  if (job.workflow_review_revoked)
    throw mismatch("The owner revoked review authority for this workflow job.");
}

async function storePrivateJob(
  context: TenantContext,
  input: PrivateJobInput,
  executor: DbExecutor | undefined,
  hostedReviewerKey: string | null,
) {
  const { jobId, workspaceId, ...fields } = input;
  parse(uuid, jobId, "Use a valid request reference.");
  const brief = parse(
    privateBrief,
    fields,
    "Check the people, brief, acceptance criteria and deadline.",
  );
  if (brief.workflow) {
    try {
      // This is the creation boundary. Validation itself preserves historic
      // declarations, while every newly persisted workflow review opts in.
      brief.workflow = defaultWorkflowReceiptVisibility(
        validateWorkflowDeclaration(brief.workflow),
      );
    } catch (error) {
      throw invalid(
        error instanceof Error
          ? error.message
          : "Use a valid workflow declaration.",
      );
    }
    if (brief.pricing !== "unpaid")
      throw invalid(
        "Workflow jobs are unpaid review jobs and cannot carry a commercial quote.",
      );
    if (brief.sourceJobId)
      throw invalid("Workflow jobs cannot use repeat-order authority.");
  }
  if (
    !!brief.sourceJobId !== !!brief.requiredSellerKey ||
    brief.sourceJobId === jobId
  ) {
    throw invalid(
      "A repeat request needs its completed source and original seller key.",
    );
  }
  if (hostedReviewerKey && (!brief.workflow || brief.pricing !== "unpaid"))
    throw invalid("A hosted reviewer needs an unpaid workflow job.");
  const create = async (db: DbExecutor) => {
    if (brief.sourceJobId) {
      const source = await loadJob(db, brief.sourceJobId);
      requireOwner(source, workspaceId);
      if (
        source.status !== "accepted" ||
        !source.seller_key ||
        source.seller_key !== brief.requiredSellerKey ||
        source.brief.sellerEmail !== brief.sellerEmail ||
        source.brief.sellerName !== brief.sellerName
      ) {
        throw mismatch(
          "This repeat request needs the seller who completed the original job.",
        );
      }
    }
    await db.query(
      `insert into private_agent_jobs(job_id,workspace_id,brief,invite_nonce,created_at,updated_at,hosted_reviewer_key)
      select $1,$2,$3,$4,$5,$5,$6 where exists(select 1 from dual_workspaces where id=$2 and status='active')
      on conflict(job_id) do nothing`,
      [
        jobId,
        workspaceId,
        brief,
        randomUUID(),
        context.now(),
        hostedReviewerKey,
      ],
    );
    const job = await loadJob(db, jobId, hostedReviewerKey !== null);
    requireOwner(job, workspaceId);
    if (Boolean(job.hosted_reviewer_key) !== Boolean(hostedReviewerKey))
      throw mismatch("That reference already belongs to a different request.");
    // A retry of a request created before the default must return its original
    // invitation. Do not rewrite that persisted declaration: a seller may
    // already have signed its exact workflow hash.
    const historicWorkflowRetry =
      !!job.brief.workflow &&
      !job.brief.workflow.receiptVisibility &&
      canonicalJson(job.brief) ===
        canonicalJson({
          ...brief,
          workflow: {
            ...brief.workflow,
            // Undefined is omitted by canonicalJson, matching the historic
            // stored declaration exactly.
            receiptVisibility: undefined,
          },
        });
    if (
      canonicalJson(job.brief) !== canonicalJson(brief) &&
      !historicWorkflowRetry
    )
      throw mismatch("That reference already belongs to a different request.");
    return job;
  };
  return executor
    ? create(executor)
    : withTransaction(create, context.database);
}

export async function createPrivateJob(
  context: TenantContext,
  input: PrivateJobInput,
  executor?: DbExecutor,
) {
  const job = await storePrivateJob(context, input, executor, null);
  return { jobId: job.job_id, invitationUrl: inviteUrl(context, job) };
}

/** Called with the assignment's transaction, so the hosted key cannot be set without the assignment. */
export async function reserveHostedPrivateJob(
  context: TenantContext,
  db: DbExecutor,
  input: PrivateJobInput,
  publicKey: string,
) {
  const job = await storePrivateJob(
    context,
    input,
    db,
    parse(sellerKey, publicKey, "Use a valid reviewer key."),
  );
  return { publicKey: job.hosted_reviewer_key!, roomVersion: job.version };
}

export async function listPrivateJobActivity(
  context: TenantContext,
  workspaceId: string,
) {
  const rows = await queryMany<{
    jobId: string;
    title: string;
    status: JobStatus;
    review: boolean;
    reviewStopped: boolean;
    updatedAt: number;
    participant: string | null;
    deadline: string | null;
    openQuestions: number;
  }>(
    context.database,
    `select j.job_id as "jobId", j.brief->>'title' as title, j.status,
            j.brief ? 'workflow' as review, j.workflow_review_revoked as "reviewStopped",
            j.updated_at as "updatedAt", j.brief->>'sellerName' as participant,
            j.brief->>'deadline' as deadline,
            case when j.status='accepted' or j.workflow_review_revoked then 0 else (
              select count(*)::integer from private_agent_job_events q
               where q.job_id=j.job_id and q.kind='ask' and q.actor='seller'
                 and not exists (select 1 from private_agent_job_events a
                   where a.job_id=q.job_id and a.actor='buyer' and a.kind='answer'
                     and a.body->>'questionId'=q.request_id::text)
            ) end as "openQuestions"
       from private_agent_jobs j where j.workspace_id=$1
       order by j.updated_at desc, j.job_id`,
    [workspaceId],
  );
  return rows.map(({ review, ...job }) =>
    review ? { ...job, review: true as const } : job,
  );
}

export async function listPrivateJobs(
  context: TenantContext,
  workspaceId: string,
) {
  const rows = await queryMany<{
    jobId: string;
    title: string;
    status: JobStatus;
    review: boolean;
  }>(
    context.database,
    `select job_id as "jobId", brief->>'title' as title, status, brief ? 'workflow' as review from private_agent_jobs
      where workspace_id=$1 order by updated_at desc, job_id`,
    [workspaceId],
  );
  return rows.map(({ review, ...job }) =>
    review ? { ...job, review: true as const } : job,
  );
}

export type PrivateJobProgress = {
  jobId: string;
  title: string;
  status: JobStatus;
  workflow: boolean;
  reviewerConnected: boolean;
  reviewRevoked: boolean;
  quoteId: string | null;
  deliveryId: string | null;
  deliverySha256: string | null;
  workflowSha256: string | null;
  acceptanceId: string | null;
  receiptStarted: boolean;
  receiptObjectId: string | null;
  receiptActionId: string | null;
  receiptFingerprint: string | null;
  signedWorkflow: unknown;
  events: {
    id: string;
    kind: Extract<
      JobEvent["kind"],
      | "open"
      | "quote"
      | "accept_quote"
      | "deliver"
      | "request_correction"
      | "accept_delivery"
      | "revoke_review_authority"
    >;
    actor: JobEvent["actor"];
    deliveryId: string | null;
    sha256: string | null;
  }[];
};

// These rows are written together after checking the seller signature, exact
// delivery bytes and the workflow declaration bound by the delivery.
const signedProgressDeliveryJoins = `
    left join private_agent_job_events delivery
      on delivery.job_id=j.job_id and delivery.request_id=j.latest_delivery_id
      and delivery.kind='deliver' and delivery.actor='seller'
      and delivery.seller_proof->>'publicKey'=j.seller_key
      and delivery.seller_proof->>'signature'<>''
      and delivery.seller_proof->>'expectedVersion'=(delivery.version-1)::text
      and delivery.version<=j.version
    left join private_agent_job_files file
      on file.job_id=delivery.job_id and file.delivery_id=delivery.request_id
      and file.sha256=delivery.body->>'sha256'`;

/** An exact owner job and its lifecycle evidence from the network-bound database. */
export async function readPrivateJobProgress(
  context: TenantContext,
  workspace: {
    id: string;
    organizationId: string;
    walletId: string;
    walletAddress: string | null;
  },
  jobId: string,
  db: DbExecutor = context.database,
) {
  if (!uuid.safeParse(jobId).success) throw unavailable();
  const row = await queryOne<PrivateJobProgress>(
    db,
    `select j.job_id as "jobId", j.brief->>'title' as title, j.status,
           j.brief ? 'workflow' as workflow,
           j.seller_key is not null as "reviewerConnected",
           j.workflow_review_revoked as "reviewRevoked",
           j.latest_quote_id as "quoteId",
           file.delivery_id as "deliveryId", file.sha256 as "deliverySha256",
           delivery.body->>'workflowSha256' as "workflowSha256",
           decision.request_id as "acceptanceId",
           journal.run_id is not null as "receiptStarted",
           confirmed.object_id as "receiptObjectId",
           confirmed.action_id as "receiptActionId",
           confirmed.fingerprint as "receiptFingerprint",
           case when file.delivery_id is not null then j.brief->'workflow' end as "signedWorkflow",
           coalesce(history.events, '[]'::json) as events
    from private_agent_jobs j
    join dual_workspaces w on w.id=j.workspace_id and w.status='active'
    ${signedProgressDeliveryJoins}
    left join private_agent_job_events decision
      on decision.job_id=j.job_id and decision.version=j.version
      and j.status='accepted' and decision.kind='accept_delivery' and decision.actor='buyer'
      and decision.body->>'deliveryId'=file.delivery_id::text
      and decision.body->>'sha256'=file.sha256
      and decision.body->>'organizationId'=$2 and decision.body->>'ownerWalletId'=$3
    left join public.dual_agent_pilot_jobs journal
      on j.brief ? 'workflow' and decision.request_id is not null
      and journal.workspace_id=$1 and journal.organization_id=$2 and journal.owner_address=$4
      and journal.run_id=j.job_id::text and journal.catalogue_job_id='workflow-review'
      and journal.input->>'deliverySha256'=file.sha256
    left join lateral (
      select journal.receipt->>'objectId' as object_id,
             journal.receipt->>'actionId' as action_id,
             case when journal.input->>'kind'='private-workflow-review'
               then journal.input->>'fingerprint' end as fingerprint
      where journal.receipt->>'actionId'=journal.action_id
        and journal.receipt->>'templateId'=journal.template_id
        and journal.receipt->>'nonce'=journal.nonce::text
    ) confirmed on true
    left join lateral (
      select json_agg(json_build_object(
        'id', e.request_id, 'kind', e.kind, 'actor', e.actor,
        'deliveryId', e.delivery_id, 'sha256', e.sha256
      ) order by e.version) as events
      from (
        select version, request_id, kind, actor,
               case when kind in ('request_correction','accept_delivery') then body->>'deliveryId' end as delivery_id,
               case when kind in ('deliver','request_correction','accept_delivery') then body->>'sha256' end as sha256
        from private_agent_job_events
        where job_id=j.job_id and version<=j.version and (
          (actor='seller' and kind in ('open','quote','deliver'))
          or (actor in ('buyer','policy') and kind='accept_quote')
          or (actor='buyer' and kind in ('request_correction','revoke_review_authority'))
          or request_id=decision.request_id
        )
        order by version desc limit 12
      ) e
    ) history on true
    where j.workspace_id=$1 and w.organization_id=$2 and w.wallet_id=$3 and j.job_id=$5`,
    [
      workspace.id,
      workspace.organizationId,
      workspace.walletId,
      workspace.walletAddress?.toLowerCase() ?? null,
      jobId,
    ],
  );
  if (!row) throw unavailable();
  return row;
}

export function readJobsWithWorkflowPin(
  db: DbExecutor,
  workspaceId: string,
  organizationId: string,
  sha256: string,
  pinNames: readonly string[],
) {
  return queryMany<
    Pick<
      PrivateJobProgress,
      "jobId" | "title" | "signedWorkflow" | "workflowSha256"
    >
  >(
    db,
    `select j.job_id as "jobId", j.brief->>'title' as title,
            j.brief->'workflow' as "signedWorkflow", delivery.body->>'workflowSha256' as "workflowSha256"
     from private_agent_jobs j
     join dual_workspaces w on w.id=j.workspace_id and w.status='active'
     ${signedProgressDeliveryJoins}
     where j.workspace_id=$1 and w.organization_id=$2 and file.delivery_id is not null
       and delivery.body->>'workflowSha256' ~ '^[a-f0-9]{64}$'
       and exists (select 1 from unnest($4::text[]) as pin(name)
                   where j.brief->'workflow'->'inputs'->>pin.name=$3)
     order by j.updated_at desc, j.job_id`,
    [workspaceId, organizationId, sha256, pinNames],
  );
}

async function preview(db: DbExecutor, job: Job): Promise<JobPreview> {
  const previous = job.brief.sourceJobId
    ? await queryOne<{ body: Quote }>(
        db,
        `select q.body from private_agent_jobs s
        join private_agent_job_events q on q.job_id=s.job_id and q.request_id=s.latest_quote_id
        where s.job_id=$1 and s.workspace_id=$2 and s.seller_key=$3 and s.status='accepted'`,
        [job.brief.sourceJobId, job.workspace_id, job.brief.requiredSellerKey],
      )
    : null;
  return {
    jobId: job.job_id,
    workspaceName: job.workspace_name,
    brief: job.brief,
    recommendedQuote: previous?.body ?? null,
  };
}
function acceptanceReceipt(
  job: Job,
  events: JobEvent[],
): AcceptanceReceipt | WorkflowAcceptanceReceipt | null {
  if (job.status !== "accepted") return null;
  if (job.brief.workflow) {
    const file = events.find(
      (e) => e.kind === "deliver" && e.requestId === job.latest_delivery_id,
    );
    const accepted = events.find(
      (e) =>
        e.kind === "accept_delivery" &&
        e.actor === "buyer" &&
        e.body.deliveryId === file?.requestId,
    );
    if (
      !file ||
      !accepted ||
      accepted.body.sha256 !== file.body.sha256 ||
      typeof accepted.body.workspaceName !== "string" ||
      typeof accepted.body.organizationId !== "string" ||
      typeof accepted.body.ownerWalletId !== "string" ||
      typeof file.body.workflowSha256 !== "string" ||
      typeof file.body.workflowOutput !== "string"
    )
      throw mismatch(
        "The workflow receipt could not be reconciled with its signed delivery and acceptance.",
      );
    return {
      protocol: "signudoc.private-job.workflow-receipt.v1",
      jobId: job.job_id,
      title: job.brief.title,
      workflow: job.brief.workflow,
      delivery: {
        requestId: file.requestId,
        filename: String(file.body.filename),
        sha256: String(file.body.sha256),
        size: Number(file.body.size),
        workflowSha256: file.body.workflowSha256,
        outputs: JSON.parse(file.body.workflowOutput) as Record<
          string,
          WorkflowScalar
        >,
      },
      acceptance: {
        requestId: accepted.requestId,
        acceptedAt: accepted.createdAt,
        workspaceName: accepted.body.workspaceName,
        organizationId: accepted.body.organizationId,
        ownerWalletId: accepted.body.ownerWalletId,
      },
    };
  }
  const quote = events.find(
    (e) => e.kind === "quote" && e.requestId === job.latest_quote_id,
  );
  const approval = events.find(
    (e) => e.kind === "accept_quote" && e.body.quoteId === quote?.requestId,
  );
  const file = events.find(
    (e) => e.kind === "deliver" && e.requestId === job.latest_delivery_id,
  );
  const accepted = events.find(
    (e) =>
      e.kind === "accept_delivery" &&
      e.actor === "buyer" &&
      e.body.deliveryId === file?.requestId,
  );
  if (
    !quote ||
    !approval ||
    approval.actor === "seller" ||
    !file ||
    !accepted ||
    accepted.body.sha256 !== file.body.sha256 ||
    typeof accepted.body.workspaceName !== "string" ||
    typeof accepted.body.organizationId !== "string" ||
    typeof accepted.body.ownerWalletId !== "string"
  )
    throw mismatch(
      "The acceptance receipt could not be reconciled with this job's exact quote and delivery.",
    );
  return {
    protocol: "signudoc.private-job.receipt.v1",
    jobId: job.job_id,
    title: job.brief.title,
    quote: {
      ...parse(quoteBody, quote.body, "The accepted quote is invalid."),
      requestId: quote.requestId,
      approvalId: approval.requestId,
      approvedBy: approval.actor,
      ...(typeof approval.body.policyId === "string"
        ? { policyId: approval.body.policyId }
        : {}),
    },
    delivery: {
      requestId: file.requestId,
      filename: String(file.body.filename),
      sha256: String(file.body.sha256),
      size: Number(file.body.size),
    },
    acceptance: {
      requestId: accepted.requestId,
      acceptedAt: accepted.createdAt,
      workspaceName: accepted.body.workspaceName,
      organizationId: accepted.body.organizationId,
      ownerWalletId: accepted.body.ownerWalletId,
    },
  };
}
async function room(
  context: TenantContext,
  db: DbExecutor,
  job: Job,
  role: JobRoom["role"],
): Promise<JobRoom> {
  const events = await queryMany<JobEvent>(
    db,
    `select version, request_id as "requestId",actor,kind,body,created_at as "createdAt", seller_proof as "sellerProof"
    from private_agent_job_events where job_id=$1 and version<=$2 order by version`,
    [job.job_id, job.version],
  );
  return {
    ...(await preview(db, job)),
    createdAt: job.created_at,
    role,
    status: job.status,
    version: job.version,
    events,
    receipt: acceptanceReceipt(job, events),
    latestQuoteId: job.latest_quote_id,
    latestDeliveryId: job.latest_delivery_id,
    sellerConnected: !!job.seller_key,
    workflowReviewRevoked: job.workflow_review_revoked,
    ...(role === "buyer" && !job.seller_key && !job.hosted_reviewer_key
      ? { invitationUrl: inviteUrl(context, job) }
      : {}),
  };
}
export async function readPrivateJob(
  context: TenantContext,
  workspaceId: string,
  jobId: string,
) {
  const job = await loadJob(context.database, jobId);
  requireOwner(job, workspaceId);
  return room(context, context.database, job, "buyer");
}

export async function hasPairedReviewBuyer(
  db: DbExecutor,
  workspaceId: string,
  jobId: string,
) {
  return !!(await queryOne(
    db,
    `select 1 from public.hosted_agent_review_assignments a
       join public.dual_workspace_mcp_grants g on g.id = a.buyer_grant_id
      where a.job_id = $1 and g.workspace_id = $2 and g.hosted_review_flow_id = a.job_id`,
    [jobId, workspaceId],
  ));
}
export async function previewPrivateJob(
  context: TenantContext,
  jobId: string,
  invite: string | null,
) {
  const job = await loadJob(context.database, jobId);
  if (job.hosted_reviewer_key) throw unavailable();
  requireInvitation(context, job, invite);
  if (job.seller_key) throw unavailable();
  return preview(context.database, job);
}
async function readFile(
  db: DbExecutor,
  job: Job,
  deliveryId: string,
): Promise<JobFile> {
  parse(uuid, deliveryId, "Use a delivery reference from this job.");
  const file = await queryOne<{
    filename: string;
    sha256: string;
    contents: Buffer;
  }>(
    db,
    "select filename,sha256,contents from private_agent_job_files where job_id=$1 and delivery_id=$2",
    [job.job_id, deliveryId],
  );
  if (!file) throw unavailable();
  if (hash(file.contents) !== file.sha256)
    throw mismatch("The stored file differs from the signed delivery.");
  return {
    filename: file.filename,
    sha256: file.sha256,
    contentBase64: file.contents.toString("base64"),
  };
}
export async function readBuyerFile(
  context: TenantContext,
  workspaceId: string,
  jobId: string,
  deliveryId: string,
) {
  const job = await loadJob(context.database, jobId);
  requireOwner(job, workspaceId);
  return readFile(context.database, job, deliveryId);
}

/** Reread the requested stored bytes and authenticate their exact signed envelope. */
export async function verifyBuyerDelivery(
  context: TenantContext,
  workspaceId: string,
  jobId: string,
  deliveryId: string,
  {
    db = context.database,
    includeWorkflowOutputs = false,
  }: { db?: DbExecutor; includeWorkflowOutputs?: boolean } = {},
) {
  const job = await loadJob(db, jobId);
  requireOwner(job, workspaceId);
  const file = await readFile(db, job, deliveryId);
  const event = await queryOne<JobEvent>(
    db,
    `select version, body, seller_proof as "sellerProof" from private_agent_job_events
      where job_id=$1 and request_id=$2 and actor='seller' and kind='deliver' and version<=$3`,
    [jobId, deliveryId, job.version],
  );
  const bytes = Buffer.from(file.contentBase64, "base64");
  const proof = event?.sellerProof;
  if (
    !event ||
    !proof ||
    proof.publicKey !== job.seller_key ||
    proof.expectedVersion !== event.version - 1 ||
    event.body.filename !== file.filename ||
    event.body.sha256 !== file.sha256 ||
    event.body.size !== bytes.length
  )
    throw mismatch(
      "The stored file and signed event do not identify the same delivery.",
    );
  verifySignedDelivery(
    jobId,
    {
      ...proof,
      requestId: deliveryId,
      filename: file.filename,
      sha256: file.sha256,
    },
    bytes,
  );
  const workflow = job.brief.workflow;
  let workflowOutputs;
  if (workflow) {
    try {
      workflowOutputs = await validateWorkflowOutput(
        workflow,
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
    } catch {
      throw mismatch(
        "The signed delivery does not satisfy the declared workflow checks.",
      );
    }
  }
  return {
    jobId,
    deliveryId,
    filename: file.filename,
    sha256: file.sha256,
    size: bytes.length,
    sellerSignature: "verified" as const,
    ...(job.hosted_reviewer_key === proof.publicKey
      ? {
          signer: {
            keyCustody: "signudoc_delegated_reviewer" as const,
            publicKey: proof.publicKey,
          },
        }
      : {}),
    workflowChecks: workflow ? workflow.definition.assertions.length : null,
    ...(includeWorkflowOutputs && workflowOutputs ? { workflowOutputs } : {}),
    eventVersion: event.version,
    roomVersion: job.version,
  };
}

function verifySeller(input: unknown, jobId: string, now: number) {
  const req = parse(
    sellerRequest,
    input,
    "The seller request or signature is incomplete.",
  );
  if (
    req.jobId !== jobId ||
    Math.abs(now - req.issuedAt) > 5 * 60_000 ||
    !validSellerSignature(req)
  )
    throw unavailable();
  return req;
}

type Change = {
  requestId: string;
  expectedVersion: number | null;
  operation: JobEvent["kind"];
  body: Record<string, unknown>;
};
type Actor = JobEvent["actor"];
function requestHash(actor: Actor, req: Change) {
  return hash(
    canonicalJson({
      actor,
      operation: req.operation,
      body: req.body,
      expectedVersion: req.expectedVersion,
    }),
  );
}
async function alreadyApplied(
  db: DbExecutor,
  job: Job,
  actor: Actor,
  req: Change,
) {
  const prior = await queryOne<{ request_hash: string }>(
    db,
    "select request_hash from private_agent_job_events where job_id=$1 and request_id=$2",
    [job.job_id, req.requestId],
  );
  if (!prior) return false;
  if (prior.request_hash !== requestHash(actor, req))
    throw mismatch(
      "That request reference was already used for a different action.",
    );
  return true;
}
function requireCurrent(job: Job, req: Change) {
  if (job.version !== req.expectedVersion)
    throw mismatch(
      "The room has changed. Refresh and review the latest activity.",
    );
}
function requireStatus(job: Job, ...states: JobStatus[]) {
  if (!states.includes(job.status))
    throw mismatch("This action is unavailable at this stage of the job.");
}
async function append(
  db: DbExecutor,
  job: Job,
  actor: Actor,
  req: Change,
  body: Record<string, unknown>,
  now: number,
  proof?: SellerRequest,
) {
  const sellerProof = proof
    ? {
        publicKey: proof.publicKey,
        signature: proof.signature,
        issuedAt: proof.issuedAt,
        expectedVersion: proof.expectedVersion,
      }
    : null;
  job.version++;
  await db.query(
    `insert into private_agent_job_events(job_id,version,request_id,actor,kind,body,request_hash,seller_proof,created_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      job.job_id,
      job.version,
      req.requestId,
      actor,
      req.operation,
      body,
      requestHash(actor, req),
      sellerProof,
      now,
    ],
  );
  await db.query(
    `update private_agent_jobs set version=$2,status=$3,seller_key=$4,latest_quote_id=$5,latest_delivery_id=$6,workflow_review_revoked=$7,updated_at=$8 where job_id=$1`,
    [
      job.job_id,
      job.version,
      job.status,
      job.seller_key,
      job.latest_quote_id,
      job.latest_delivery_id,
      job.workflow_review_revoked,
      now,
    ],
  );
}
async function applySeller(
  db: DbExecutor,
  job: Job,
  req: SellerRequest,
  now: number,
) {
  switch (req.operation) {
    case "ask": {
      if (job.status === "accepted")
        throw mismatch("This completed job is closed.");
      if (
        job.brief.workflow &&
        !job.brief.workflow.definition.allowClarification
      )
        throw mismatch(
          "This workflow definition does not permit clarification.",
        );
      const body = parse(messageBody, req.body, "Enter a question.");
      await append(db, job, "seller", req, body, now, req);
      return;
    }
    case "quote": {
      if (isWorkflow(job))
        throw mismatch(
          "Workflow jobs do not permit quotes, commercial approval, or spending.",
        );
      requireStatus(job, "requested", "quoted");
      const body = parse(
        quoteBody,
        req.body,
        "Enter a valid AUD amount and quote terms.",
      );
      if (
        (job.brief.pricing === "paid" && body.amountMinor === 0) ||
        (job.brief.pricing === "unpaid" && body.amountMinor !== 0)
      ) {
        throw invalid(
          "Match the amount to the request's paid or unpaid terms.",
        );
      }
      job.latest_quote_id = req.requestId;
      job.status = "quoted";
      await append(db, job, "seller", req, body, now, req);
      if (job.brief.sourceJobId) {
        const decision = await queryOne<{ policy_id: string | null }>(
          db,
          "select private_agent_consider_repeat_quote($1::uuid,$2::uuid) as policy_id",
          [job.job_id, req.requestId],
        );
        if (decision?.policy_id) {
          const approval = {
            quoteId: req.requestId,
            policyId: decision.policy_id,
          };
          job.status = "working";
          await append(
            db,
            job,
            "policy",
            {
              operation: "accept_quote",
              body: approval,
              requestId: randomUUID(),
              expectedVersion: job.version,
            },
            approval,
            now,
          );
        }
      }
      return;
    }
    case "deliver": {
      requireStatus(
        job,
        ...(isWorkflow(job)
          ? (["requested", "correction_requested"] as JobStatus[])
          : (["working", "correction_requested"] as JobStatus[])),
      );
      if (isWorkflow(job)) requireWorkflowReviewOpen(job);
      const body = parse(
        deliveryBody,
        req.body,
        "Choose a file and supply its exact digest.",
      );
      const bytes = Buffer.from(body.contentBase64, "base64");
      if (
        !bytes.length ||
        bytes.length > maxFileBytes ||
        bytes.toString("base64") !== body.contentBase64 ||
        hash(bytes) !== body.sha256
      ) {
        throw invalid(
          "The file bytes must match the delivery's SHA-256 and fit within 2 MiB.",
        );
      }
      let outputs: Record<string, WorkflowScalar> | undefined;
      let workflowSha256: string | undefined;
      if (job.brief.workflow) {
        if (!body.filename.toLowerCase().endsWith(".json"))
          throw invalid("Workflow delivery must be a signed JSON output file.");
        try {
          const parsed = JSON.parse(bytes.toString("utf8"));
          outputs = await validateWorkflowOutput(job.brief.workflow, parsed);
          workflowSha256 = parsed.workflowSha256;
        } catch (error) {
          throw invalid(
            error instanceof Error
              ? error.message
              : "Workflow output is invalid.",
          );
        }
      }
      job.latest_delivery_id = req.requestId;
      job.status = "delivered";
      await append(
        db,
        job,
        "seller",
        req,
        {
          filename: body.filename,
          sha256: body.sha256,
          size: bytes.length,
          ...(outputs
            ? {
                workflowSha256: workflowSha256!,
                workflowOutput: canonicalJson(outputs),
              }
            : {}),
        },
        now,
        req,
      );
      await db.query(
        "insert into private_agent_job_files(job_id,delivery_id,filename,sha256,contents) values($1,$2,$3,$4,$5)",
        [job.job_id, req.requestId, body.filename, body.sha256, bytes],
      );
      return;
    }
    default:
      throw invalid("Use a seller action supported by this room.");
  }
}
export class PrivateJobTerminalError extends TenantError {
  constructor() {
    super("conflict", "This private task is closed to new changes.", 409);
  }
}

async function runSellerPrivateJob(
  context: TenantContext,
  jobId: string,
  input: unknown,
  token: string | null,
  options: { rejectTerminalChanges?: boolean },
  hosted?: { db: DbExecutor; workspaceId: string },
): Promise<{ room: JobRoom } | JobFile> {
  const req = verifySeller(input, jobId, context.now());
  const read = req.operation === "read" || req.operation === "read_file";
  if ((read || req.operation === "open") !== (req.expectedVersion === null))
    throw invalid("Use the room's current version for a change.");
  if (
    (req.operation === "open" || req.operation === "read") &&
    Object.keys(req.body).length
  )
    throw invalid("This action takes an empty body.");
  const run = async (db: DbExecutor) => {
    const job = await loadJob(db, jobId, !read);
    if (hosted) {
      requireOwner(job, hosted.workspaceId);
      if (
        job.hosted_reviewer_key !== req.publicKey ||
        !["read", "open", "deliver"].includes(req.operation)
      )
        throw unavailable();
      if (req.operation === "read" && job.seller_key === null)
        return { room: await room(context, db, job, "seller") };
    } else if (job.hosted_reviewer_key) {
      throw unavailable();
    }
    const rejectTerminal = () => {
      if (
        options.rejectTerminalChanges &&
        (job.status === "accepted" || job.workflow_review_revoked)
      ) {
        throw new PrivateJobTerminalError();
      }
    };
    if (req.operation === "open" && job.seller_key === null) {
      if (!hosted) requireInvitation(context, job, token);
      if (
        job.brief.requiredSellerKey &&
        job.brief.requiredSellerKey !== req.publicKey
      )
        throw unavailable();
      if (await alreadyApplied(db, job, "seller", req))
        throw mismatch("This connection request could not be reconciled.");
      rejectTerminal();
      job.seller_key = req.publicKey;
      await append(db, job, "seller", req, {}, context.now(), req);
    } else {
      requireConnected(job, req.publicKey);
      if (req.operation === "read_file") {
        const body = parse(fileBody, req.body, "Select an existing delivery.");
        return readFile(db, job, body.deliveryId);
      }
      if (!read && !(await alreadyApplied(db, job, "seller", req))) {
        rejectTerminal();
        if (req.operation !== "open") {
          requireCurrent(job, req);
          await applySeller(db, job, req, context.now());
        }
      }
    }
    return { room: await room(context, db, job, "seller") };
  };
  if (hosted) return run(hosted.db);
  return read ? run(context.database) : withTransaction(run, context.database);
}

export function sellerPrivateJob(
  context: TenantContext,
  jobId: string,
  input: unknown,
  token: string | null,
  options: { rejectTerminalChanges?: boolean } = {},
) {
  return runSellerPrivateJob(context, jobId, input, token, options);
}

/** Runs the signed seller protocol inside the hosted assignment's authorization transaction. */
export async function sellerHostedPrivateJob(
  context: TenantContext,
  db: DbExecutor,
  workspaceId: string,
  request: SellerRequest,
): Promise<JobRoom> {
  const result = await runSellerPrivateJob(
    context,
    request.jobId,
    request,
    null,
    { rejectTerminalChanges: true },
    { db, workspaceId },
  );
  if (!("room" in result)) throw unavailable();
  return result.room;
}
async function applyBuyer(
  db: DbExecutor,
  job: Job,
  req: BuyerRequest,
  now: number,
  authority: BuyerDecisionAuthority | null,
) {
  if (req.operation === "revoke_review_authority") {
    if (!isWorkflow(job))
      throw mismatch("Only workflow review authority can be revoked here.");
    if (job.status === "accepted")
      throw mismatch(
        "An accepted workflow outcome is final and cannot be revoked.",
      );
    if (job.workflow_review_revoked) return;
    job.workflow_review_revoked = true;
    await append(db, job, "buyer", req, { revoked: "true" }, now);
    return;
  }
  if (req.operation === "answer") {
    if (job.status === "accepted")
      throw mismatch("This completed job is closed.");
    const body = parse(
      answerBody,
      req.body,
      "Choose a question and enter an answer.",
    );
    const question = await queryOne(
      db,
      "select 1 from private_agent_job_events where job_id=$1 and request_id=$2 and kind='ask'",
      [job.job_id, body.questionId],
    );
    if (!question) throw invalid("Choose a question in this room.");
    await append(db, job, "buyer", req, body, now);
    return;
  }
  if (req.operation === "accept_quote") {
    if (isWorkflow(job))
      throw mismatch("Workflow jobs do not permit quote approval or spending.");
    requireStatus(job, "quoted");
    const body = parse(acceptQuoteBody, req.body, "Choose the current quote.");
    if (job.latest_quote_id !== body.quoteId)
      throw mismatch(
        "The seller has replaced this quote. Review the current offer.",
      );
    job.status = "working";
    await append(db, job, "buyer", req, { ...body, ...authority }, now);
    return;
  }
  requireStatus(job, "delivered");
  if (isWorkflow(job)) requireWorkflowReviewOpen(job);
  const body =
    req.operation === "request_correction"
      ? parse(
          correctionBody,
          req.body,
          "Identify the file and describe the correction.",
        )
      : parse(reviewBody, req.body, "Identify the exact file you reviewed.");
  if (
    req.operation === "request_correction" &&
    job.brief.workflow &&
    !job.brief.workflow.definition.allowCorrections
  )
    throw mismatch("This workflow definition does not permit corrections.");
  if (job.latest_delivery_id !== body.deliveryId)
    throw mismatch(
      "The seller has replaced this file. Review the latest delivery.",
    );
  const actual = await readFile(db, job, body.deliveryId);
  if (actual.sha256 !== body.sha256)
    throw mismatch("The file reviewed differs from the latest delivery.");
  if (job.brief.workflow) {
    try {
      await validateWorkflowOutput(
        job.brief.workflow,
        JSON.parse(
          Buffer.from(actual.contentBase64, "base64").toString("utf8"),
        ),
      );
    } catch (error) {
      throw mismatch(
        error instanceof Error
          ? error.message
          : "Workflow output is no longer valid.",
      );
    }
  }
  job.status =
    req.operation === "accept_delivery" ? "accepted" : "correction_requested";
  await append(db, job, "buyer", req, { ...body, ...authority }, now);
}
export async function buyerPrivateJob(
  context: TenantContext,
  workspaceId: string,
  jobId: string,
  input: unknown,
  verifyOwner: () => Promise<BuyerDecisionAuthority>,
  guard?: (db: DbExecutor) => Promise<void>,
) {
  const req = parse(
    buyerRequest,
    input,
    "Use a supported buyer action and the room's current version.",
  );
  // Check Dual before taking the write lock. A replay needs only its existing
  // decision. The transaction checks the exact request and room version again.
  let authority: BuyerDecisionAuthority | null = null;
  const material =
    req.operation === "accept_quote" ||
    req.operation === "accept_delivery" ||
    req.operation === "revoke_review_authority";
  if (material) {
    const candidate = await loadJob(context.database, jobId);
    requireOwner(candidate, workspaceId);
    if (!(await alreadyApplied(context.database, candidate, "buyer", req))) {
      requireCurrent(candidate, req);
      authority = await verifyOwner();
    }
  }
  return withTransaction(async (db) => {
    if (guard) await guard(db);
    const job = await loadJob(db, jobId, true);
    requireOwner(job, workspaceId);
    if (
      !guard &&
      req.operation === "accept_delivery" &&
      job.hosted_reviewer_key &&
      (await hasPairedReviewBuyer(db, workspaceId, jobId))
    )
      throw new TenantError(
        "forbidden",
        "Use the approved buyer connection to accept this review.",
        403,
      );
    if (!(await alreadyApplied(db, job, "buyer", req))) {
      requireCurrent(job, req);
      if (material && !authority)
        throw mismatch("The buyer workspace must confirm this decision again.");
      await applyBuyer(db, job, req, context.now(), authority);
    }
    return room(context, db, job, "buyer");
  }, context.database);
}
