import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { test } from "node:test";
import {
  validateWorkflowDeclaration,
  workflowSha256,
} from "../agent-workflows/definition.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  privateJobProtocol,
  type BuyerRequest,
  type SellerRequest,
} from "../private-agent-room/protocol.ts";
import {
  buyerPrivateJob,
  createPrivateJob,
  PrivateJobTerminalError,
  readPrivateJob,
} from "../private-agent-room/store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  getListedPrivateJobTask,
  getPrivateJobTask,
  sendPrivateJobMessage,
} from "./jobs.ts";

const endpoint = "https://signudoc.example.test/api/a2a";
const makeIdentity = () =>
  generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

function signed(
  jobId: string,
  key: ReturnType<typeof makeIdentity>,
  operation: SellerRequest["operation"],
  body: SellerRequest["body"],
  expectedVersion: SellerRequest["expectedVersion"],
  issuedAt: number,
  requestId: string = randomUUID(),
): SellerRequest {
  const unsigned: Omit<SellerRequest, "signature"> = {
    protocol: privateJobProtocol,
    jobId,
    publicKey: key.publicKey,
    operation,
    body,
    expectedVersion,
    issuedAt,
    requestId,
  };
  return {
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(canonicalJson(unsigned)),
      key.privateKey,
    ).toString("base64"),
  };
}

const denial = (status: number) => (error: unknown) =>
  error instanceof TenantError && error.status === status;
const signingHeader = (request: SellerRequest) =>
  new Request(endpoint, {
    headers: {
      "SignuDoc-Job-Read": Buffer.from(JSON.stringify(request)).toString(
        "base64url",
      ),
    },
  });

function delivery(digest: string, total: number, note: string) {
  const bytes = Buffer.from(
    canonicalJson({ workflowSha256: digest, outputs: { total, note } }),
  );
  return {
    filename: "review.json",
    contentBase64: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

test("A2A joins, exchanges structured outputs and records exact buyer acceptance in the existing private job", async () => {
  const db = await openTestDatabase();
  const workspaceId = randomUUID();
  const ownerWalletId = randomUUID();
  const organizationId = randomBytes(12).toString("hex");
  const jobId = randomUUID();
  const otherJobId = randomUUID();
  const seller = makeIdentity();
  const outsider = makeIdentity();
  let now = Date.UTC(2026, 10, 29, 9);
  const config = {
    bases: { identity: "http://127.0.0.1:1", sandbox: "http://127.0.0.1:1" },
    consoleUrlTemplate: "http://127.0.0.1:1",
    fqdnSuffix: "private.test",
    key: randomBytes(32),
    keyId: "test",
    secureCookies: false,
    standIn: true,
  };
  const newContext = () =>
    tenantContextFrom(config, { database: db, now: () => now });
  const context = newContext();
  const workflow = validateWorkflowDeclaration({
    definition: {
      version: 1,
      id: "fixture-review",
      title: "Fixture review",
      inputs: [{ name: "amount", type: "number" }],
      outputs: [
        { name: "total", type: "number" },
        { name: "note", type: "string" },
      ],
      assertions: [{ kind: "equals_input", output: "total", input: "amount" }],
    },
    inputs: { amount: 42 },
  });
  const createFixture = (id: string) =>
    createPrivateJob(context, {
      jobId: id,
      workspaceId,
      requesterName: "Fixture requester",
      sellerName: "Fixture reviewer",
      sellerEmail: "reviewer@example.test",
      title: "Review the fixture",
      request: "Determine the amount and describe the evidence.",
      deliverable: "Structured JSON",
      criteria: ["Match the amount"],
      pricing: "unpaid",
      deadline: "2030-01-10",
      workflow,
    });
  const send = (
    request: SellerRequest,
    invite?: string,
    {
      taskId,
      contextId,
      messageId = request.requestId,
    }: { taskId?: string; contextId?: string; messageId?: string } = {},
  ) =>
    sendPrivateJobMessage(
      context,
      new Request(endpoint, {
        headers: invite ? { Authorization: `Bearer ${invite}` } : {},
      }),
      { data: { sellerRequest: request }, messageId, taskId, contextId },
    );
  const read = (id: string, key = seller, time = now) =>
    signed(id, key, "read", {}, null, time);
  let ownerReadbacks = 0;
  const buyer = (
    operation: BuyerRequest["operation"],
    expectedVersion: number,
    body: BuyerRequest["body"],
    id = jobId,
  ) =>
    buyerPrivateJob(
      context,
      workspaceId,
      id,
      { operation, requestId: randomUUID(), expectedVersion, body },
      async () => {
        ownerReadbacks++;
        return {
          workspaceName: "Fixture workspace",
          organizationId,
          ownerWalletId,
        };
      },
    );

  try {
    await db.query(
      `insert into dual_workspaces(id,wallet_id,organization_id,organization_name,fqdn,status,created_at,updated_at) values ($1,$2,$3,'Fixture workspace',$4,'active',1,1)`,
      [workspaceId, ownerWalletId, organizationId, workspaceId + ".test"],
    );
    const fixture = await createFixture(jobId);
    const second = await createFixture(otherJobId);
    const invitation = fixture.invitationUrl.split("#invite=")[1];
    const otherInvitation = second.invitationUrl.split("#invite=")[1];
    const open = signed(jobId, seller, "open", {}, null, now);
    await assert.rejects(
      getPrivateJobTask(context, new Request(endpoint), { id: jobId }),
      denial(401),
    );
    await assert.rejects(
      getListedPrivateJobTask(context, new Request(endpoint)),
      denial(401),
    );
    await assert.rejects(
      getPrivateJobTask(context, signingHeader(open), { id: jobId }),
      denial(404),
    );
    await assert.rejects(send(open, otherInvitation), denial(404));
    await assert.rejects(
      send(open, invitation, { contextId: otherJobId }),
      denial(404),
    );
    await assert.rejects(
      send(open, invitation, { taskId: otherJobId }),
      denial(404),
    );
    await assert.rejects(
      send(open, invitation, { messageId: randomUUID() }),
      denial(400),
    );
    await assert.rejects(
      send({ ...open, requestId: randomUUID() }, invitation),
      denial(404),
    );
    assert.equal(
      (await readPrivateJob(context, workspaceId, jobId)).version,
      0,
    );

    const opened = await send(open, invitation);
    assert("status" in opened);
    assert.equal(opened.id, jobId);
    assert.equal(opened.contextId, jobId);
    assert.equal(opened.status.state, "TASK_STATE_INPUT_REQUIRED");
    assert.equal(opened.metadata?.version, 1);
    assert.equal(opened.artifacts, undefined);
    assert.equal(opened.history?.[0].messageId, open.requestId);
    const brief = opened.metadata?.brief as { workflow?: typeof workflow };
    assert.deepEqual(brief.workflow?.inputs, { amount: 42 });
    assert.equal(
      JSON.stringify(opened).includes("reviewer@example.test"),
      false,
    );
    assert.equal(JSON.stringify(opened).includes(invitation), false);
    assert.equal(JSON.stringify(opened).includes(open.signature), false);
    assert(brief.workflow);
    const digest = await workflowSha256(brief.workflow);
    assert.equal(opened.metadata?.workflowSha256, digest);

    await assert.rejects(
      getPrivateJobTask(context, signingHeader(read(jobId, outsider)), {
        id: jobId,
      }),
      denial(404),
    );
    await assert.rejects(
      getPrivateJobTask(
        context,
        signingHeader(read(jobId, seller, now - 300_001)),
        { id: jobId },
      ),
      denial(404),
    );
    await assert.rejects(
      getPrivateJobTask(context, signingHeader(read(jobId)), {
        id: otherJobId,
      }),
      denial(404),
    );
    await assert.rejects(
      getPrivateJobTask(context, signingHeader(read(otherJobId)), {
        id: otherJobId,
      }),
      denial(404),
    );
    assert.equal(
      (
        await getListedPrivateJobTask(context, signingHeader(read(jobId)), {
          historyLength: 0,
        })
      ).history,
      undefined,
    );

    const wrong = signed(
      jobId,
      seller,
      "deliver",
      delivery(digest, 43, "incorrect"),
      1,
      now,
    );
    await assert.rejects(send(wrong), denial(400));
    const v1 = delivery(digest, 42, "first observation");
    const delivered = signed(jobId, seller, "deliver", v1, 1, now);
    const [first, duplicate] = await Promise.all([
      send(delivered),
      send(delivered),
    ]);
    assert.deepEqual(first, duplicate);
    assert("status" in first);
    assert.equal(first.status.state, "TASK_STATE_INPUT_REQUIRED");
    assert.equal(first.metadata?.jobStatus, "delivered");
    assert.equal(first.metadata?.version, 2);
    assert.deepEqual(
      first.artifacts?.map((item) => item.artifactId),
      [delivered.requestId],
    );
    assert.deepEqual(first.artifacts?.[0].parts[0], {
      data: {
        deliveryId: delivered.requestId,
        filename: v1.filename,
        sha256: v1.sha256,
        size: Buffer.from(v1.contentBase64, "base64").byteLength,
        workflowSha256: digest,
        outputs: { note: "first observation", total: 42 },
      },
    });
    const changedIntent = signed(
      jobId,
      seller,
      "deliver",
      delivery(digest, 42, "new body"),
      1,
      now,
      delivered.requestId,
    );
    await assert.rejects(send(changedIntent), denial(409));

    now += 1_000;
    await buyer("request_correction", 2, {
      deliveryId: delivered.requestId,
      sha256: v1.sha256,
      text: "Give the evidence reference in the note.",
    });
    const correction = await getPrivateJobTask(
      context,
      signingHeader(read(jobId)),
      { id: jobId, historyLength: 1 },
    );
    assert.equal(correction.metadata?.jobStatus, "correction_requested");
    assert.equal(correction.history?.length, 1);
    assert.deepEqual(correction.history?.[0].parts[0], {
      data: {
        operation: "request_correction",
        actor: "buyer",
        version: 3,
        timestamp: new Date(now).toISOString(),
        body: {
          deliveryId: delivered.requestId,
          sha256: v1.sha256,
          text: "Give the evidence reference in the note.",
        },
      },
    });

    const v2 = delivery(digest, 42, "Fixture source line 4");
    await assert.rejects(
      send(signed(jobId, seller, "deliver", v2, 2, now)),
      denial(409),
    );
    const revisedIntent = signed(jobId, seller, "deliver", v2, 3, now);
    const revised = await send(revisedIntent);
    assert("status" in revised);
    assert.equal(revised.status.state, "TASK_STATE_INPUT_REQUIRED");
    assert.deepEqual(
      revised.artifacts?.map((artifact) => artifact.artifactId),
      [revisedIntent.requestId],
    );
    await assert.rejects(
      buyer("accept_delivery", 4, {
        deliveryId: delivered.requestId,
        sha256: v1.sha256,
      }),
      denial(409),
    );
    await assert.rejects(
      buyer("accept_delivery", 4, {
        deliveryId: revisedIntent.requestId,
        sha256: v1.sha256,
      }),
      denial(409),
    );
    const acceptedRoom = await buyer("accept_delivery", 4, {
      deliveryId: revisedIntent.requestId,
      sha256: v2.sha256,
    });
    assert.equal(ownerReadbacks, 3);
    assert(acceptedRoom.receipt);
    const completed = await getPrivateJobTask(
      newContext(),
      signingHeader(read(jobId)),
      { id: jobId },
    );
    assert.equal(completed.status.state, "TASK_STATE_COMPLETED");
    assert.equal(completed.metadata?.version, 5);
    assert.equal(completed.metadata?.workflowSha256, digest);
    assert.deepEqual(
      completed.artifacts?.map((artifact) => artifact.artifactId),
      [revisedIntent.requestId, acceptedRoom.receipt.acceptance.requestId],
    );
    assert.deepEqual(completed.artifacts?.[1].parts[0], {
      data: { receipt: acceptedRoom.receipt },
    });
    assert.deepEqual(await send(revisedIntent), completed);
    await assert.rejects(
      send(signed(jobId, seller, "ask", { text: "Late question" }, 5, now)),
      PrivateJobTerminalError,
    );
    const fileIntent = signed(
      jobId,
      seller,
      "read_file",
      { deliveryId: revisedIntent.requestId },
      null,
      now,
    );
    await assert.rejects(
      send(fileIntent, undefined, { taskId: jobId }),
      denial(400),
    );
    await assert.rejects(
      send(fileIntent, undefined, { contextId: jobId }),
      denial(400),
    );
    assert.deepEqual(await send(fileIntent), {
      contextId: jobId,
      messageId: `file-${fileIntent.requestId}`,
      referenceTaskIds: [jobId],
      role: "ROLE_AGENT",
      parts: [
        {
          raw: v2.contentBase64,
          filename: v2.filename,
          mediaType: "application/octet-stream",
        },
        { data: { deliveryId: revisedIntent.requestId, sha256: v2.sha256 } },
      ],
    });
    const finalRoom = await readPrivateJob(context, workspaceId, jobId);
    assert.deepEqual(finalRoom.events, acceptedRoom.events);

    const otherOpened = await send(
      signed(otherJobId, seller, "open", {}, null, now),
      otherInvitation,
    );
    assert("status" in otherOpened);
    const earlier = signed(
      otherJobId,
      seller,
      "ask",
      { text: "Earlier question" },
      1,
      now,
    );
    await send(earlier);
    await buyer("revoke_review_authority", 2, {}, otherJobId);
    const revoked = await getPrivateJobTask(
      context,
      signingHeader(read(otherJobId)),
      { id: otherJobId },
    );
    assert.equal(revoked.status.state, "TASK_STATE_REJECTED");
    assert.deepEqual(await send(earlier), revoked);
    await assert.rejects(
      send(
        signed(otherJobId, seller, "ask", { text: "Late question" }, 3, now),
      ),
      PrivateJobTerminalError,
    );
    assert.equal(
      (await readPrivateJob(context, workspaceId, otherJobId)).version,
      3,
    );
  } finally {
    await db.query("delete from dual_workspaces where id=$1", [workspaceId]);
    await db.end();
  }
});
