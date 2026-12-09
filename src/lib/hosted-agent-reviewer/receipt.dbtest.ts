import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  reserve,
  reservePrivateWorkflowSalt,
} from "../agent-pilot-dual/journal.ts";
import { validateWorkflowDeclaration } from "../agent-workflows/definition.ts";
import {
  acceptedWorkflowClaim,
  privateWorkflowNativeInput,
} from "../agent-workflows/native-proof.ts";
import { recordWorkflowAcceptance } from "../agent-workflows/record-acceptance.ts";
import { afterStatement, openTestDatabase } from "../db/test-database.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  tenantContextFrom,
  withTenantWorkDeadline,
} from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { buyerPrivateJob } from "../private-agent-room/store.ts";
import { verifyHostedReviewerReceipt } from "./receipt.ts";
import {
  acceptHostedReviewFlowDelivery,
  claimHostedReviewerJob,
  createHostedReviewerJob,
  dispatchHostedReviewFlow,
  readHostedReviewFlow,
  recordHostedReviewFlowReceipt,
  submitHostedReviewerDelivery,
  verifyHostedReviewFlowDelivery,
  verifyHostedReviewFlowReceipt,
  type HostedJobAuthority,
  type HostedReviewFlowAuthority,
} from "./store.ts";

const denied = (status: number) => (error: unknown) =>
  error instanceof TenantError && error.status === status;

test("an accepted hosted job verifies only its exact public receipt using fresh read-only evidence", async (t) => {
  const database = await openTestDatabase();
  const workspaceIds: string[] = [];
  t.after(async () => {
    try {
      await database.query(
        "delete from public.dual_agent_pilot_jobs where workspace_id=any($1::text[])",
        [workspaceIds],
      );
      await database.query(
        "delete from public.dual_workspaces where id=any($1::text[])",
        [workspaceIds],
      );
    } finally {
      await database.end();
    }
  });
  const now = Date.now;
  const sleep = async () => {};
  const standIn = new DualStandIn({ now });
  const key = deriveWorkspaceKey(
    "hosted-receipt-local-test-key-at-least-32-characters",
  );
  const transport = { bases: standIn.bases, fetch: standIn.fetch, sleep };
  const config = {
    bases: standIn.bases,
    consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
    fqdnSuffix: "signudoc.test",
    key: key.key,
    keyId: key.keyId,
    secureCookies: true,
    standIn: true,
  };
  const workspaceContext = { config, database, now, sleep, transport };
  const context = tenantContextFrom(config, {
    database,
    workspace: workspaceContext,
    transport,
    now,
    sleep,
    settleDelaysMs: [],
  });
  const email = `hosted-receipt-${randomUUID()}@example.test`;
  const organizationName = "Hosted receipt fixture";
  const setup = await startSignup(workspaceContext, null, {
    consent: true,
    email,
    organizationName,
  });
  const token = setup.session!.token;
  await confirmEmail(workspaceContext, token, {
    code: standIn.latestCode(email, "confirm"),
  });
  await createOrganization(workspaceContext, token, {
    confirm: true,
    organizationName,
  });
  const presence = await senderPresence(context, token);
  const workspace = presence.workspace;
  workspaceIds.push(workspace.id);
  const issuer = workspace.walletAddress;
  assert.ok(issuer);
  await claimFaucet(workspaceContext, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: workspace.organizationId,
  });

  const origin = "https://sandbox.example.test";
  async function grant(
    scope:
      | "jobs:dispatch"
      | "jobs:review"
      | "jobs:flow-buyer"
      | "jobs:flow-reviewer",
    flowId: string | null = null,
  ) {
    const grantId = randomUUID();
    await database.query(
      `insert into public.dual_workspace_mcp_grants
       (id,token_hash,session_id,workspace_id,owner_wallet_id,organization_id,origin,network,name,scopes,created_at,expires_at,audience_path,hosted_review_flow_id)
       values ($1,$2,$3,$4,$5,$6,$7,'sandbox','Fixture connection',$8,$9,$10,'/api/mcp/connect',$11)`,
      [
        grantId,
        randomBytes(32).toString("hex"),
        presence.session.row.id,
        workspace.id,
        workspace.walletId,
        workspace.organizationId,
        origin,
        flowId ? [scope] : ["workspace:read", scope],
        now(),
        now() + 60_000,
        flowId,
      ],
    );
    return {
      grantId,
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      ownerWalletId: workspace.walletId,
      origin,
    } satisfies HostedJobAuthority;
  }
  const buyer = await grant("jobs:dispatch");
  const reviewer = await grant("jobs:review");
  const jobId = randomUUID();
  const job = {
    jobId,
    requesterName: "Buyer fixture",
    title: "Confidential invoice review",
    request: "Check this amount and add a finding.",
    deliverable: "Structured finding",
    criteria: ["Check the stated amount."],
    deadline: "2099-01-01",
    workflow: validateWorkflowDeclaration({
      definition: {
        id: "check-invoice",
        title: "Confidential invoice review",
        version: 1,
        inputs: [{ name: "total", type: "number" }],
        outputs: [{ name: "note", type: "string" }],
        assertions: [],
      },
      inputs: { total: 2500 },
    }),
  };
  await createHostedReviewerJob(context, buyer, {
    job,
    reviewerGrantId: reviewer.grantId,
  });
  const readContext = {
    ...context,
    database: new Proxy(database, {
      get(target, property) {
        if (property === "query")
          return (statement: string, values: unknown[]) => {
            assert.match(statement, /^select\s/i);
            assert.doesNotMatch(
              statement,
              /\b(?:insert|update|delete|for\s+(?:share|no\s+key))\b/i,
            );
            return target.query(statement, values);
          };
        assert.notEqual(
          property,
          "connect",
          "The receipt path takes no database locks",
        );
        return Reflect.get(target, property);
      },
    }),
  };
  const verify = () =>
    verifyHostedReviewerReceipt(readContext, workspace, jobId);
  await assert.rejects(verify(), denied(404));
  await claimHostedReviewerJob(context, reviewer, {
    jobId,
    requestId: randomUUID(),
  });
  const deliveryId = randomUUID();
  const delivered = await submitHostedReviewerDelivery(context, reviewer, {
    jobId,
    requestId: deliveryId,
    expectedVersion: 1,
    outputs: { note: "The amount is under review." },
  });
  const acceptedRoom = await buyerPrivateJob(
    context,
    workspace.id,
    jobId,
    {
      operation: "accept_delivery",
      requestId: randomUUID(),
      expectedVersion: delivered.roomVersion,
      body: { deliveryId, sha256: delivered.delivery.sha256 },
    },
    async () => ({
      workspaceName: organizationName,
      organizationId: workspace.organizationId,
      ownerWalletId: workspace.walletId,
    }),
  );
  const claim = acceptedWorkflowClaim(acceptedRoom);
  const expected = {
    jobId,
    network: "Dual Sandbox",
    acceptance: claim.acceptance,
    delivery: { deliveryId, sha256: delivered.delivery.sha256 },
  };
  const beforePublication = standIn.requests.length;
  await assert.rejects(
    verifyHostedReviewerReceipt(
      readContext,
      { ...workspace, walletId: randomUUID() },
      jobId,
    ),
    denied(404),
  );
  await assert.rejects(
    verifyHostedReviewerReceipt(readContext, workspace, randomUUID()),
    denied(404),
  );
  await assert.rejects(
    verifyHostedReviewerReceipt(
      {
        ...readContext,
        transport: {
          ...transport,
          bases: { ...transport.bases, network: "mainnet" },
        },
      },
      workspace,
      jobId,
    ),
    denied(404),
  );
  assert.deepEqual(await verify(), {
    ...expected,
    status: "not_published",
    verified: false,
    receipt: null,
  });

  const salt = await reservePrivateWorkflowSalt(context, workspace.id, jobId);
  const input = privateWorkflowNativeInput(claim, issuer, salt);
  await reserve(
    database,
    {
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      owner: issuer,
    },
    input,
    now(),
  );
  assert.deepEqual(await verify(), {
    ...expected,
    status: "publication_pending",
    verified: false,
    receipt: null,
  });
  assert.equal(standIn.requests.length, beforePublication);

  const { proof } = await recordWorkflowAcceptance(
    { context, presence, body: {} },
    jobId,
  );
  assert.ok(proof && "salt" in proof);
  const beforeReadback = standIn.requests.length;
  const receipt = { ...proof.native, fingerprint: input.fingerprint };
  assert.deepEqual(await verify(), {
    ...expected,
    status: "verified",
    verified: true,
    receipt,
  });
  const reads = standIn.requests.slice(beforeReadback);
  assert.deepEqual(
    reads.map((entry) => entry.path).sort(),
    [
      "/public/action-logs",
      `/public/objects/${receipt.objectId}`,
      `/public/objects/${receipt.objectId}/state-changes`,
      `/public/templates/${receipt.templateId}`,
    ].sort(),
  );
  assert.equal(
    new URLSearchParams(
      reads.find((entry) => entry.path === "/public/action-logs")?.search,
    ).get("id"),
    receipt.actionId,
  );
  assert.ok(
    reads.every(
      (entry) =>
        entry.method === "GET" &&
        !entry.authorization &&
        !entry.apiKey &&
        !entry.hasBody,
    ),
  );

  standIn.inject(
    {
      method: "GET",
      path: new RegExp(`^/public/objects/${receipt.objectId}$`),
    },
    { status: 404 },
  );
  assert.deepEqual(await verify(), {
    ...expected,
    status: "readback_pending",
    verified: false,
    receipt: null,
  });
  assert.deepEqual(await verify(), {
    ...expected,
    status: "verified",
    verified: true,
    receipt,
  });

  const beforeMismatch = standIn.requests.length;
  await database.query(
    `update public.dual_agent_pilot_jobs
        set receipt=jsonb_set(receipt,'{actionId}',to_jsonb($3::text))
      where workspace_id=$1 and run_id=$2`,
    [workspace.id, jobId, randomBytes(12).toString("hex")],
  );
  await assert.rejects(verify(), denied(409));
  await database.query(
    "update public.private_agent_jobs set workflow_review_revoked=true where job_id=$1",
    [jobId],
  );
  await assert.rejects(verify(), denied(404));
  assert.equal(standIn.requests.length, beforeMismatch);

  await t.test(
    "paired grants carry one job through acceptance and ambiguous publication",
    async () => {
      const flowId = randomUUID();
      const pairedBuyer = {
        ...(await grant("jobs:flow-buyer", flowId)),
        flowId,
        role: "buyer" as const,
      };
      const unrelatedId = randomUUID();
      const unrelatedReviewer = {
        ...(await grant("jobs:flow-reviewer", unrelatedId)),
        flowId: unrelatedId,
        role: "reviewer" as const,
      };
      const brief = {
        requesterName: job.requesterName,
        title: job.title,
        request: job.request,
        deliverable: job.deliverable,
        criteria: job.criteria,
        deadline: job.deadline,
        workflow: job.workflow,
      };
      assert.deepEqual(
        await dispatchHostedReviewFlow(context, pairedBuyer, brief),
        {
          status: "awaiting_reviewer_connection",
          jobId: flowId,
        },
      );
      assert.deepEqual(await readHostedReviewFlow(context, pairedBuyer), {
        status: "awaiting_dispatch",
        jobId: flowId,
      });
      const pairedReviewer = {
        ...(await grant("jobs:flow-reviewer", flowId)),
        flowId,
        role: "reviewer" as const,
      };
      await assert.rejects(
        dispatchHostedReviewFlow(context, pairedReviewer, brief),
        denied(404),
      );
      const assigned = await dispatchHostedReviewFlow(
        context,
        pairedBuyer,
        brief,
      );
      assert.equal(assigned.status, "dispatched");
      assert.equal(assigned.jobId, flowId);
      assert.deepEqual(
        await dispatchHostedReviewFlow(context, pairedBuyer, brief),
        assigned,
      );
      await assert.rejects(
        dispatchHostedReviewFlow(context, pairedBuyer, {
          ...brief,
          title: "Replace brief",
        }),
        denied(409),
      );
      await assert.rejects(
        readHostedReviewFlow(context, { ...unrelatedReviewer, flowId }),
        denied(404),
      );
      const claim = { jobId: flowId, requestId: randomUUID() };
      await assert.rejects(
        claimHostedReviewerJob(context, pairedBuyer, claim),
        denied(404),
      );
      await assert.rejects(
        claimHostedReviewerJob(context, pairedReviewer, { ...claim, jobId }),
        denied(404),
      );
      assert.equal(
        (await readHostedReviewFlow(context, pairedReviewer)).status,
        "requested",
      );
      const claimed = await claimHostedReviewerJob(
        context,
        pairedReviewer,
        claim,
      );
      const outputs = { note: "Verified the stated amount." };
      const pairedDeliveryId = randomUUID();
      await submitHostedReviewerDelivery(context, pairedReviewer, {
        jobId: flowId,
        requestId: pairedDeliveryId,
        expectedVersion: claimed.roomVersion,
        outputs,
      });
      await assert.rejects(
        verifyHostedReviewFlowDelivery(
          context,
          pairedReviewer,
          pairedDeliveryId,
        ),
        denied(404),
      );
      await assert.rejects(
        verifyHostedReviewFlowDelivery(context, pairedBuyer, deliveryId),
        denied(409),
      );
      const verified = await verifyHostedReviewFlowDelivery(
        context,
        pairedBuyer,
        pairedDeliveryId,
      );
      assert.deepEqual(verified.workflowOutputs, outputs);
      assert.equal(verified.sellerSignature, "verified");
      const decision = {
        requestId: randomUUID(),
        expectedVersion: verified.roomVersion,
        deliveryId: pairedDeliveryId,
        sha256: verified.sha256,
      };
      const accept = (input = decision) =>
        acceptHostedReviewFlowDelivery(context, presence, pairedBuyer, input);
      await assert.rejects(
        accept({ ...decision, expectedVersion: verified.roomVersion - 1 }),
        denied(409),
      );
      await assert.rejects(
        accept({ ...decision, sha256: "0".repeat(64) }),
        denied(409),
      );
      const originalBytes = (
        await database.query<{ contents: Buffer }>(
          "select contents from public.private_agent_job_files where job_id=$1 and delivery_id=$2",
          [flowId, pairedDeliveryId],
        )
      ).rows[0]!.contents;
      const replaceFile = (bytes: Buffer) =>
        database.query(
          "update public.private_agent_job_files set contents=$3 where job_id=$1 and delivery_id=$2",
          [flowId, pairedDeliveryId, bytes],
        );
      await replaceFile(Buffer.from("different bytes"));
      await assert.rejects(accept(), denied(409));
      await replaceFile(originalBytes);
      await assert.rejects(
        buyerPrivateJob(
          context,
          workspace.id,
          flowId,
          {
            operation: "accept_delivery",
            requestId: decision.requestId,
            expectedVersion: decision.expectedVersion,
            body: { deliveryId: decision.deliveryId, sha256: decision.sha256 },
          },
          async () => ({
            workspaceName: organizationName,
            organizationId: workspace.organizationId,
            ownerWalletId: workspace.walletId,
          }),
        ),
        denied(403),
      );
      const acceptance = await accept();
      assert.equal(acceptance.status, "accepted");
      assert.deepEqual(await accept(), acceptance);
      const readReceipt = (actor: HostedReviewFlowAuthority = pairedBuyer) =>
        verifyHostedReviewFlowReceipt(readContext, workspace, actor);
      assert.equal((await readReceipt()).status, "not_published");
      await assert.rejects(
        verifyHostedReviewFlowReceipt(
          readContext,
          workspace,
          unrelatedReviewer,
        ),
        denied(404),
      );
      await assert.rejects(
        recordHostedReviewFlowReceipt(context, presence, pairedReviewer),
        denied(404),
      );
      await assert.rejects(
        recordWorkflowAcceptance({ context, presence, body: {} }, flowId),
        denied(403),
      );

      const recordedBefore = standIn.requests.length;
      const revokeOnTemplateClaim = afterStatement(
        database,
        (statement, values) =>
          statement.includes("template_dispatched=$4") &&
          values[1] === flowId &&
          values[3] === true,
        async (db) => {
          await db.query(
            "update public.dual_workspace_mcp_grants set revoked_at=$1 where id=$2",
            [now(), pairedBuyer.grantId],
          );
        },
      );
      await assert.rejects(
        recordHostedReviewFlowReceipt(
          { ...context, database: revokeOnTemplateClaim },
          presence,
          pairedBuyer,
        ),
        denied(404),
      );
      const blockedPublication = await database.query(
        "select template_dispatched,template_id,nonce from public.dual_agent_pilot_jobs where workspace_id=$1 and run_id=$2",
        [workspace.id, flowId],
      );
      assert.deepEqual(blockedPublication.rows, [
        { template_dispatched: false, template_id: null, nonce: null },
      ]);
      await database.query(
        "update public.dual_workspace_mcp_grants set revoked_at=null where id=$1",
        [pairedBuyer.grantId],
      );
      standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
        afterProcessing: true,
      });
      let elapsedMs = 0;
      const waits: number[] = [];
      const delayedContext = {
        ...context,
        settleDelaysMs: [1_000, 2_000, 3_000, 4_000, 5_000],
        sleep: async (delay: number) => {
          assert.equal(
            (await readReceipt(pairedReviewer)).status,
            "publication_pending",
          );
          waits.push(delay);
          elapsedMs += delay;
        },
        transport: {
          ...transport,
          fetch: (async (input, init) => {
            const response = await standIn.fetch(input, init);
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.pathname !== "/public/action-logs" || elapsedMs >= 7_236)
              return response;
            const body = await response.json();
            return Response.json({
              ...body,
              action_logs: body.action_logs.map((action: object) => ({
                ...action,
                status: "pending",
              })),
            });
          }) satisfies typeof fetch,
        },
      };
      const record = () =>
        recordHostedReviewFlowReceipt(delayedContext, presence, pairedBuyer);
      const reconciled = await record();
      assert.equal(reconciled.status, "verified");
      // The hosted action took 7.236 seconds to reach completed.
      assert.deepEqual(waits, [1_000, 2_000, 3_000, 4_000]);
      assert.deepEqual(await readReceipt(), reconciled);
      assert.deepEqual(await readReceipt(pairedReviewer), reconciled);
      const expiredBudget = await recordHostedReviewFlowReceipt(
        withTenantWorkDeadline(delayedContext, now()),
        presence,
        pairedBuyer,
      );
      assert.equal(expiredBudget.status, "readback_pending");
      assert.equal(expiredBudget.receipt, null);
      assert.deepEqual(await record(), reconciled);
      assert.doesNotMatch(
        JSON.stringify(reconciled),
        /salt|proof|Verified the stated amount|PRIVATE KEY/,
      );
      assert.deepEqual(
        standIn.requests
          .slice(recordedBefore)
          .filter(
            (entry) =>
              entry.method === "POST" &&
              ["/templates", "/ebus/execute"].includes(entry.path),
          )
          .map(({ path }) => path),
        ["/templates", "/ebus/execute"],
      );

      await database.query(
        "update public.dual_workspace_mcp_grants set revoked_at = $1 where id = $2",
        [now(), pairedReviewer.grantId],
      );
      await assert.rejects(readReceipt(pairedReviewer), denied(404));
      assert.deepEqual(await readReceipt(), reconciled);
    },
  );
});
