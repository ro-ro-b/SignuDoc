import {
  createHash,
  generateKeyPairSync,
  hkdfSync,
  randomUUID,
  sign,
} from "node:crypto";
import { reconcileWorkflowMint } from "../agent-pilot-dual/issue.ts";
import { deliveryDatePassed } from "../agent-job-requests/compose.ts";
import { verifiedPrivateRequester } from "../agent-job-requests/authority.ts";
import { recordWorkflowAcceptance } from "../agent-workflows/record-acceptance.ts";
import {
  validateWorkflowOutput,
  workflowSha256,
  type WorkflowDeclaration,
  type WorkflowScalar,
} from "../agent-workflows/definition.ts";
import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import {
  hasTenantWorkTime,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import {
  privateJobProtocol,
  reviewBody,
  uuid,
  type JobRoom,
  type JobStatus,
  type PrivateJobInput,
  type SellerRequest,
} from "../private-agent-room/protocol.ts";
import {
  buyerPrivateJob,
  readPrivateJob,
  reserveHostedPrivateJob,
  sellerHostedPrivateJob,
  verifyBuyerDelivery,
} from "../private-agent-room/store.ts";
import type { HostedJobScope } from "../product-mcp/grant-options.ts";
import {
  readHostedJobGrants,
  readHostedReviewFlowGrants,
} from "../product-mcp/grants.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { verifyHostedReviewerReceipt } from "./receipt.ts";

/** Derived from the authorized OAuth request, never from tool arguments. */
export type HostedJobAuthority = {
  grantId: string;
  workspaceId: string;
  organizationId: string;
  ownerWalletId: string;
  origin: string;
};

export type HostedReviewFlowRole = "buyer" | "reviewer";
export type HostedReviewFlowAuthority = HostedJobAuthority & {
  flowId: string;
  role: HostedReviewFlowRole;
};

type HostedJobDraft = Omit<
  PrivateJobInput,
  "workspaceId" | "sellerName" | "sellerEmail" | "pricing" | "workflow"
> & {
  workflow: WorkflowDeclaration;
};
type Assignment = {
  jobId: string;
  buyerGrantId: string;
  reviewerGrantId: string;
};
type SigningAssignment = Assignment & {
  publicKey: string;
  sealKeyId: string;
  sealedSigningKey: Buffer;
};

const unavailable = () =>
  new TenantError("not_found", "This reviewer assignment is unavailable.", 404);
const conflict = (message: string) => new TenantError("conflict", message, 409);
const invalid = (message: string) =>
  new TenantError("invalid_request", message, 400);
const keyPurpose = "signudoc/hosted-agent-reviewer/delegated-signing-key/v1";
const sealKey = (context: TenantContext) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      context.key.key,
      "signudoc-hosted-agent-reviewer",
      keyPurpose,
      32,
    ),
  );
const keyBinding = (
  authority: HostedJobAuthority,
  row: Assignment,
  publicKey: string,
) =>
  canonicalJson([
    authority.origin,
    authority.workspaceId,
    authority.organizationId,
    authority.ownerWalletId,
    row.jobId,
    row.buyerGrantId,
    row.reviewerGrantId,
    publicKey,
  ]);
const signer = (publicKey: string) => ({
  keyCustody: "signudoc_delegated_reviewer" as const,
  publicKey,
});

async function requireGrant(
  db: DbExecutor,
  context: TenantContext,
  authority: HostedJobAuthority,
  scope: HostedJobScope,
) {
  if (
    workspaceNetwork(context.transport.bases) !== "sandbox" ||
    !uuid.safeParse(authority.grantId).success
  )
    throw unavailable();
  const [grant] = await readHostedJobGrants(db, context, authority, {
    scope,
    grantId: authority.grantId,
    lock: true,
  });
  if (!grant) throw unavailable();
  return grant;
}

async function requireFlowGrant(
  db: DbExecutor,
  context: TenantContext,
  authority: HostedReviewFlowAuthority,
  role: HostedReviewFlowRole,
  lock = false,
) {
  if (
    workspaceNetwork(context.transport.bases) !== "sandbox" ||
    authority.role !== role ||
    !uuid.safeParse(authority.flowId).success ||
    !uuid.safeParse(authority.grantId).success
  )
    throw unavailable();
  const [grant] = await readHostedReviewFlowGrants(
    db,
    context,
    authority,
    authority.flowId,
    {
      scope: role === "buyer" ? "jobs:flow-buyer" : "jobs:flow-reviewer",
      grantId: authority.grantId,
      lock,
    },
  );
  if (!grant || grant.expiresAt <= context.now()) throw unavailable();
  return grant;
}

async function readFlowAssignment(
  db: DbExecutor,
  authority: HostedReviewFlowAuthority,
  lock = false,
) {
  const row = await queryOne<
    Assignment & {
      publicKey: string;
      status: JobStatus;
      version: number;
      latestDeliveryId: string | null;
      revoked: boolean;
    }
  >(
    db,
    `select a.job_id as "jobId", a.buyer_grant_id as "buyerGrantId",
       a.reviewer_grant_id as "reviewerGrantId", j.hosted_reviewer_key as "publicKey",
       j.status, j.version, j.latest_delivery_id as "latestDeliveryId", j.workflow_review_revoked as revoked
     from public.hosted_agent_review_assignments a
     join public.private_agent_jobs j on j.job_id = a.job_id and j.workspace_id = $2
     where a.job_id = $1
     ${lock ? "for no key update of j" : ""}`,
    [authority.flowId, authority.workspaceId],
  );
  if (
    row &&
    (row.revoked ||
      !row.publicKey ||
      authority.grantId !==
        (authority.role === "buyer" ? row.buyerGrantId : row.reviewerGrantId))
  )
    throw unavailable();
  return row;
}

export function dispatchHostedReviewFlow(
  context: TenantContext,
  buyer: HostedReviewFlowAuthority,
  brief: Omit<HostedJobDraft, "jobId" | "sourceJobId" | "requiredSellerKey">,
) {
  return withTransaction(async (db) => {
    const dispatch = await requireFlowGrant(db, context, buyer, "buyer", true);
    const reviewers = await readHostedReviewFlowGrants(
      db,
      context,
      buyer,
      buyer.flowId,
      {
        scope: "jobs:flow-reviewer",
        lock: true,
      },
    );
    const reviewer = reviewers[0];
    if (reviewers.length > 1 || reviewer?.id === buyer.grantId)
      throw conflict(
        "This review needs exactly one approved reviewer connection.",
      );
    if (!reviewer || reviewer.expiresAt <= context.now())
      return {
        status: "awaiting_reviewer_connection" as const,
        jobId: buyer.flowId,
      };
    if (
      deliveryDatePassed(brief.deadline, context.now()) &&
      !(await readFlowAssignment(db, buyer))
    )
      throw invalid("Choose today or a future delivery date.");
    const { jobId, roomVersion, signer } = await reserveAssignment(
      db,
      context,
      buyer,
      dispatch.expiresAt,
      reviewer,
      { ...brief, jobId: buyer.flowId },
    );
    return { status: "dispatched" as const, jobId, roomVersion, signer };
  }, context.database);
}

/** Creates the room and its single assignment atomically. A retry keeps the original key. */
export function createHostedReviewerJob(
  context: TenantContext,
  buyer: HostedJobAuthority,
  { job, reviewerGrantId }: { job: HostedJobDraft; reviewerGrantId: string },
) {
  if (
    !uuid.safeParse(reviewerGrantId).success ||
    !uuid.safeParse(job.jobId).success
  )
    throw invalid("Use valid job and reviewer connection references.");
  if (!job.workflow)
    throw invalid("Choose a structured workflow for your reviewer.");
  return withTransaction(async (db) => {
    const dispatch = await requireGrant(db, context, buyer, "jobs:dispatch");
    const reviewer = await requireGrant(
      db,
      context,
      { ...buyer, grantId: reviewerGrantId },
      "jobs:review",
    );
    return reserveAssignment(
      db,
      context,
      buyer,
      dispatch.expiresAt,
      reviewer,
      job,
    );
  }, context.database);
}

async function reserveAssignment(
  db: DbExecutor,
  context: TenantContext,
  buyer: HostedJobAuthority,
  buyerExpiresAt: number,
  reviewer: { id: string; name: string; expiresAt: number },
  job: HostedJobDraft,
) {
  const reviewerGrantId = reviewer.id;
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const reserved = await reserveHostedPrivateJob(
    context,
    db,
    {
      ...job,
      workspaceId: buyer.workspaceId,
      sellerName: reviewer.name,
      sellerEmail: "reviewer@signudoc.invalid",
      pricing: "unpaid",
    },
    pair.publicKey,
  );
  // A concurrent issue can hold the room lock until a short grant expires.
  if (Math.min(buyerExpiresAt, reviewer.expiresAt) <= context.now())
    throw unavailable();
  const stored = await queryOne<Assignment>(
    db,
    `select job_id as "jobId", buyer_grant_id as "buyerGrantId",
      reviewer_grant_id as "reviewerGrantId"
      from public.hosted_agent_review_assignments where job_id = $1`,
    [job.jobId],
  );
  if (
    stored &&
    (stored.buyerGrantId !== buyer.grantId ||
      stored.reviewerGrantId !== reviewerGrantId)
  )
    throw conflict(
      "This private job is already assigned to a different connection.",
    );

  if (!stored) {
    if (reserved.publicKey !== pair.publicKey) throw unavailable();
    const row = {
      jobId: job.jobId,
      buyerGrantId: buyer.grantId,
      reviewerGrantId,
    };
    await db.query(
      `insert into public.hosted_agent_review_assignments
      (job_id,buyer_grant_id,reviewer_grant_id,seal_key_id,sealed_signing_key,assigned_at)
      values ($1,$2,$3,$4,$5,$6)`,
      [
        row.jobId,
        row.buyerGrantId,
        row.reviewerGrantId,
        context.key.keyId,
        sealJson(
          sealKey(context),
          pair.privateKey,
          keyBinding(buyer, row, pair.publicKey),
          keyPurpose,
        ),
        context.now(),
      ],
    );
  }
  return {
    jobId: job.jobId,
    reviewerGrantId,
    roomVersion: reserved.roomVersion,
    signer: signer(reserved.publicKey),
  };
}

export function listHostedReviewerJobs(
  context: TenantContext,
  reviewer: HostedJobAuthority,
  { limit, offset }: { limit: number; offset: number },
) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > 1_000_000
  )
    throw invalid("Use a limit from 1 to 100 and a valid offset.");
  return withTransaction(async (db) => {
    await requireGrant(db, context, reviewer, "jobs:review");
    const rows = await queryMany<{
      jobId: string;
      title: string;
      status: JobStatus;
      claimed: boolean;
      roomVersion: number;
      deadline: string;
    }>(
      db,
      `select j.job_id as "jobId", j.brief->>'title' as title, j.status, j.version as "roomVersion",
        j.seller_key is not null as claimed, j.brief->>'deadline' as deadline
        from public.hosted_agent_review_assignments a
        join public.private_agent_jobs j on j.job_id = a.job_id
        where a.reviewer_grant_id = $1 and j.workspace_id = $2
          and j.hosted_reviewer_key is not null and not j.workflow_review_revoked
        order by a.assigned_at desc, a.job_id limit $3 offset $4`,
      [reviewer.grantId, reviewer.workspaceId, limit + 1, offset],
    );
    return {
      jobs: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }, context.database);
}

async function withReviewer<T>(
  context: TenantContext,
  reviewer: HostedJobAuthority | HostedReviewFlowAuthority,
  jobId: string,
  run: (
    call: (
      operation: "read" | "open" | "deliver",
      requestId: string,
      expectedVersion: number | null,
      body?: SellerRequest["body"],
    ) => Promise<JobRoom>,
    publicKey: string,
  ) => Promise<T>,
): Promise<T> {
  const paired = "flowId" in reviewer;
  if (!uuid.safeParse(jobId).success || (paired && jobId !== reviewer.flowId))
    throw unavailable();
  return withTransaction(async (db) => {
    const grant = paired
      ? await requireFlowGrant(db, context, reviewer, "reviewer", true)
      : await requireGrant(db, context, reviewer, "jobs:review");
    const row = await queryOne<SigningAssignment>(
      db,
      `select a.job_id as "jobId", a.buyer_grant_id as "buyerGrantId", a.reviewer_grant_id as "reviewerGrantId",
        a.seal_key_id as "sealKeyId", a.sealed_signing_key as "sealedSigningKey",
        j.hosted_reviewer_key as "publicKey"
        from public.hosted_agent_review_assignments a
        join public.private_agent_jobs j on j.job_id = a.job_id
        where a.job_id = $1 and a.reviewer_grant_id = $2 and j.workspace_id = $3
          and j.hosted_reviewer_key is not null and not j.workflow_review_revoked
        for update of j`,
      [jobId, reviewer.grantId, reviewer.workspaceId],
    );
    if (
      !row ||
      row.sealKeyId !== context.key.keyId ||
      grant.expiresAt <= context.now()
    )
      throw unavailable();
    const privateKey = openJson(
      sealKey(context),
      row.sealedSigningKey,
      keyBinding(reviewer, row, row.publicKey),
      keyPurpose,
    );
    if (typeof privateKey !== "string") throw unavailable();

    return run((operation, requestId, expectedVersion, body = {}) => {
      if (paired && grant.expiresAt <= context.now()) throw unavailable();
      const data: Omit<SellerRequest, "signature"> = {
        protocol: privateJobProtocol,
        jobId,
        operation,
        requestId,
        expectedVersion,
        publicKey: row.publicKey,
        issuedAt: context.now(),
        body,
      };
      const signature = sign(
        null,
        Buffer.from(canonicalJson(data)),
        privateKey,
      ).toString("base64");
      return sellerHostedPrivateJob(context, db, reviewer.workspaceId, {
        ...data,
        signature,
      });
    }, row.publicKey);
  }, context.database);
}

function reviewerView(room: JobRoom, publicKey: string) {
  const {
    requesterName,
    title,
    request,
    deliverable,
    criteria,
    deadline,
    workflow,
  } = room.brief;
  const correction =
    room.status === "correction_requested"
      ? room.events.findLast((event) => event.kind === "request_correction")
      : undefined;
  return {
    jobId: room.jobId,
    brief: {
      requesterName,
      title,
      request,
      deliverable,
      criteria,
      deadline,
      workflow,
    },
    status: room.status,
    roomVersion: room.version,
    claimed: room.sellerConnected,
    latestDeliveryId: room.latestDeliveryId,
    ...(correction
      ? {
          correction: {
            requestId: correction.requestId,
            text: correction.body.text,
          },
        }
      : {}),
    signer: signer(publicKey),
  };
}

export async function readHostedReviewFlow(
  context: TenantContext,
  authority: HostedReviewFlowAuthority,
) {
  const db = context.database;
  await requireFlowGrant(db, context, authority, authority.role);
  const assignment = await readFlowAssignment(db, authority);
  if (!assignment)
    return { status: "awaiting_dispatch" as const, jobId: authority.flowId };
  const room = await readPrivateJob(
    context,
    authority.workspaceId,
    authority.flowId,
  );
  if (room.workflowReviewRevoked) throw unavailable();
  await requireFlowGrant(db, context, authority, authority.role);
  return reviewerView(room, assignment.publicKey);
}

async function exactFlowDelivery(
  db: DbExecutor,
  context: TenantContext,
  buyer: HostedReviewFlowAuthority,
  deliveryId: string,
  lock: boolean,
  includeWorkflowOutputs = false,
) {
  const grant = await requireFlowGrant(db, context, buyer, "buyer", lock);
  const assignment = await readFlowAssignment(db, buyer, lock);
  if (!assignment || assignment.latestDeliveryId !== deliveryId)
    throw conflict("Select the current delivery from this review job.");
  const delivery = await verifyBuyerDelivery(
    context,
    buyer.workspaceId,
    buyer.flowId,
    deliveryId,
    {
      db,
      includeWorkflowOutputs,
    },
  );
  if (
    !delivery.signer ||
    delivery.signer.publicKey !== assignment.publicKey ||
    delivery.roomVersion !== assignment.version ||
    delivery.workflowChecks === null
  )
    throw conflict(
      "The current file does not match this review's signed delivery.",
    );
  if (grant.expiresAt <= context.now()) throw unavailable();
  if (!lock) await requireFlowGrant(db, context, buyer, "buyer");
  return delivery;
}

export function verifyHostedReviewFlowDelivery(
  context: TenantContext,
  buyer: HostedReviewFlowAuthority,
  deliveryId: string,
) {
  return exactFlowDelivery(
    context.database,
    context,
    buyer,
    deliveryId,
    false,
    true,
  );
}

export async function acceptHostedReviewFlowDelivery(
  context: TenantContext,
  presence: SenderPresence,
  buyer: HostedReviewFlowAuthority,
  {
    requestId,
    expectedVersion,
    deliveryId,
    sha256,
  }: {
    requestId: string;
    expectedVersion: number;
    deliveryId: string;
    sha256: string;
  },
) {
  const { workspace } = presence;
  await requireFlowGrant(context.database, context, buyer, "buyer");
  const room = await buyerPrivateJob(
    context,
    workspace.id,
    buyer.flowId,
    {
      operation: "accept_delivery",
      requestId,
      expectedVersion,
      body: reviewBody.parse({ deliveryId, sha256 }),
    },
    async () => ({
      workspaceName: await verifiedPrivateRequester(presence),
      organizationId: workspace.organizationId,
      ownerWalletId: workspace.walletId,
    }),
    async (db) => {
      const delivery = await exactFlowDelivery(
        db,
        context,
        buyer,
        deliveryId,
        true,
      );
      if (delivery.sha256 !== sha256)
        throw conflict(
          "The accepted hash must match this exact signed delivery.",
        );
    },
  );
  return {
    jobId: room.jobId,
    roomVersion: room.version,
    status: room.status,
    deliveryId,
    sha256,
    requestId,
  };
}

export async function verifyHostedReviewFlowReceipt(
  context: TenantContext,
  workspace: SenderPresence["workspace"],
  authority: HostedReviewFlowAuthority,
) {
  const db = context.database;
  await requireFlowGrant(db, context, authority, authority.role);
  if (!(await readFlowAssignment(db, authority))) throw unavailable();
  const receipt = await verifyHostedReviewerReceipt(
    context,
    workspace,
    authority.flowId,
  );
  await requireFlowGrant(db, context, authority, authority.role);
  return receipt;
}

export async function recordHostedReviewFlowReceipt(
  context: TenantContext,
  presence: SenderPresence,
  buyer: HostedReviewFlowAuthority,
  signal?: AbortSignal,
) {
  await requireFlowGrant(context.database, context, buyer, "buyer");
  const verify = () =>
    verifyHostedReviewFlowReceipt(context, presence.workspace, buyer);
  let current = await verify();
  if (current.verified || signal?.aborted) return current;
  if (current.status !== "readback_pending") {
    let providerUnavailable: TenantError | undefined;
    try {
      await recordWorkflowAcceptance(
        { context, presence, body: {}, preserveSubmittedMint: true },
        buyer.flowId,
        (run) =>
          withTransaction(async (db) => {
            const grant = await requireFlowGrant(
              db,
              context,
              buyer,
              "buyer",
              true,
            );
            const assignment = await readFlowAssignment(db, buyer, true);
            if (
              assignment?.status !== "accepted" ||
              grant.expiresAt <= context.now()
            )
              throw unavailable();
            // Leave room for a Dual write to finish under its own timeout.
            if (signal?.aborted || !hasTenantWorkTime(context, 20_000))
              throw new TenantError(
                "dual_uncertain",
                "This call ended before publication could continue. Read the same receipt to check its status.",
                503,
              );
            return run(db);
          }, context.database),
      );
    } catch (error) {
      if (
        !(error instanceof TenantError) ||
        (error.code !== "dual_uncertain" && error.code !== "dual_unavailable")
      )
        throw error;
      if (error.code === "dual_unavailable") providerUnavailable = error;
    }
    current = await verify();
    if (current.status === "not_published" && providerUnavailable)
      throw providerUnavailable;
  }

  for (const delay of context.settleDelaysMs) {
    if (
      current.verified ||
      current.status === "not_published" ||
      signal?.aborted ||
      !hasTenantWorkTime(context, delay)
    )
      break;
    await context.sleep(delay);
    if (signal?.aborted || !hasTenantWorkTime(context)) break;
    if (current.status === "publication_pending") {
      await requireFlowGrant(context.database, context, buyer, "buyer");
      try {
        // The lock is held only for this read and journal checkpoint.
        if (!(await reconcileWorkflowMint(context, presence, buyer.flowId)))
          break;
      } catch (error) {
        if (
          error instanceof TenantError &&
          (error.code === "dual_uncertain" || error.code === "dual_unavailable")
        )
          continue;
        throw error;
      }
    }
    current = await verify();
  }
  await requireFlowGrant(context.database, context, buyer, "buyer");
  return current;
}

export function readHostedReviewerJob(
  context: TenantContext,
  reviewer: HostedJobAuthority,
  jobId: string,
) {
  return withReviewer(context, reviewer, jobId, async (call, publicKey) =>
    reviewerView(await call("read", randomUUID(), null), publicKey),
  );
}

export function claimHostedReviewerJob(
  context: TenantContext,
  reviewer: HostedJobAuthority | HostedReviewFlowAuthority,
  { jobId, requestId }: { jobId: string; requestId: string },
) {
  return withReviewer(context, reviewer, jobId, async (call, publicKey) =>
    reviewerView(await call("open", requestId, null), publicKey),
  );
}

export function submitHostedReviewerDelivery(
  context: TenantContext,
  reviewer: HostedJobAuthority | HostedReviewFlowAuthority,
  {
    jobId,
    requestId,
    expectedVersion,
    outputs,
  }: {
    jobId: string;
    requestId: string;
    expectedVersion: number;
    outputs: Record<string, WorkflowScalar>;
  },
) {
  return withReviewer(context, reviewer, jobId, async (call, publicKey) => {
    const current = await call("read", randomUUID(), null);
    if (!current.sellerConnected || !current.brief.workflow)
      throw conflict(
        "Claim this review before submitting the workflow output.",
      );
    const workflow = current.brief.workflow;
    const envelope = {
      workflowSha256: await workflowSha256(workflow),
      outputs,
    };
    try {
      envelope.outputs = await validateWorkflowOutput(workflow, envelope);
    } catch (error) {
      throw invalid(
        error instanceof Error ? error.message : "Check the workflow output.",
      );
    }
    const bytes = Buffer.from(canonicalJson(envelope));
    const filename = "workflow-output.json";
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const room = await call("deliver", requestId, expectedVersion, {
      filename,
      sha256,
      contentBase64: bytes.toString("base64"),
    });
    const delivered = room.events.find(
      (event) => event.requestId === requestId && event.kind === "deliver",
    );
    if (!delivered)
      throw conflict("The signed delivery event could not be reconciled.");
    return {
      ...reviewerView(room, publicKey),
      delivery: {
        deliveryId: delivered.requestId,
        filename,
        sha256,
        size: bytes.length,
        eventVersion: delivered.version,
      },
    };
  });
}
