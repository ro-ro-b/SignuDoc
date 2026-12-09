import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { test } from "node:test";
import { reserve, save } from "../agent-pilot-dual/journal.ts";
import {
  validateWorkflowDeclaration,
  workflowSha256,
} from "../agent-workflows/definition.ts";
import {
  acceptedWorkflowClaim,
  privateWorkflowNativeInput,
} from "../agent-workflows/native-proof.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { privateJobProtocol } from "../private-agent-room/protocol.ts";
import {
  buyerPrivateJob,
  createPrivateJob,
  readBuyerFile,
  readPrivateJob,
  readPrivateJobProgress,
  sellerPrivateJob,
} from "../private-agent-room/store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { projectJobProgress } from "./jobs.ts";
import {
  readRelatedWorkspaceAgreements,
  readRelatedWorkspaceJobs,
} from "./related.ts";

test("private job progress binds the latest exact delivery, scoped acceptance and confirmed receipt", async (t) => {
  const database = await openTestDatabase();
  const workspace = {
    id: randomUUID(),
    walletId: randomBytes(12).toString("hex"),
    organizationId: randomBytes(12).toString("hex"),
    walletAddress: "0x" + randomBytes(20).toString("hex"),
  };
  const outsider = {
    id: randomUUID(),
    walletId: randomBytes(12).toString("hex"),
    organizationId: randomBytes(12).toString("hex"),
    walletAddress: "0x" + randomBytes(20).toString("hex"),
  };
  t.after(async () => {
    await database.query(
      "delete from dual_agent_pilot_jobs where workspace_id=$1",
      [workspace.id],
    );
    await database.query(
      "delete from envelopes where workspace_id=any($1::text[])",
      [[workspace.id, outsider.id]],
    );
    await database.query(
      "delete from dual_workspaces where id=any($1::text[])",
      [[workspace.id, outsider.id]],
    );
    await database.end();
  });
  await database.query(
    `insert into dual_workspaces(id,wallet_id,wallet_address,organization_id,organization_name,fqdn,status,created_at,updated_at)
     values($1,$2,$3,$4,'Buyer',$5,'active',1,1),
       ($6,$7,$8,$9,'Separate buyer',$10,'active',1,1)`,
    [
      workspace.id,
      workspace.walletId,
      workspace.walletAddress,
      workspace.organizationId,
      workspace.id + ".test",
      outsider.id,
      outsider.walletId,
      outsider.walletAddress,
      outsider.organizationId,
      outsider.id + ".test",
    ],
  );
  const nowhere = "http://127.0.0.1:1";
  const context = tenantContextFrom(
    {
      bases: { sandbox: nowhere, identity: nowhere },
      consoleUrlTemplate: nowhere,
      fqdnSuffix: "private.test",
      key: randomBytes(32),
      keyId: "test",
      secureCookies: false,
      standIn: true,
    },
    { database },
  );
  const originalHash = "a".repeat(64);
  const revisedHash = "b".repeat(64);
  const unrelatedHash = "c".repeat(64);
  const workflow = validateWorkflowDeclaration({
    definition: {
      version: 1,
      id: "revision-review",
      title: "Revision review",
      inputs: [
        { name: "original_pdf_sha256", type: "string" },
        { name: "revised_pdf_sha256", type: "string" },
        { name: "unrelated_hash", type: "string" },
      ],
      outputs: [{ name: "answer", type: "string" }],
      assertions: [],
    },
    inputs: {
      original_pdf_sha256: originalHash,
      revised_pdf_sha256: revisedHash,
      unrelated_hash: unrelatedHash,
    },
    receiptVisibility: "fingerprint",
  });
  const create = (workspaceId: string, title: string) =>
    createPrivateJob(context, {
      workspaceId,
      jobId: randomUUID(),
      title,
      requesterName: "Buyer",
      sellerName: "Reviewer",
      sellerEmail: "reviewer@example.test",
      request: "Private review instructions",
      deliverable: "Review the revised terms.",
      criteria: ["Use the pinned PDFs."],
      deadline: "2099-01-01",
      pricing: "unpaid",
      workflow,
    });
  const { jobId, invitationUrl } = await create(
    workspace.id,
    "Revision review",
  );
  // The exact item remains available outside the old recent-job page.
  await database.query(
    `insert into private_agent_jobs(job_id, workspace_id, brief, invite_nonce, created_at, updated_at)
     select gen_random_uuid(), workspace_id, brief, gen_random_uuid(), created_at+1, updated_at+1
     from private_agent_jobs cross join generate_series(1, 51) where job_id=$1`,
    [jobId],
  );
  const get = async (
    owner: Parameters<typeof readPrivateJobProgress>[1] = workspace,
  ) => projectJobProgress(await readPrivateJobProgress(context, owner, jobId));
  const unclaimed = await get();
  assert.equal(unclaimed.stage, "Awaiting reviewer");
  assert.equal(unclaimed.dualReceipt, undefined);
  assert.equal(unclaimed.href, `/agent-jobs/${jobId}`);
  assert.deepEqual(unclaimed.agreementHashes, []);
  assert.equal(unclaimed.delivery, undefined);
  for (const owner of [
    outsider,
    { ...workspace, organizationId: outsider.organizationId },
    { ...workspace, walletId: outsider.walletId },
  ]) {
    await assert.rejects(() => get(owner), { status: 404 });
  }
  for (const id of [randomUUID(), "not-a-job-id"]) {
    await assert.rejects(() => readPrivateJobProgress(context, workspace, id), {
      status: 404,
    });
  }

  const key = generateKeyPairSync("ed25519");
  const publicKey = key.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const seller = async (
    operation: string,
    body: Record<string, unknown>,
    expectedVersion: number | null,
    invitation: string | null,
    targetJobId = jobId,
  ) => {
    const message = {
      protocol: privateJobProtocol,
      jobId: targetJobId,
      operation,
      body,
      expectedVersion,
      publicKey,
      requestId: randomUUID(),
      issuedAt: context.now(),
    };
    const signature = sign(
      null,
      Buffer.from(canonicalJson(message)),
      key.privateKey,
    ).toString("base64");
    await sellerPrivateJob(
      context,
      targetJobId,
      { ...message, signature },
      invitation,
    );
    return message.requestId;
  };
  const authority = async () => ({
    workspaceName: "Buyer",
    organizationId: workspace.organizationId,
    ownerWalletId: workspace.walletId,
  });
  const buyer = async (
    operation: string,
    body: Record<string, unknown>,
    expectedVersion: number,
  ) => {
    const requestId = randomUUID();
    await buyerPrivateJob(
      context,
      workspace.id,
      jobId,
      { operation, body, expectedVersion, requestId },
      authority,
    );
    return requestId;
  };
  const inviteToken = (url: string) =>
    new URL(url, "https://signudoc.test").hash.slice(8);
  const invitation = inviteToken(invitationUrl);
  await seller("open", {}, null, invitation);
  assert.equal((await get()).stage, "In review");

  const workflowDigest = await workflowSha256(workflow);
  const deliver = async (
    answer: string,
    version: number,
    targetJobId = jobId,
  ) => {
    const bytes = Buffer.from(
      JSON.stringify({ workflowSha256: workflowDigest, outputs: { answer } }),
    );
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const id = await seller(
      "deliver",
      {
        filename: "review.json",
        sha256,
        contentBase64: bytes.toString("base64"),
      },
      version,
      null,
      targetJobId,
    );
    return { id, sha256 };
  };
  const first = await deliver("Private initial answer", 1);
  const delivered = await get();
  assert.equal(delivered.stage, "Awaiting buyer");
  assert.deepEqual(delivered.delivery, first);
  assert.deepEqual(delivered.agreementHashes, []);
  const insertAgreement = async (
    id: string,
    workspaceId: string,
    finalHash: string,
  ) => {
    await database.query(
      `insert into envelopes (id, workspace_id, title, status, source_pdf_key, source_pdf_filename,
         source_pdf_size_bytes, source_pdf_hash, page_count, signed_pdf_key, signed_pdf_sha256, completed_at)
       values ($1, $2, 'Sealed agreement', 'completed', 'private/source', 'source.pdf',
         100, $3, 1, 'private/final', $4, 1)`,
      [id, workspaceId, "0".repeat(64), finalHash],
    );
  };
  const originalId = randomUUID();
  const revisedId = randomUUID();
  await insertAgreement(originalId, workspace.id, originalHash);
  await insertAgreement(revisedId, workspace.id, revisedHash);
  await insertAgreement(randomUUID(), workspace.id, unrelatedHash);
  await insertAgreement(randomUUID(), outsider.id, originalHash);
  const readSealedFixture: Parameters<
    typeof readRelatedWorkspaceAgreements
  >[3] = async ({ id }) => ({
    id,
    title: "Sealed agreement",
    kind: "agreement",
    stage: "Signed and sealed",
    href: `/workspace/agreements/${id}`,
    agreementHashes: [],
    next: null,
    refs: [],
    steps: [],
  });
  const related = async () =>
    readRelatedWorkspaceAgreements(
      database,
      workspace.id,
      await readPrivateJobProgress(context, workspace, jobId),
      readSealedFixture,
    );
  assert.deepEqual(await related(), [
    {
      id: originalId,
      title: "Sealed agreement",
      kind: "agreement",
      href: `/workspace/agreements/${originalId}`,
      sha256: originalHash,
    },
    {
      id: revisedId,
      title: "Sealed agreement",
      kind: "agreement",
      href: `/workspace/agreements/${revisedId}`,
      sha256: revisedHash,
    },
  ]);
  const inverse = async () =>
    readRelatedWorkspaceJobs(
      database,
      workspace.id,
      workspace.organizationId,
      originalId,
      originalHash,
    );
  assert.deepEqual(await inverse(), [
    {
      id: jobId,
      title: "Revision review",
      kind: "job",
      href: `/agent-jobs/${jobId}`,
      sha256: originalHash,
    },
  ]);

  const duplicate = randomUUID();
  await insertAgreement(duplicate, workspace.id, originalHash);
  assert.deepEqual(
    (await related()).map(({ id }) => id),
    [revisedId],
  );
  assert.deepEqual(await inverse(), []);
  await database.query("delete from envelopes where id=$1", [duplicate]);

  // The digest must bind the current typed declaration, even when it still
  // names the sealed pins. A well-shaped but unrelated digest is insufficient.
  await database.query(
    "update private_agent_job_events set body=jsonb_set(body, '{workflowSha256}', to_jsonb($2::text)) where request_id=$1",
    [first.id, unrelatedHash],
  );
  assert.deepEqual(await related(), []);
  assert.deepEqual(await inverse(), []);
  await database.query(
    "update private_agent_job_events set body=jsonb_set(body, '{workflowSha256}', to_jsonb($2::text)) where request_id=$1",
    [first.id, workflowDigest],
  );
  const additionalReview = async (workspaceId: string, title: string) => {
    const review = await create(workspaceId, title);
    await seller(
      "open",
      {},
      null,
      inviteToken(review.invitationUrl),
      review.jobId,
    );
    await deliver("Private secondary answer", 1, review.jobId);
    return review.jobId;
  };
  const secondId = await additionalReview(workspace.id, "Second signed review");
  await additionalReview(outsider.id, "Foreign signed review");
  assert.deepEqual(
    new Set((await inverse()).map(({ id }) => id)),
    new Set([jobId, secondId]),
  );
  await buyer(
    "request_correction",
    {
      deliveryId: first.id,
      sha256: first.sha256,
      text: "Private correction explanation",
    },
    2,
  );
  assert.equal((await get()).stage, "Correction requested");

  const corrected = await deliver("Private corrected answer", 3);
  const acceptedId = await buyer(
    "accept_delivery",
    { deliveryId: corrected.id, sha256: corrected.sha256 },
    4,
  );
  const accepted = await get();
  assert.equal(accepted.stage, "Accepted");
  assert.equal(accepted.dualReceipt, "available");
  assert.equal(accepted.next, null);
  assert.equal(accepted.steps.at(-1)?.title, "Optional Dual receipt");
  assert.deepEqual(accepted.delivery, corrected);
  assert.equal(
    (await readBuyerFile(context, workspace.id, jobId, corrected.id)).sha256,
    corrected.sha256,
  );
  assert(accepted.refs.some((ref) => ref.value === workflowDigest));
  assert(accepted.refs.some((ref) => ref.value === acceptedId));
  assert(
    accepted.steps.some(
      (step) => step.title === "Corrected delivery submitted",
    ),
  );
  assert(
    accepted.steps.some(
      (step) => step.title === "Accepted in the private room",
    ),
  );

  const claim = acceptedWorkflowClaim(
    await readPrivateJob(context, workspace.id, jobId),
  );
  const input = privateWorkflowNativeInput(
    claim,
    workspace.walletAddress,
    "d".repeat(64),
  );
  const journal = await reserve(
    database,
    {
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      owner: workspace.walletAddress,
    },
    input,
    context.now(),
  );
  journal.template_dispatched = true;
  journal.template_id = "1".repeat(24);
  journal.action_id = "2".repeat(24);
  journal.nonce = 1;
  await save(database, journal, context.now());
  const pending = await get();
  assert.equal(pending.dualReceipt, "pending");
  assert.equal(pending.next?.label, "Check the Dual receipt");
  assert(pending.steps.some((step) => step.title === "Dual receipt pending"));
  assert(!JSON.stringify(pending).includes(journal.action_id));
  assert(!JSON.stringify(pending).includes(input.fingerprint));

  journal.receipt = {
    objectId: "3".repeat(24),
    actionId: journal.action_id,
    templateId: journal.template_id,
    changeId: "4".repeat(24),
    stateHash: "5".repeat(64),
    nonce: journal.nonce,
  };
  await save(database, journal, context.now());
  const published = await get();
  assert.equal(published.dualReceipt, "published");
  assert.equal(published.next, null);
  assert.equal(published.steps.at(-1)?.title, "Dual receipt published");
  assert.deepEqual(
    published.steps.at(-1)?.refs.map((ref) => ref.value),
    [journal.receipt.objectId, journal.receipt.actionId, input.fingerprint],
  );
  for (const walletAddress of [null, "0x" + randomBytes(20).toString("hex")]) {
    const history = await get({ ...workspace, walletAddress });
    assert.equal(history.id, jobId);
    assert.equal(history.stage, "Accepted");
    assert(history.refs.some((ref) => ref.value === acceptedId));
    assert(!JSON.stringify(history).includes(journal.receipt.objectId));
  }
  const serialized = JSON.stringify([unclaimed, accepted, published]);
  for (const privateValue of [
    invitation,
    "reviewer@example.test",
    "Private review instructions",
    "Private correction explanation",
    "Private corrected answer",
    "BEGIN PUBLIC KEY",
    unrelatedHash,
    "d".repeat(64),
  ]) {
    assert(!serialized.includes(privateValue));
  }

  await database.query(
    "update dual_agent_pilot_jobs set input=jsonb_set(input, '{deliverySha256}', to_jsonb($2::text)) where workspace_id=$1",
    [workspace.id, first.sha256],
  );
  const mismatched = await get();
  assert.equal(mismatched.dualReceipt, "available");
  assert.equal(mismatched.next, null);
  assert.equal(mismatched.steps.at(-1)?.title, "Optional Dual receipt");
  assert(!JSON.stringify(mismatched).includes(journal.receipt.objectId));
});
