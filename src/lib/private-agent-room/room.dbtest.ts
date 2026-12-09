import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { test } from "node:test";
import { openTestDatabase } from "../db/test-database.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  privateJobProtocol,
  type BuyerRequest,
  type JobRoom,
  type SellerRequest,
} from "./protocol.ts";
import {
  buyerPrivateJob,
  createPrivateJob,
  listPrivateJobs,
  listPrivateJobActivity,
  previewPrivateJob,
  readBuyerFile,
  verifyBuyerDelivery,
  readPrivateJob,
  sellerPrivateJob,
  type PrivateJobInput,
} from "./store.ts";
import {
  validateWorkflowDeclaration,
  workflowSha256,
} from "../agent-workflows/definition.ts";

const nowhere = "http://127.0.0.1:1";
const makeKey = () =>
  generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
const seller = makeKey(),
  stranger = makeKey();
const denial = (status: number) => (error: unknown) =>
  error instanceof TenantError && error.status === status;
function signed(
  jobId: string,
  key: ReturnType<typeof makeKey>,
  operation: SellerRequest["operation"],
  body: Record<string, unknown>,
  expectedVersion: number | null,
  opts: { requestId?: string; issuedAt?: number } = {},
): SellerRequest {
  const data: Omit<SellerRequest, "signature"> = {
    protocol: privateJobProtocol,
    jobId,
    operation,
    body,
    expectedVersion,
    publicKey: key.publicKey,
    requestId: opts.requestId ?? randomUUID(),
    issuedAt: opts.issuedAt ?? Date.now(),
  };
  return {
    ...data,
    signature: sign(
      null,
      Buffer.from(canonicalJson(data)),
      key.privateKey,
    ).toString("base64"),
  };
}
const decision = (
  operation: BuyerRequest["operation"],
  expectedVersion: number,
  body: Record<string, unknown>,
) => ({ operation, requestId: randomUUID(), expectedVersion, body });
const bytes = (text: string) => ({
  filename: "delivery.csv",
  contentBase64: Buffer.from(text).toString("base64"),
  sha256: createHash("sha256").update(text).digest("hex"),
});
test("workflow jobs bypass quotes, bind the declaration hash, validate output and keep revocation durable", async () => {
  const db = await openTestDatabase();
  const workspaceId = randomUUID();
  try {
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
      { database: db },
    );
    await db.query(
      `insert into dual_workspaces(id,wallet_id,organization_id,organization_name,fqdn,status,created_at,updated_at) values ($1,$2,$3,'Owner',$4,'active',1,1)`,
      [
        workspaceId,
        randomUUID(),
        randomBytes(12).toString("hex"),
        workspaceId + ".test",
      ],
    );
    const requestedWorkflow = validateWorkflowDeclaration({
      definition: {
        version: 1,
        id: "settlement-difference",
        title: "Settlement difference",
        inputs: [
          { name: "gross", type: "number" },
          { name: "paid", type: "number" },
        ],
        outputs: [{ name: "difference", type: "number" }],
        assertions: [
          {
            kind: "subtract",
            output: "difference",
            minuend: "gross",
            subtrahend: "paid",
          },
        ],
      },
      inputs: { gross: 185000, paid: 125000 },
    });
    const jobId = randomUUID();
    const input: PrivateJobInput = {
      jobId,
      workspaceId,
      requesterName: "Owner",
      sellerName: "Seller",
      sellerEmail: "seller@example.test",
      title: "Difference",
      request: "Calculate.",
      deliverable: "JSON",
      criteria: ["Exact difference"],
      pricing: "unpaid",
      deadline: "2030-01-10",
      workflow: requestedWorkflow,
    };
    const created = await createPrivateJob(context, input);
    const newlyStored = await readPrivateJob(context, workspaceId, jobId);
    const persisted = await db.query<{ created_at: number }>(
      "select created_at from private_agent_jobs where job_id=$1",
      [jobId],
    );
    assert.ok(Number.isSafeInteger(newlyStored.createdAt));
    assert.equal(newlyStored.createdAt, persisted.rows[0].created_at);
    assert.equal(newlyStored.brief.workflow?.receiptVisibility, "fingerprint");
    assert.deepEqual(await createPrivateJob(context, input), created);

    // A database fixture from before the default has no visibility field. Its
    // retry must be accepted, but it must stay historic so signed bytes remain
    // valid if a reviewer already holds them.
    await db.query(
      "update private_agent_jobs set brief=brief #- '{workflow,receiptVisibility}' where job_id=$1",
      [jobId],
    );
    assert.equal(
      (await readPrivateJob(context, workspaceId, jobId)).brief.workflow
        ?.receiptVisibility,
      undefined,
    );
    assert.deepEqual(await createPrivateJob(context, input), created);
    assert.equal(
      (await readPrivateJob(context, workspaceId, jobId)).brief.workflow
        ?.receiptVisibility,
      undefined,
    );
    await assert.rejects(
      createPrivateJob(context, {
        ...input,
        request: "Calculate something else.",
      }),
      denial(409),
    );
    const invite = created.invitationUrl.split("#invite=")[1];
    const asSeller = async (
      request: SellerRequest,
      token: string | null = null,
    ) => {
      const response = await sellerPrivateJob(context, jobId, request, token);
      assert("room" in response);
      return response.room;
    };
    let room = await asSeller(signed(jobId, seller, "open", {}, null), invite);
    const workflow = room.brief.workflow;
    assert(workflow);
    assert.equal(workflow.receiptVisibility, undefined);
    await assert.rejects(
      asSeller(
        signed(
          jobId,
          seller,
          "quote",
          { amountMinor: 0, currency: "AUD", terms: "No charge" },
          room.version,
        ),
      ),
      denial(409),
    );
    const payload = JSON.stringify({
      workflowSha256: await workflowSha256(workflow),
      outputs: { difference: 60000 },
    });
    const delivery = signed(
      jobId,
      seller,
      "deliver",
      { ...bytes(payload), filename: "difference.json" },
      room.version,
    );
    room = await asSeller(delivery);
    assert.equal(room.status, "delivered");
    assert.equal(
      room.events.at(-1)?.body.workflowSha256,
      await workflowSha256(workflow),
    );
    assert.equal(
      room.events.at(-1)?.body.workflowOutput,
      JSON.stringify({ difference: 60000 }),
    );
    const report = await verifyBuyerDelivery(context, workspaceId, jobId, delivery.requestId);
    assert.equal(report.workflowChecks, 1);
    assert.equal(report.sellerSignature, "verified");
    const owner = (request: BuyerRequest) =>
      buyerPrivateJob(context, workspaceId, jobId, request, async () => ({
        workspaceName: "Owner",
        organizationId: "org",
        ownerWalletId: "wallet",
      }));
    room = await owner(
      decision("accept_delivery", room.version, {
        deliveryId: delivery.requestId,
        sha256: bytes(payload).sha256,
      }),
    );
    assert.equal(
      room.receipt?.protocol,
      "signudoc.private-job.workflow-receipt.v1",
    );
    if (
      !room.receipt ||
      room.receipt.protocol !== "signudoc.private-job.workflow-receipt.v1"
    )
      throw Error("Expected workflow receipt");
    assert.deepEqual(room.receipt.delivery.outputs, { difference: 60000 });
    assert.equal(
      room.receipt.delivery.workflowSha256,
      await workflowSha256(workflow),
    );
    await assert.rejects(
      owner(decision("revoke_review_authority", room.version, {})),
      denial(409),
    );
  } finally {
    await db.query("delete from dual_workspaces where id = $1", [workspaceId]);
    await db.end();
  }
});
test("the two private participants complete a corrected exact-file delivery; preview, scopes and replays remain isolated", async () => {
  const db = await openTestDatabase();
  try {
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
      { database: db },
    );
    const workspaceId = randomUUID(),
      foreignWorkspace = randomUUID();
    for (const id of [workspaceId, foreignWorkspace])
      await db.query(
        `insert into dual_workspaces(id,wallet_id,organization_id,organization_name,fqdn,status,created_at,updated_at)
        values ($1,$2,$3,$4,$5,'active',1,1)`,
        [
          id,
          randomUUID(),
          randomBytes(12).toString("hex"),
          id === workspaceId ? "Owning workspace" : "Other workspace",
          id + ".test",
        ],
      );
    const jobId = randomUUID();
    const input: PrivateJobInput = {
      jobId,
      workspaceId,
      requesterName: "Fictional buyer",
      sellerName: "Fictional seller",
      sellerEmail: "seller@example.test",
      title: "Repair a catalogue",
      request: "Review the supplied row.",
      deliverable: "Corrected CSV",
      criteria: ["Keep the row identifier"],
      pricing: "paid",
      deadline: "2030-01-10",
    };
    const [created, duplicate] = await Promise.all([
      createPrivateJob(context, input),
      createPrivateJob(context, input),
    ]);
    assert.deepEqual(created, duplicate);
    const invite = created.invitationUrl.split("#invite=")[1];
    assert.deepEqual(await listPrivateJobs(context, foreignWorkspace), []);
    await assert.rejects(
      createPrivateJob(context, {
        ...input,
        sellerEmail: "someone@example.test",
      }),
      denial(409),
    );
    await assert.rejects(
      createPrivateJob(context, { ...input, workspaceId: foreignWorkspace }),
      denial(404),
    );
    await assert.rejects(
      readPrivateJob(context, foreignWorkspace, jobId),
      denial(404),
    );
    await assert.rejects(
      previewPrivateJob(context, jobId, "a".repeat(43)),
      denial(404),
    );
    const preview = await previewPrivateJob(context, jobId, invite);
    assert.equal(preview.workspaceName, "Owning workspace");
    assert.equal(preview.brief.title, input.title);
    assert(!("events" in preview));
    assert.equal(
      (await readPrivateJob(context, workspaceId, jobId)).version,
      0,
    );
    const open = signed(jobId, seller, "open", {}, null);
    await assert.rejects(
      sellerPrivateJob(context, jobId, open, null),
      denial(404),
    );
    await assert.rejects(
      sellerPrivateJob(
        context,
        jobId,
        {
          ...open,
          signature: open.signature.replace(
            /^./,
            open.signature[0] === "A" ? "B" : "A",
          ),
        },
        invite,
      ),
      denial(404),
    );
    await assert.rejects(
      sellerPrivateJob(
        context,
        jobId,
        signed(jobId, seller, "open", {}, null, {
          issuedAt: Date.now() - 360_000,
        }),
        invite,
      ),
      denial(404),
    );
    const sellerRoom = async (
      req: SellerRequest,
      token: string | null = null,
    ): Promise<JobRoom> => {
      const out = await sellerPrivateJob(context, jobId, req, token);
      assert("room" in out);
      return out.room;
    };
    let room = await sellerRoom(open, invite);
    assert.equal(room.role, "seller");
    assert.equal(room.version, 1);
    assert(!room.invitationUrl);
    assert.equal((await sellerRoom(open)).version, 1);
    await assert.rejects(
      previewPrivateJob(context, jobId, invite),
      denial(404),
    );
    await assert.rejects(
      sellerRoom(signed(jobId, stranger, "open", {}, null), invite),
      denial(404),
    );
    await assert.rejects(
      sellerRoom(signed(jobId, stranger, "read", {}, null)),
      denial(404),
    );
    const question = signed(
      jobId,
      seller,
      "ask",
      { text: "Which row?" },
      room.version,
    );
    const attempts = await Promise.all([
      sellerRoom(question),
      sellerRoom(question),
    ]);
    assert.equal(attempts[0].version, 2);
    assert.equal(attempts[1].version, 2);
    const activity = async () =>
      (await listPrivateJobActivity(context, workspaceId)).find(
        (job) => job.jobId === jobId,
      );
    assert.equal((await activity())?.openQuestions, 1);
    assert.deepEqual(
      await listPrivateJobActivity(context, foreignWorkspace),
      [],
    );

    await assert.rejects(
      sellerRoom(
        signed(jobId, seller, "ask", { text: "Another question?" }, 1, {
          requestId: question.requestId,
        }),
      ),
      denial(409),
    );
    let authorityChecks = 0;
    const verifyOwner = async () => {
      authorityChecks++;
      return {
        workspaceName: "Owning workspace",
        organizationId: "123456789abcdef012345678",
        ownerWalletId: "owner-wallet",
      };
    };
    const owner = (command: BuyerRequest) =>
      buyerPrivateJob(context, workspaceId, jobId, command, verifyOwner);
    await assert.rejects(
      owner(
        decision("answer", 2, {
          questionId: randomUUID(),
          text: "No matching question.",
        }),
      ),
      denial(400),
    );
    room = await owner(
      decision("answer", 2, { questionId: question.requestId, text: "Row 2." }),
    );
    assert.equal((await activity())?.openQuestions, 0);
    const proposal = {
      amountMinor: 1800,
      currency: "AUD",
      terms: "A private CSV review.",
    };
    const offers = [1900, 1800].map((amountMinor) =>
      signed(
        jobId,
        seller,
        "quote",
        { ...proposal, amountMinor },
        room.version,
      ),
    );
    const outcomes = await Promise.allSettled(offers.map((o) => sellerRoom(o)));
    assert.deepEqual(outcomes.map((o) => o.status).sort(), [
      "fulfilled",
      "rejected",
    ]);
    room = await sellerRoom(signed(jobId, seller, "read", {}, null));
    const quote = room.events.findLast((e) => e.kind === "quote")!;
    assert.equal(room.status, "quoted");
    assert.equal(room.version, 4);
    assert(quote.sellerProof);
    const { signature, ...proof } = quote.sellerProof;
    assert(
      verify(
        null,
        Buffer.from(
          canonicalJson({
            ...proof,
            jobId,
            operation: quote.kind,
            body: quote.body,
            requestId: quote.requestId,
            protocol: privateJobProtocol,
          }),
        ),
        seller.publicKey,
        Buffer.from(signature, "base64"),
      ),
    );
    const accepted = decision("accept_quote", room.version, {
      quoteId: quote.requestId,
    });
    await assert.rejects(
      buyerPrivateJob(context, foreignWorkspace, jobId, accepted, verifyOwner),
      denial(404),
    );
    await assert.rejects(
      owner(decision("accept_quote", room.version, { quoteId: randomUUID() })),
      denial(409),
    );
    await assert.rejects(
      buyerPrivateJob(context, workspaceId, jobId, accepted, async () => {
        throw new TenantError(
          "identity_unproved",
          "No ownership readback.",
          409,
        );
      }),
      denial(409),
    );
    assert.equal(
      (await readPrivateJob(context, workspaceId, jobId)).status,
      "quoted",
    );
    room = await owner(accepted);
    assert.equal(room.status, "working");
    const checked = authorityChecks;
    assert.equal((await owner(accepted)).version, 5);
    assert.equal(authorityChecks, checked);
    const first = bytes("id,title\n1,old\n");
    await assert.rejects(
      sellerRoom(
        signed(
          jobId,
          seller,
          "deliver",
          { ...first, sha256: "a".repeat(64) },
          room.version,
        ),
      ),
      denial(400),
    );
    const delivery = signed(jobId, seller, "deliver", first, room.version);
    room = await sellerRoom(delivery);
    assert.equal(room.status, "delivered");
    const file = await readBuyerFile(
      context,
      workspaceId,
      jobId,
      delivery.requestId,
    );
    assert.deepEqual(file, first);
    await assert.rejects(
      readBuyerFile(context, foreignWorkspace, jobId, delivery.requestId),
      denial(404),
    );
    assert.deepEqual(
      await sellerPrivateJob(
        context,
        jobId,
        signed(
          jobId,
          seller,
          "read_file",
          { deliveryId: delivery.requestId },
          null,
        ),
        null,
      ),
      first,
    );
    await assert.rejects(
      sellerPrivateJob(
        context,
        jobId,
        signed(
          jobId,
          stranger,
          "read_file",
          { deliveryId: delivery.requestId },
          null,
        ),
        invite,
      ),
      denial(404),
    );
    assert(!JSON.stringify(room).includes(first.contentBase64));
    const verified = await verifyBuyerDelivery(
      context,
      workspaceId,
      jobId,
      delivery.requestId,
    );
    assert.equal(verified.sellerSignature, "verified");
    assert.equal(verified.sha256, first.sha256);
    assert.equal(verified.workflowChecks, null);
    assert.ok(!Object.hasOwn(verified, "contentBase64"));
    await assert.rejects(
      verifyBuyerDelivery(context, foreignWorkspace, jobId, delivery.requestId),
      denial(404),
    );
    const setDeliverySignature = (signature: string) =>
      db.query(
        `update private_agent_job_events
            set seller_proof=jsonb_set(seller_proof, '{signature}', to_jsonb($3::text))
          where job_id=$1 and request_id=$2`,
        [jobId, delivery.requestId, signature],
      );
    await setDeliverySignature(Buffer.alloc(64).toString("base64"));
    await assert.rejects(
      verifyBuyerDelivery(context, workspaceId, jobId, delivery.requestId),
      denial(409),
    );
    await setDeliverySignature(delivery.signature);
    const old = { deliveryId: delivery.requestId, sha256: first.sha256 };
    room = await owner(
      decision("request_correction", room.version, {
        ...old,
        text: "Correct the title.",
      }),
    );
    assert.equal(room.status, "correction_requested");
    const second = bytes("id,title\n1,corrected\n");
    const corrected = signed(jobId, seller, "deliver", second, room.version);
    room = await sellerRoom(corrected);
    await assert.rejects(
      owner(decision("accept_delivery", room.version, old)),
      denial(409),
    );
    await assert.rejects(
      owner(
        decision("accept_delivery", room.version, {
          deliveryId: corrected.requestId,
          sha256: first.sha256,
        }),
      ),
      denial(409),
    );
    const accept = decision("accept_delivery", room.version, {
      deliveryId: corrected.requestId,
      sha256: second.sha256,
    });
    room = await owner(accept);
    assert.equal(room.status, "accepted");
    assert.equal(room.receipt?.protocol, "signudoc.private-job.receipt.v1");
    if (
      !room.receipt ||
      room.receipt.protocol !== "signudoc.private-job.receipt.v1"
    )
      throw Error("Expected the legacy quote receipt.");
    assert.equal(room.receipt?.acceptance.workspaceName, "Owning workspace");
    assert.equal(room.receipt?.quote.requestId, quote.requestId);
    assert.equal(room.receipt?.delivery.requestId, corrected.requestId);
    assert.equal(room.receipt?.delivery.sha256, second.sha256);
    assert.equal((await owner(accept)).version, room.version);
    assert.equal((await sellerRoom(delivery)).version, room.version);
    assert.equal(
      (await sellerRoom(signed(jobId, seller, "read", {}, null))).status,
      "accepted",
    );
    const list = await listPrivateJobs(context, workspaceId);
    assert.deepEqual(list, [{ jobId, title: input.title, status: "accepted" }]);
    const repeatInput = {
      ...input,
      jobId: randomUUID(),
      sourceJobId: jobId,
      requiredSellerKey: seller.publicKey,
    };
    await assert.rejects(
      createPrivateJob(context, {
        ...repeatInput,
        requiredSellerKey: stranger.publicKey,
      }),
      denial(409),
    );
    await assert.rejects(
      createPrivateJob(context, {
        ...repeatInput,
        workspaceId: foreignWorkspace,
      }),
      denial(404),
    );
    const repeat = await createPrivateJob(context, repeatInput),
      repeatToken = repeat.invitationUrl.split("#invite=")[1];
    const nextPreview = await previewPrivateJob(
      context,
      repeat.jobId,
      repeatToken,
    );
    assert.deepEqual(nextPreview.recommendedQuote, quote.body);
    await assert.rejects(
      sellerPrivateJob(
        context,
        repeat.jobId,
        signed(repeat.jobId, stranger, "open", {}, null),
        repeatToken,
      ),
      denial(404),
    );
    await assert.rejects(
      sellerPrivateJob(
        context,
        jobId,
        signed(repeat.jobId, seller, "read", {}, null),
        null,
      ),
      denial(404),
    );
    const rejoined = await sellerPrivateJob(
      context,
      repeat.jobId,
      signed(repeat.jobId, seller, "open", {}, null),
      repeatToken,
    );
    assert("room" in rejoined);
    assert.equal(rejoined.room.version, 1);
    await assert.rejects(
      readBuyerFile(context, workspaceId, repeat.jobId, delivery.requestId),
      denial(404),
    );
    const pub = await db.query(
      "select 1 from signudoc_agent_briefs where job_id in ($1,$2)",
      [jobId, repeat.jobId],
    );
    assert.equal(pub.rowCount, 0);
  } finally {
    await db.end();
  }
});
