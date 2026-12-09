import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import { openTestDatabase } from "../db/test-database.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import {
  createPublicReader,
  recordAccepted,
  recordPrivateAccepted,
  readAcceptedReceipt,
} from "./issue.ts";
import {
  acceptedWorkflowClaim,
  privateWorkflowNativeInput,
  privateWorkflowProof,
  workflowNativeInput,
  workflowProof,
  checkWorkflowAnswer,
  verifyWorkflowProof,
} from "../agent-workflows/native-proof.ts";
import {
  workflowBinding,
  workflowSha256,
} from "../agent-workflows/definition.ts";
import {
  buyerPrivateJob,
  createPrivateJob,
  readBuyerFile,
  readPrivateJob,
  sellerPrivateJob,
} from "../private-agent-room/store.ts";
import { privateJobProtocol } from "../private-agent-room/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  reservePrivatePilotSalt,
  reservePrivateWorkflowSalt,
  withPilotLock,
} from "./journal.ts";
import { verifyPrivatePilotProof, type PilotInput } from "./native.ts";
let database: pg.Pool;
before(async () => {
  database = await openTestDatabase();
});
after(async () => {
  await database?.end();
});
const input = (): PilotInput => ({
  runId: randomUUID(),
  buyerKeySha256: "a".repeat(64),
  sellerKeySha256: "b".repeat(64),
  termsSha256: "c".repeat(64),
  deliverySha256: "d".repeat(64),
  finalAcceptanceEventHash: "e".repeat(64),
});
async function harness() {
  const standIn = new DualStandIn({ now: () => Date.now() }),
    key = deriveWorkspaceKey(
      "pilot-local-only-test-key-at-least-32-characters",
    );
  const workspace: WorkspaceContext = {
    config: {
      bases: standIn.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      key: key.key,
      keyId: key.keyId,
      secureCookies: true,
      standIn: true,
    },
    database,
    now: () => Date.now(),
    sleep: async () => {},
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => {},
    },
  };
  const context = tenantContextFrom(workspace.config, {
    database,
    workspace,
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => {},
    },
    sleep: async () => {},
    settleDelaysMs: [],
  });
  const email = `pilot-${randomUUID()}@example.test`;
  const started = await startSignup(workspace, null, {
    consent: true,
    email,
    organizationName: "Fictional Pilot QA",
  });
  const token = started.session!.token;
  await confirmEmail(workspace, token, {
    code: standIn.latestCode(email, "confirm"),
  });
  const created = await createOrganization(workspace, token, {
    confirm: true,
    organizationName: "Fictional Pilot QA",
  });
  assert.equal(created.view.step, "active");
  const presence = await senderPresence(context, token);
  await claimFaucet(workspace, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: presence.workspace.organizationId,
  });
  return { standIn, context, presence };
}
const countWrites = (h: Awaited<ReturnType<typeof harness>>) => [
  h.standIn.count("sandbox", "POST", /^\/templates$/),
  h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
];

test("private workflow salt is one durable 32-byte preimage per workspace job", async () => {
  const h = await harness();
  const jobId = randomUUID();
  const createJob = async (id: string, title: string) =>
    createPrivateJob(h.context, {
      workspaceId: h.presence.workspace.id,
      jobId: id,
      requesterName: "Fictional owner",
      sellerName: "Fictional reviewer",
      sellerEmail: "reviewer@example.test",
      title,
      request: "Review fictional figures.",
      deliverable: "Return a fictional JSON review.",
      criteria: ["Use the supplied fictional figures."],
      deadline: "2099-01-01",
      pricing: "unpaid",
    });
  await createJob(jobId, "Fictional fingerprint review");
  const first = await reservePrivateWorkflowSalt(
    h.context,
    h.presence.workspace.id,
    jobId,
  );
  const replay = await reservePrivateWorkflowSalt(
    h.context,
    h.presence.workspace.id,
    jobId,
  );
  const anotherJobId = randomUUID();
  await createJob(anotherJobId, "Other fictional fingerprint review");
  const another = await reservePrivateWorkflowSalt(
    h.context,
    h.presence.workspace.id,
    anotherJobId,
  );
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.deepEqual(replay, first);
  assert.notDeepEqual(another, first);
  const stored = await database.query(
    "select salt from public.signudoc_private_workflow_receipt_salts where workspace_id=$1 and job_id=$2",
    [h.presence.workspace.id, jobId],
  );
  assert.equal(stored.rowCount, 1);
  assert.deepEqual(stored.rows[0].salt, Buffer.from(first, "hex"));
});

test("new non-workflow acceptance uses one durable private nonce and replays its proof", async (t) => {
  const h = await harness();
  const accepted = input();
  t.after(async () => {
    await database.query(
      "delete from public.signudoc_private_agent_pilot_receipt_salts where workspace_id=$1",
      [h.presence.workspace.id],
    );
    await database.query(
      "delete from public.dual_agent_pilot_jobs where workspace_id=$1",
      [h.presence.workspace.id],
    );
    await database.query("delete from public.dual_workspaces where id=$1", [
      h.presence.workspace.id,
    ]);
  });
  const first = await recordPrivateAccepted(h.context, h.presence, accepted);
  assert.ok(first.privateProof);
  assert.deepEqual(
    first.privateProof!.acceptance,
    { ...accepted, jobId: "catalogue-100" },
  );
  assert.deepEqual(
    (await database.query(
      "select input from public.dual_agent_pilot_jobs where workspace_id=$1 and run_id=$2 and catalogue_job_id='catalogue-100'",
      [h.presence.workspace.id, accepted.runId],
    )).rows[0].input.kind,
    "private-agent-pilot-receipt",
  );
  const replay = await recordPrivateAccepted(h.context, h.presence, accepted);
  assert.deepEqual(replay, first);
  await verifyPrivatePilotProof(
    first.privateProof!,
    h.presence.workspace.walletAddress!,
    createPublicReader(h.context),
  );
  const salt = await reservePrivatePilotSalt(
    h.context,
    h.presence.workspace.id,
    accepted.runId,
    "catalogue-100",
  );
  assert.equal(salt, first.privateProof!.salt);
});

for (const mode of ["legacy", "fingerprint"] as const) {
  test(
    mode +
      " workflow receipt verifies and replays without further native writes",
    async (t) => {
      const h = await harness();
      const { context, presence } = h;
      const workspace = presence.workspace;
      t.after(async () => {
        await database.query(
          "delete from public.dual_agent_pilot_jobs where workspace_id=$1",
          [workspace.id],
        );
        await database.query("delete from public.dual_workspaces where id=$1", [
          workspace.id,
        ]);
      });
      const requestedWorkflow = workflowBinding.parse({
        definition: {
          version: 1,
          revision: 2,
          id: "scope-check",
          title: "Scope check",
          inputs: [
            { name: "agreed", type: "number" },
            { name: "proposed", type: "number" },
          ],
          outputs: [{ name: "change", type: "number" }],
          assertions: [
            {
              kind: "subtract",
              output: "change",
              minuend: "proposed",
              subtrahend: "agreed",
            },
          ],
        },
        inputs: { agreed: 125000, proposed: 185000 },
        ...(mode === "fingerprint" ? { receiptVisibility: mode } : {}),
      });
      const { jobId, invitationUrl } = await createPrivateJob(context, {
        workspaceId: workspace.id,
        jobId: randomUUID(),
        requesterName: "Fictional buyer",
        sellerName: "Fictional reviewer",
        sellerEmail: "reviewer@example.test",
        title: "Scope review",
        request: "Compare these totals.",
        deliverable: "Return the difference.",
        criteria: ["All amounts are minor units."],
        deadline: "2099-01-01",
        pricing: "unpaid",
        workflow: requestedWorkflow,
      });
      if (mode === "legacy")
        await database.query(
          "update private_agent_jobs set brief=brief #- '{workflow,receiptVisibility}' where job_id=$1",
          [jobId],
        );
      const workflow = (await readPrivateJob(context, workspace.id, jobId))
        .brief.workflow;
      assert(workflow);
      assert.equal(
        workflow.receiptVisibility,
        mode === "fingerprint" ? "fingerprint" : undefined,
      );
      const key = generateKeyPairSync("ed25519");
      const publicKey = key.publicKey
        .export({ type: "spki", format: "pem" })
        .toString();
      const ownerRoom = () => readPrivateJob(context, workspace.id, jobId);
      const signed = (
        operation: string,
        body: Record<string, unknown>,
        expectedVersion: number | null,
      ) => {
        const envelope = {
          protocol: privateJobProtocol,
          jobId,
          publicKey,
          issuedAt: context.now(),
          requestId: randomUUID(),
          expectedVersion,
          operation,
          body,
        };
        return {
          ...envelope,
          signature: sign(
            null,
            Buffer.from(canonicalJson(envelope)),
            key.privateKey,
          ).toString("base64"),
        };
      };
      await sellerPrivateJob(
        context,
        jobId,
        signed("open", {}, null),
        new URL(invitationUrl, "https://signudoc.test").hash.slice(8),
      );
      const version = (await ownerRoom()).version;
      await assert.rejects(
        sellerPrivateJob(
          context,
          jobId,
          signed(
            "quote",
            {
              amountMinor: 185000,
              currency: "AUD",
              terms: "Approve the revision",
            },
            version,
          ),
          null,
        ),
      );
      const bytes = Buffer.from(
        JSON.stringify({
          workflowSha256: await workflowSha256(workflow),
          outputs: { change: 60000 },
        }),
      );
      const hash = createHash("sha256").update(bytes).digest("hex");
      const deliver = signed(
        "deliver",
        {
          filename: "review.json",
          sha256: hash,
          contentBase64: bytes.toString("base64"),
        },
        version,
      );
      await sellerPrivateJob(context, jobId, deliver, null);
      const reviewed = await ownerRoom();
      const accept = {
        operation: "accept_delivery",
        requestId: randomUUID(),
        expectedVersion: reviewed.version,
        body: { deliveryId: deliver.requestId, sha256: hash },
      };
      const authority = async () => ({
        workspaceName: workspace.organizationName,
        organizationId: workspace.organizationId,
        ownerWalletId: workspace.walletId,
      });
      const acceptOnce = async () =>
        buyerPrivateJob(context, workspace.id, jobId, accept, authority);
      await acceptOnce();
      const final = await ownerRoom();
      const claim = acceptedWorkflowClaim(final);
      const file = await readBuyerFile(
        context,
        workspace.id,
        jobId,
        claim.delivery.requestId,
      );
      await checkWorkflowAnswer(
        claim,
        Buffer.from(file.contentBase64, "base64"),
      );
      const issuer = workspace.walletAddress!;
      const salt =
        mode === "fingerprint"
          ? await reservePrivateWorkflowSalt(context, workspace.id, jobId)
          : null;
      const input = salt
        ? privateWorkflowNativeInput(claim, issuer, salt)
        : workflowNativeInput(claim);
      const native = await recordAccepted(context, presence, input);
      const writes = countWrites(h);
      await acceptOnce();
      assert.deepEqual(acceptedWorkflowClaim(await ownerRoom()), claim);
      const replay = await recordAccepted(context, presence, input);
      assert.deepEqual(replay, native);
      assert.deepEqual(countWrites(h), writes);
      const makeProof = (receipt: typeof native) =>
        salt
          ? privateWorkflowProof(issuer, claim, salt, receipt)
          : workflowProof(issuer, claim, receipt);
      const proof = makeProof(native);
      assert.equal(JSON.stringify(makeProof(replay)), JSON.stringify(proof));
      const reader = createPublicReader(context);
      assert.equal(
        (await verifyWorkflowProof(proof, bytes, issuer, reader)).objectId,
        native.objectId,
      );
      await assert.rejects(
        verifyWorkflowProof(proof, Buffer.from("{}"), issuer, reader),
      );
      await assert.rejects(
        verifyWorkflowProof(proof, bytes, "0x" + "1".repeat(40), reader),
      );
      const altered = structuredClone(proof);
      altered.claim.workflow.inputs.agreed = 0;
      await assert.rejects(verifyWorkflowProof(altered, bytes, issuer, reader));
    },
  );
}

test("uses the owner's inventory when Dual refuses the pilot template name filter", async () => {
  const h = await harness();
  h.standIn.inject({ method: "GET", path: /^\/templates$/ }, { status: 400 });
  const accepted = input();
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  assert.ok(receipt.objectId);
  assert.ok(
    h.standIn.requests.some(
      (r) =>
        r.method === "GET" &&
        r.path === "/templates" &&
        new URLSearchParams(r.search).get("org_id") ===
          h.presence.workspace.organizationId,
    ),
  );
  assert.deepEqual(
    await recordAccepted(h.context, h.presence, accepted),
    receipt,
  );
  assert.deepEqual(countWrites(h), [1, 1]);
});

test("records at nonzero native nonce, returns exact receipt, replay is read-only, conflicting input fails closed", async () => {
  const h = await harness(),
    accepted = input();
  h.standIn.bumpNonce(h.presence.workspace.walletAddress!);
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  assert.equal(receipt.nonce, 1);
  assert.deepEqual(countWrites(h), [1, 1]);
  assert.deepEqual(
    await recordAccepted(h.context, h.presence, accepted),
    receipt,
  );
  assert.deepEqual(
    await readAcceptedReceipt(h.context, h.presence, accepted.runId),
    receipt,
  );
  assert.deepEqual(countWrites(h), [1, 1]);
  await assert.rejects(
    () =>
      recordAccepted(h.context, h.presence, {
        ...accepted,
        deliverySha256: "f".repeat(64),
      }),
    /different acceptance/,
  );
  assert.deepEqual(countWrites(h), [1, 1]);
  const stored = await database.query(
    "select input,receipt,nonce from public.dual_agent_pilot_jobs where run_id=$1",
    [accepted.runId],
  );
  assert.equal(stored.rows[0].input.jobId, "catalogue-100");
  assert.deepEqual(stored.rows[0].receipt, receipt);
});

test("recovers lost template response by exact name without a second creation", async () => {
  const h = await harness(),
    accepted = input();
  h.standIn.inject({ method: "POST", path: /^\/templates$/ }, "network", {
    afterProcessing: true,
  });
  await assert.rejects(
    () => recordAccepted(h.context, h.presence, accepted),
    /lost/,
  );
  assert.deepEqual(countWrites(h), [1, 0]);
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  assert.ok(receipt.objectId);
  assert.deepEqual(countWrites(h), [1, 1]);
});

test("recovers lost mint response by original owner nonce with zero repeated writes", async () => {
  const h = await harness(),
    accepted = input();
  h.standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
    afterProcessing: true,
  });
  await assert.rejects(
    () => recordAccepted(h.context, h.presence, accepted),
    /lost/,
  );
  assert.deepEqual(countWrites(h), [1, 1]);
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  assert.ok(receipt.actionId);
  assert.deepEqual(countWrites(h), [1, 1]);
});

test("uncertain absent template and mint never become permission to retry", async () => {
  for (const path of [/^\/templates$/, /^\/ebus\/execute$/]) {
    const h = await harness(),
      accepted = input();
    h.standIn.inject({ method: "POST", path }, "network");
    await assert.rejects(() => recordAccepted(h.context, h.presence, accepted));
    const before = countWrites(h);
    await assert.rejects(
      () => recordAccepted(h.context, h.presence, accepted),
      /uncertain|not uniquely visible/,
    );
    assert.deepEqual(countWrites(h), before);
  }
});

test("commits immutable intent and each dispatch claim before the network call", async () => {
  const h = await harness(),
    accepted = input();
  const fetchImpl = h.context.transport.fetch!;
  let templateClaim = false,
    mintClaim = false;
  h.context.transport.fetch = async (request, init) => {
    const url = new URL(String(request));
    if (
      init?.method === "POST" &&
      ["/templates", "/ebus/execute"].includes(url.pathname)
    ) {
      const rows = await database.query(
        "select * from public.dual_agent_pilot_jobs where run_id=$1",
        [accepted.runId],
      );
      assert.equal(rows.rowCount, 1);
      assert.equal(
        rows.rows[0].input.finalAcceptanceEventHash,
        accepted.finalAcceptanceEventHash,
      );
      assert.equal(rows.rows[0].template_dispatched, true);
      if (url.pathname === "/ebus/execute") {
        assert.equal(typeof rows.rows[0].nonce, "number");
        mintClaim = true;
      } else templateClaim = true;
    }
    return fetchImpl(request, init);
  };
  await recordAccepted(h.context, h.presence, accepted);
  assert.equal(templateClaim, true);
  assert.equal(mintClaim, true);
});

test("competing process cannot submit while owner lock is held", async () => {
  const h = await harness(),
    accepted = input();
  await withPilotLock(
    h.context,
    h.presence.workspace.walletAddress!,
    async () => {
      await assert.rejects(
        () => recordAccepted(h.context, h.presence, accepted),
        /Another pilot record/,
      );
    },
  );
  assert.deepEqual(countWrites(h), [0, 0]);
  await recordAccepted(h.context, h.presence, accepted);
  assert.deepEqual(countWrites(h), [1, 1]);
});

test("unpaid museum acceptance uses its own immutable job identity and exact readback", async () => {
  const h = await harness(),
    accepted = { ...input(), jobId: "museum-attribution" as const };
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  assert.deepEqual(
    await readAcceptedReceipt(
      h.context,
      h.presence,
      accepted.runId,
      "museum-attribution",
    ),
    receipt,
  );
  assert.equal(
    await readAcceptedReceipt(
      h.context,
      h.presence,
      accepted.runId,
      "catalogue-100",
    ),
    null,
  );
});

test("tampered public evidence fails replay without new writes", async () => {
  const h = await harness(),
    accepted = input();
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  h.standIn.smartObjects.get(receipt.objectId)!.custom.delivery_sha256 =
    "f".repeat(64);
  await assert.rejects(
    () => recordAccepted(h.context, h.presence, accepted),
    /does not exactly match/,
  );
  assert.deepEqual(countWrites(h), [1, 1]);
});

test("explicit refusal permits a later attempt while retaining its original attempt evidence", async () => {
  const h = await harness(),
    accepted = input();
  h.standIn.inject(
    { method: "POST", path: /^\/ebus\/execute$/ },
    { status: 429 },
  );
  await assert.rejects(() => recordAccepted(h.context, h.presence, accepted));
  const rows = await database.query(
    "select nonce,attempts from public.dual_agent_pilot_jobs where run_id=$1",
    [accepted.runId],
  );
  assert.equal(rows.rows[0].nonce, null);
  assert.equal(rows.rows[0].attempts.length, 1);
  const receipt = await recordAccepted(h.context, h.presence, accepted);
  assert.ok(receipt.objectId);
  assert.deepEqual(countWrites(h), [1, 2]); // First HTTP request was definitively refused.
  assert.equal(h.standIn.smartObjects.size, 1);
});

test("owner identity mismatch refuses before reserving or mutating", async () => {
  const h = await harness(),
    accepted = input();
  const changed = {
    ...h.presence,
    workspace: {
      ...h.presence.workspace,
      walletAddress: "0x" + "9".repeat(40),
    },
  };
  await assert.rejects(
    () => recordAccepted(h.context, changed, accepted),
    /not the one this workspace/,
  );
  assert.deepEqual(countWrites(h), [0, 0]);
  const rows = await database.query(
    "select 1 from public.dual_agent_pilot_jobs where run_id=$1",
    [accepted.runId],
  );
  assert.equal(rows.rowCount, 0);
});
