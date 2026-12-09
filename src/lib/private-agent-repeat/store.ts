import { randomUUID } from "node:crypto";
import { withTransaction, type DbExecutor } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  privateBrief,
  quoteBody,
  uuid,
  type PrivateBrief,
  type Quote,
} from "../private-agent-room/protocol.ts";
import { createPrivateJob } from "../private-agent-room/store.ts";
import type { RepeatApproval, RepeatRequest, RepeatView } from "./protocol.ts";

export type RepeatOwner = {
  workspaceId: string;
  walletId: string;
  role: "owner" | "member";
};

function checkOwner(owner: RepeatOwner) {
  if (owner.role !== "owner" || !owner.walletId) {
    throw new TenantError(
      "forbidden",
      "Only the workspace owner can manage repeat-order approvals.",
      403,
    );
  }
}

function checkSourceId(id: string) {
  if (!uuid.safeParse(id).success)
    throw new TenantError("not_found", "Job not found in this workspace.", 404);
}

type AcceptedSource = {
  jobId: string;
  brief: PrivateBrief;
  sellerKey: string;
  quoteId: string;
  deliveryId: string;
  quote: Quote;
};

async function acceptedSource(
  db: DbExecutor,
  owner: RepeatOwner,
  id: string,
  lock = false,
): Promise<AcceptedSource> {
  const result = await db.query<AcceptedSource>(
    `select j.job_id as "jobId", j.brief, j.seller_key as "sellerKey", j.latest_quote_id as "quoteId",
            j.latest_delivery_id as "deliveryId", q.body as quote
       from private_agent_jobs j
       join dual_workspaces w on w.id = j.workspace_id
       join private_agent_job_events q on q.job_id = j.job_id and q.request_id = j.latest_quote_id
       join private_agent_job_events d on d.job_id = j.job_id and d.request_id = j.latest_delivery_id
      where j.job_id = $1 and j.workspace_id = $2 and w.wallet_id = $3 and w.status = 'active'
        and j.status = 'accepted' and j.seller_key is not null
        and q.kind = 'quote' and q.actor = 'seller' and q.seller_proof->>'publicKey' = j.seller_key
        and d.kind = 'deliver' and d.actor = 'seller' and d.seller_proof->>'publicKey' = j.seller_key
        and exists (select 1 from private_agent_job_events e where e.job_id = j.job_id
          and e.kind = 'accept_quote' and e.actor in ('buyer', 'policy') and e.body->>'quoteId' = q.request_id::text)
        and exists (select 1 from private_agent_job_events e where e.job_id = j.job_id
          and e.kind = 'accept_delivery' and e.actor = 'buyer' and e.body->>'deliveryId' = d.request_id::text
          and e.body->>'organizationId' = w.organization_id and e.body->>'ownerWalletId' = w.wallet_id
          and e.body->>'sha256' = d.body->>'sha256')` +
      (lock ? " for share of j, w" : ""),
    [id, owner.workspaceId, owner.walletId],
  );
  const source = result.rows[0];
  if (!source)
    throw new TenantError(
      "not_found",
      "Choose a job with an accepted delivery in this workspace.",
      404,
    );
  if (
    !privateBrief.safeParse(source.brief).success ||
    !quoteBody.safeParse(source.quote).success
  ) {
    throw new TenantError(
      "mismatch",
      "The accepted brief or quote could not be confirmed.",
      409,
    );
  }
  return source;
}

type StoredApproval = Omit<
  RepeatApproval,
  "deadline" | "expiresAt" | "createdAt"
> & {
  deadline: Date;
  expiresAt: Date;
  createdAt: Date;
  sourceQuoteId: string;
  sourceDeliveryId: string;
  sourceJobId: string;
};
const approvalsSql = `
  select a.id, a.request_id as "requestId", a.source_job_id as "sourceJobId",
         a.source_quote_id as "sourceQuoteId", a.source_delivery_id as "sourceDeliveryId",
         a.repeat_job_id as "jobId", a.cap_minor as "capMinor", a.committed_minor as "committedMinor",
         a.deadline, a.expires_at as "expiresAt", a.created_at as "createdAt",
         case when a.consumed_at is not null then 'used' when a.revoked_at is not null then 'revoked'
              when j.status in ('working','delivered','correction_requested','accepted') then 'buyer_accepted'
              when a.expires_at <= clock_timestamp() then 'expired'
              when a.deadline <= clock_timestamp() then 'deadline_passed'
              when j.status = 'quoted' then 'review' else 'waiting' end as state
    from private_agent_repeat_approvals a join private_agent_jobs j on j.job_id = a.repeat_job_id
`;

function publicApproval(row: StoredApproval): RepeatApproval {
  return {
    id: row.id,
    requestId: row.requestId,
    jobId: row.jobId,
    capMinor: row.capMinor,
    committedMinor: row.committedMinor,
    state: row.state,
    deadline: row.deadline.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function readRepeatOrders(
  db: DbExecutor,
  owner: RepeatOwner,
  sourceId: string,
): Promise<Omit<RepeatView, "paymentApprover">> {
  checkOwner(owner);
  checkSourceId(sourceId);
  const s = await acceptedSource(db, owner, sourceId);
  const approvals = await db.query<StoredApproval>(
    approvalsSql +
      " where a.workspace_id = $1 and a.source_job_id = $2 order by a.created_at desc",
    [owner.workspaceId, sourceId],
  );
  const {
    title,
    request,
    deliverable,
    criteria,
    sellerName,
    sellerEmail,
    pricing,
  } = s.brief;
  return {
    source: {
      jobId: sourceId,
      quoteId: s.quoteId,
      deliveryId: s.deliveryId,
      quote: s.quote,
      brief: {
        title,
        request,
        deliverable,
        criteria,
        sellerName,
        sellerEmail,
        pricing,
      },
    },
    approvals: approvals.rows.map(publicApproval),
  };
}

export async function approveRepeatOrder(
  context: TenantContext,
  owner: RepeatOwner,
  sourceId: string,
  input: RepeatRequest,
): Promise<string> {
  checkOwner(owner);
  checkSourceId(sourceId);
  return withTransaction(async (tx) => {
    // The idempotency key is scoped to the workspace. A retried request finds
    // the original authority and room even after its deadline or revocation.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
      JSON.stringify([owner.workspaceId, input.requestId]),
    ]);
    const source = await acceptedSource(tx, owner, sourceId, true);
    const prior = (
      await tx.query<StoredApproval>(
        approvalsSql + " where a.workspace_id = $1 and a.request_id = $2",
        [owner.workspaceId, input.requestId],
      )
    ).rows[0];
    if (prior) {
      if (
        prior.sourceJobId !== sourceId ||
        prior.sourceQuoteId !== input.sourceQuoteId ||
        prior.sourceDeliveryId !== input.sourceDeliveryId ||
        prior.capMinor !== input.capMinor ||
        prior.expiresAt.toISOString() !== input.expiresAt ||
        prior.deadline.toISOString() !== input.deadline
      ) {
        throw new TenantError(
          "conflict",
          "This approval request was already used with different terms.",
          409,
        );
      }
      return prior.jobId;
    }
    if (
      source.quoteId !== input.sourceQuoteId ||
      source.deliveryId !== input.sourceDeliveryId
    ) {
      throw new TenantError(
        "conflict",
        "The accepted job has changed. Reopen it before approving another order.",
        409,
      );
    }
    if ((source.brief.pricing === "unpaid") !== (input.capMinor === 0)) {
      throw new TenantError(
        "invalid_request",
        "Use a positive AUD limit for paid work and A$0 for unpaid work.",
        400,
      );
    }
    const now = context.now();
    if (
      Date.parse(input.deadline) <= now ||
      Date.parse(input.expiresAt) <= now
    ) {
      throw new TenantError(
        "invalid_request",
        "Choose a future delivery deadline and approval expiry.",
        400,
      );
    }
    const jobId = randomUUID();
    await createPrivateJob(
      context,
      {
        ...source.brief,
        jobId,
        workspaceId: owner.workspaceId,
        deadline: input.deadline,
        sourceJobId: sourceId,
        requiredSellerKey: source.sellerKey,
      },
      tx,
    );
    const saved = await tx.query(
      `insert into private_agent_repeat_approvals
        (id, workspace_id, request_id, source_job_id, source_quote_id, source_delivery_id, repeat_job_id,
         owner_wallet_id, seller_key, approved_brief, approved_terms, cap_minor, currency, deadline, expires_at)
       select $1, $2, $3, $4, $5, $6, j.job_id, $8, $9, j.brief, $10, $11, 'AUD', $12, $13
       from private_agent_jobs j where j.job_id = $7 and j.workspace_id = $2`,
      [
        randomUUID(),
        owner.workspaceId,
        input.requestId,
        sourceId,
        source.quoteId,
        source.deliveryId,
        jobId,
        owner.walletId,
        source.sellerKey,
        source.quote.terms,
        input.capMinor,
        input.deadline,
        input.expiresAt,
      ],
    );
    if (saved.rowCount !== 1)
      throw new TenantError(
        "mismatch",
        "The new job could not be bound to the approval.",
        409,
      );
    return jobId;
  }, context.database);
}

export async function revokeRepeatOrder(
  db: DbExecutor,
  owner: RepeatOwner,
  sourceId: string,
  approvalId: string,
) {
  checkOwner(owner);
  checkSourceId(sourceId);
  const result = await db.query(
    `update private_agent_repeat_approvals a set revoked_at = coalesce(a.revoked_at, clock_timestamp())
      from dual_workspaces w where w.id = a.workspace_id and w.wallet_id = $3 and w.status = 'active'
        and a.workspace_id = $1 and a.source_job_id = $2 and a.id = $4 and a.consumed_at is null
      returning true as revoked`,
    [owner.workspaceId, sourceId, owner.walletId, approvalId],
  );
  if (result.rowCount) return;
  const matching = await db.query(
    `select 1 from private_agent_repeat_approvals a join dual_workspaces w on w.id = a.workspace_id
      where a.workspace_id = $1 and a.source_job_id = $2 and w.wallet_id = $3 and w.status = 'active'
        and a.id = $4 and a.consumed_at is not null`,
    [owner.workspaceId, sourceId, owner.walletId, approvalId],
  );
  if (matching.rowCount)
    throw new TenantError(
      "conflict",
      "The quote was already accepted under this approval.",
      409,
    );
  throw new TenantError(
    "not_found",
    "Approval not found in this workspace.",
    404,
  );
}
