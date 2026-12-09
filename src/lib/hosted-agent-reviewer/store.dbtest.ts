import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  validateWorkflowDeclaration,
  workflowSha256,
} from "../agent-workflows/definition.ts";
import { afterStatement, openTestDatabase } from "../db/test-database.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { privateJobProtocol } from "../private-agent-room/protocol.ts";
import {
  buyerPrivateJob,
  createPrivateJob,
  previewPrivateJob,
  readBuyerFile,
  readPrivateJob,
  sellerPrivateJob,
  verifyBuyerDelivery,
} from "../private-agent-room/store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  claimHostedReviewerJob,
  createHostedReviewerJob,
  listHostedReviewerJobs,
  readHostedReviewerJob,
  submitHostedReviewerDelivery,
  type HostedJobAuthority,
} from "./store.ts";

const origin = "https://sandbox.example.test";
const nowhere = "http://127.0.0.1:1";
const billing = validateWorkflowDeclaration({
  definition: {
    id: "check-invoice",
    title: "Check invoice",
    version: 1,
    inputs: [{ name: "total", type: "number" }],
    outputs: [
      { name: "checked_total", type: "number" },
      { name: "note", type: "string" },
    ],
    assertions: [
      { kind: "equals_input", input: "total", output: "checked_total" },
    ],
  },
  inputs: { total: 2500 },
});
const draft = (jobId = randomUUID()) => ({
  jobId,
  requesterName: "Buyer fixture",
  title: "Check the supplied invoice",
  request: "Compare and explain the total.",
  deliverable: "Structured finding",
  criteria: ["The checked total agrees with the input."],
  deadline: "2035-01-01",
  workflow: billing,
});
const denied = (status: number) => (error: unknown) =>
  error instanceof TenantError && error.status === status;

test("hosted reviewer assignment issues one room, binds the exact grant and signs the existing buyer delivery", async (t) => {
  const database = await openTestDatabase();
  const workspaces: string[] = [];
  t.after(async () => {
    try {
      await database.query(
        "delete from public.dual_workspaces where id = any($1::text[])",
        [workspaces],
      );
    } finally {
      await database.end();
    }
  });
  let now = Date.now();
  const context = tenantContextFrom(
    {
      bases: { identity: nowhere, sandbox: nowhere },
      consoleUrlTemplate: nowhere,
      fqdnSuffix: "private.test",
      key: randomBytes(32),
      keyId: "test",
      secureCookies: false,
      standIn: true,
    },
    { database, now: () => now },
  );

  async function workspace() {
    const workspaceId = randomUUID();
    const organizationId = randomBytes(12).toString("hex");
    const ownerWalletId = randomUUID();
    const sessionId = randomBytes(32).toString("hex");
    await database.query(
      `insert into public.dual_workspaces
      (id,wallet_id,organization_id,organization_name,fqdn,status,created_at,updated_at)
      values ($1,$2,$3,'Owner',$4,'active',$5,$5)`,
      [workspaceId, ownerWalletId, organizationId, workspaceId + ".test", now],
    );
    workspaces.push(workspaceId);
    await database.query(
      `insert into public.dual_workspace_sessions
      (id,stage,role,wallet_id,workspace_id,sealed,key_id,access_org_id,created_at,last_seen_at,expires_at)
      values ($1,'active','owner',$2,$3,$4,'test',$5,$6,$6,$7)`,
      [
        sessionId,
        ownerWalletId,
        workspaceId,
        Buffer.alloc(16),
        organizationId,
        now,
        now + 3_600_000,
      ],
    );
    return async function grant(
      scope: "jobs:dispatch" | "jobs:review",
      expiresIn = 3_600_000,
    ) {
      const grantId = randomUUID();
      await database.query(
        `insert into public.dual_workspace_mcp_grants
        (id,token_hash,session_id,workspace_id,owner_wallet_id,organization_id,origin,network,name,scopes,created_at,expires_at,audience_path)
        values ($1,$2,$3,$4,$5,$6,$7,'sandbox','Fixture connection',$8,$9,$10,'/api/mcp/connect')`,
        [
          grantId,
          randomBytes(32).toString("hex"),
          sessionId,
          workspaceId,
          ownerWalletId,
          organizationId,
          origin,
          ["workspace:read", scope],
          now,
          now + expiresIn,
        ],
      );
      return {
        grantId,
        workspaceId,
        organizationId,
        ownerWalletId,
        origin,
      } satisfies HostedJobAuthority;
    };
  }
  const grant = await workspace();
  const buyer = await grant("jobs:dispatch");
  const reviewer = await grant("jobs:review");
  const unassigned = await grant("jobs:review");
  const alternateBuyer = await grant("jobs:dispatch");
  const otherGrant = await workspace();
  const otherReviewer = await otherGrant("jobs:review");
  const job = draft();
  const { jobId } = job;
  const issue = (actor = buyer, reviewerGrantId = reviewer.grantId) =>
    createHostedReviewerJob(context, actor, { job, reviewerGrantId });
  await assert.rejects(issue(buyer, otherReviewer.grantId), denied(404));
  await assert.rejects(issue(reviewer, unassigned.grantId), denied(404));
  const issued = await issue();
  assert.deepEqual(await issue(), issued);
  await assert.rejects(issue(buyer, unassigned.grantId), denied(409));
  await assert.rejects(issue(alternateBuyer), denied(409));
  await assert.rejects(
    createHostedReviewerJob(context, buyer, {
      job: { ...job, request: "Replace the original brief" },
      reviewerGrantId: reviewer.grantId,
    }),
    denied(409),
  );
  assert.equal(issued.signer.keyCustody, "signudoc_delegated_reviewer");
  assert.equal(issued.roomVersion, 0);
  assert.doesNotMatch(JSON.stringify(issued), /invite|PRIVATE KEY|reviewer@/);

  const ordinary = {
    ...job,
    workspaceId: buyer.workspaceId,
    sellerName: "Fixture connection",
    sellerEmail: "reviewer@signudoc.invalid",
    pricing: "unpaid" as const,
  };
  await assert.rejects(createPrivateJob(context, ordinary), denied(409));
  const regularJob = await createPrivateJob(context, {
    ...ordinary,
    jobId: randomUUID(),
  });
  await assert.rejects(
    createHostedReviewerJob(context, buyer, {
      job: { ...job, jobId: regularJob.jobId },
      reviewerGrantId: reviewer.grantId,
    }),
    denied(409),
  );
  assert.equal(
    (await readPrivateJob(context, buyer.workspaceId, jobId)).invitationUrl,
    undefined,
  );
  await assert.rejects(
    previewPrivateJob(context, jobId, "A".repeat(43)),
    denied(404),
  );

  const list = await listHostedReviewerJobs(context, reviewer, {
    limit: 1,
    offset: 0,
  });
  assert.deepEqual(
    list.jobs.map((item) => item.jobId),
    [jobId],
  );
  assert.deepEqual(
    await listHostedReviewerJobs(context, unassigned, { limit: 1, offset: 0 }),
    { jobs: [], nextOffset: null },
  );
  await assert.rejects(
    listHostedReviewerJobs(context, buyer, { limit: 1, offset: 0 }),
    denied(404),
  );
  await assert.rejects(
    readHostedReviewerJob(context, otherReviewer, jobId),
    denied(404),
  );
  await assert.rejects(
    readHostedReviewerJob(context, unassigned, jobId),
    denied(404),
  );
  await assert.rejects(
    readHostedReviewerJob(
      context,
      { ...reviewer, origin: "https://elsewhere.example.test" },
      jobId,
    ),
    denied(404),
  );
  const read = await readHostedReviewerJob(context, reviewer, jobId);
  assert.equal(read.claimed, false);
  assert.equal(read.brief.title, job.title);
  assert.doesNotMatch(JSON.stringify(read), /invite|PRIVATE KEY|reviewer@/);

  const outputs = { checked_total: 2500, note: "Matches the brief." };
  const deliveryId = randomUUID();
  const submission = {
    jobId,
    requestId: deliveryId,
    expectedVersion: 1,
    outputs,
  };
  await assert.rejects(
    submitHostedReviewerDelivery(context, reviewer, submission),
    denied(409),
  );
  const claim = { jobId, requestId: randomUUID() };
  const claimed = await claimHostedReviewerJob(context, reviewer, claim);
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.roomVersion, 1);
  assert.deepEqual(claimed.signer, issued.signer);
  assert.deepEqual(
    await claimHostedReviewerJob(context, reviewer, claim),
    claimed,
  );
  await assert.rejects(
    claimHostedReviewerJob(context, unassigned, claim),
    denied(404),
  );
  await assert.rejects(
    submitHostedReviewerDelivery(context, reviewer, {
      ...submission,
      outputs: { ...outputs, checked_total: 1 },
    }),
    denied(400),
  );
  const delivered = await submitHostedReviewerDelivery(
    context,
    reviewer,
    submission,
  );
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.roomVersion, 2);
  assert.deepEqual(delivered.signer, issued.signer);
  assert.deepEqual(
    await submitHostedReviewerDelivery(context, reviewer, {
      ...submission,
      outputs: { note: outputs.note, checked_total: outputs.checked_total },
    }),
    delivered,
  );
  await assert.rejects(
    submitHostedReviewerDelivery(context, reviewer, {
      ...submission,
      outputs: { ...outputs, note: "Different bytes" },
    }),
    denied(409),
  );

  const room = await readPrivateJob(context, buyer.workspaceId, jobId);
  assert.deepEqual(
    room.events.map((event) => event.kind),
    ["open", "deliver"],
  );
  assert.equal(room.events[1].sellerProof?.publicKey, issued.signer.publicKey);
  const original = await readBuyerFile(
    context,
    buyer.workspaceId,
    jobId,
    deliveryId,
  );
  const pinned = room.brief.workflow;
  assert.ok(pinned);
  const exact = canonicalJson({
    workflowSha256: await workflowSha256(pinned),
    outputs,
  });
  assert.equal(Buffer.from(original.contentBase64, "base64").toString(), exact);
  const verified = await verifyBuyerDelivery(
    context,
    buyer.workspaceId,
    jobId,
    deliveryId,
  );
  assert.equal(verified.sha256, delivered.delivery.sha256);
  assert.deepEqual(verified.signer, issued.signer);
  assert.equal(verified.sellerSignature, "verified");

  // Even a replay of the exact signed request cannot enter through the public seller endpoint.
  const proof = room.events[1].sellerProof;
  assert.ok(proof);
  await assert.rejects(
    sellerPrivateJob(
      context,
      jobId,
      {
        ...proof,
        protocol: privateJobProtocol,
        jobId,
        operation: "deliver",
        requestId: deliveryId,
        body: {
          filename: original.filename,
          sha256: original.sha256,
          contentBase64: original.contentBase64,
        },
      },
      null,
    ),
    denied(404),
  );
  const buyerAuthority = async () => ({
    workspaceName: "Owner",
    organizationId: buyer.organizationId,
    ownerWalletId: buyer.ownerWalletId,
  });
  const accepted = await buyerPrivateJob(
    context,
    buyer.workspaceId,
    jobId,
    {
      operation: "accept_delivery",
      requestId: randomUUID(),
      expectedVersion: delivered.roomVersion,
      body: { deliveryId, sha256: verified.sha256 },
    },
    buyerAuthority,
  );
  assert.equal(
    accepted.receipt?.protocol,
    "signudoc.private-job.workflow-receipt.v1",
  );
  assert.equal(accepted.receipt?.delivery.sha256, delivered.delivery.sha256);

  const stopped = draft();
  await createHostedReviewerJob(context, buyer, {
    job: stopped,
    reviewerGrantId: reviewer.grantId,
  });
  await buyerPrivateJob(
    context,
    buyer.workspaceId,
    stopped.jobId,
    {
      operation: "revoke_review_authority",
      requestId: randomUUID(),
      expectedVersion: 0,
      body: {},
    },
    buyerAuthority,
  );
  await assert.rejects(
    claimHostedReviewerJob(context, reviewer, {
      jobId: stopped.jobId,
      requestId: randomUUID(),
    }),
    denied(404),
  );
  assert.deepEqual(
    (
      await listHostedReviewerJobs(context, reviewer, { limit: 10, offset: 0 })
    ).jobs.map((item) => item.jobId),
    [jobId],
  );

  const expiring = await grant("jobs:review", 1000);
  const short = draft();
  await createHostedReviewerJob(context, buyer, {
    job: short,
    reviewerGrantId: expiring.grantId,
  });
  const pausedClaim = {
    ...context,
    database: afterStatement(
      database,
      (sql) => sql.includes("for update of j"),
      async () => {
        now += 1001;
      },
    ),
  };
  await assert.rejects(
    claimHostedReviewerJob(pausedClaim, expiring, {
      jobId: short.jobId,
      requestId: randomUUID(),
    }),
    denied(404),
  );
  await assert.rejects(
    readHostedReviewerJob(context, expiring, short.jobId),
    denied(404),
  );
  assert.equal(
    (await readPrivateJob(context, buyer.workspaceId, short.jobId)).version,
    0,
  );
  await database.query(
    "update public.dual_workspace_mcp_grants set revoked_at=$2 where id=$1",
    [reviewer.grantId, now],
  );
  await assert.rejects(
    readHostedReviewerJob(context, reviewer, jobId),
    denied(404),
  );
  await assert.rejects(
    submitHostedReviewerDelivery(context, reviewer, submission),
    denied(404),
  );
  assert.equal(
    (await verifyBuyerDelivery(context, buyer.workspaceId, jobId, deliveryId))
      .sha256,
    verified.sha256,
  );

  const rolledBack = { job: draft(), reviewerGrantId: unassigned.grantId };
  const interruptedIssue = {
    ...context,
    database: afterStatement(
      database,
      (sql) =>
        sql.includes("insert into public.hosted_agent_review_assignments"),
      async () => {
        throw new Error("Fixture interruption before commit");
      },
    ),
  };
  await assert.rejects(
    createHostedReviewerJob(interruptedIssue, buyer, rolledBack),
    /Fixture interruption/,
  );
  await assert.rejects(
    readPrivateJob(context, buyer.workspaceId, rolledBack.job.jobId),
    denied(404),
  );
  assert.equal(
    (await createHostedReviewerJob(context, buyer, rolledBack)).jobId,
    rolledBack.job.jobId,
  );
});
