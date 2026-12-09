import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import {
  receiptFingerprint,
  verifyReceipt,
} from "../public/verify/statement/receipt.mjs";
import {
  issuedStatementProof,
  readDocumentRequest,
  recentDocuments,
  reserveDocument,
} from "../src/lib/demo-statement/journal.ts";
import {
  issueDemoStatement,
  issueDocument,
  reviewDocumentFees,
} from "../src/lib/demo-statement/service.ts";
import { openTestDatabase } from "../src/lib/db/test-database.ts";
import { senderPresence } from "../src/lib/dual-tenant/authority.ts";
import { callTenantDual } from "../src/lib/dual-tenant/client.ts";
import { tenantContextFrom } from "../src/lib/dual-tenant/context.ts";
import { readWorkspaceMode } from "../src/lib/dual-workspace/config.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../src/lib/dual-workspace/flow.ts";
import { workspaceNetworkOrigin } from "../src/lib/dual-workspace/protocol.ts";
import { DualStandIn } from "../src/lib/dual-workspace/stand-in.ts";

test("Mainnet issuance reviews exact issuer-held bytes and reconciles without a second charge", async (t) => {
  const databaseUrl = new URL(
    process.env.E2E_DATABASE_URL ??
      "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e",
  );
  assert.match(databaseUrl.protocol, /^postgres(?:ql)?:$/);
  assert.ok(
    ["127.0.0.1", "[::1]", "localhost"].includes(databaseUrl.hostname) &&
      !databaseUrl.search,
  );
  databaseUrl.pathname = "/signudoc_mainnet_document_issuance_e2e";
  process.env.E2E_DATABASE_URL = databaseUrl.href;
  process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
  process.env.STORAGE_DRIVER = "local";
  process.env.STORAGE_LOCAL_DIR = join(
    tmpdir(),
    `signudoc-mainnet-document-issuance-e2e-${databaseUrl.port || "5432"}`,
  );
  const mode = readWorkspaceMode({
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_NETWORK: "mainnet",
    DUAL_WORKSPACE_SECRET: "disposable-mainnet-document-stand-in-only",
    DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:3100",
    DUAL_WORKSPACES: "on",
  });
  assert.equal(mode.state, "on");
  const database = await openTestDatabase();

  const provider = new DualStandIn({
    network: "mainnet",
    bases: mode.config.bases,
  });
  const feeUrl = new URL(
    workspaceNetworkOrigin(provider.bases) + "/public/network/fees",
  );
  const rate = {
    total_fee: "0.01",
    total_fee_wei: "10000000000000000",
    token_price: "1.00",
  };
  let pricingAvailable = true;
  const transport = {
    bases: provider.bases,
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === feeUrl.pathname) {
        assert.equal(url.origin, feeUrl.origin);
        assert.equal(request.method, "GET");
        assert.equal(request.headers.get("authorization"), null);
        return pricingAvailable
          ? Response.json(rate)
          : new Response(null, { status: 503 });
      }
      return provider.fetch(request);
    }) satisfies typeof fetch,
    limits: {
      attempts: 1,
      backoffMs: [],
      maxResponseBytes: 256_000,
      timeoutMs: 1000,
    },
  };
  const context = tenantContextFrom(
    { ...mode.config, bases: provider.bases },
    {
      database,
      transport,
      workspace: {
        config: mode.config,
        database,
        transport,
        now: Date.now,
        sleep: async () => {},
      },
    },
  );
  const email = `mainnet-issuance-${randomUUID()}@example.test`;
  const organizationName = "Fictional Example Workspace";
  const signup = await startSignup(context.workspace, null, {
    consent: true,
    email,
    organizationName,
  });
  assert.ok(signup.session);
  const { token } = signup.session;
  await confirmEmail(context.workspace, token, {
    code: provider.latestCode(email, "confirm"),
  });
  const created = await createOrganization(context.workspace, token, {
    confirm: true,
    organizationName,
  });
  assert.equal(created.view.step, "active");
  const presence = await senderPresence(context, token);
  const { id: workspaceId, organizationId, walletAddress } = presence.workspace;
  assert.ok(walletAddress);
  const organization = provider.organization(organizationId);
  assert.ok(organization);
  organization.balances.mainnet = BigInt("100000000000000000000");
  const issuer = {
    kind: "demo",
    status: "active",
    network: "dual-mainnet",
    name: "Fictional Transcript Test",
    organizationId,
    wallet: walletAddress.toLowerCase(),
    domain: "demo.example.test",
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    validUntil: new Date(Date.now() + 3600_000).toISOString(),
  };
  t.after(async () => {
    await database.query(
      "delete from signudoc_mainnet_operation_fee_reviews where workspace_id=$1",
      [workspaceId],
    );
    await database.query(
      "delete from signudoc_demo_statements where workspace_id=$1",
      [workspaceId],
    );
    await database.query("delete from dual_workspaces where id=$1", [
      workspaceId,
    ]);
    await database.end();
  });
  const paid = () => [
    provider.count("mainnet", "POST", /^\/templates$/),
    provider.count("mainnet", "POST", /^\/ebus\/execute$/),
    provider.count("mainnet", "POST", /^\/api-keys$/),
  ];
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Fictional transcript. No official student record.");
  const original = await pdf.save();
  const sha256 = (bytes: Uint8Array | string) =>
    createHash("sha256").update(bytes).digest("hex");
  const fileSha256 = sha256(original);
  const draft = {
    requestId: randomUUID(),
    documentType: "student-transcript",
    fileSha256,
    privateTitle: "Private transcript demo",
  };
  const openInOwnerBrowser = { allowMainnetOwnerApproval: true };
  const reviewBody = { action: "review_fees", ...draft };
  const review = () => reviewDocumentFees(context, presence, reviewBody);

  await assert.rejects(review(), { code: "not_found" });
  process.env.SIGNUDOC_MAINNET_ISSUERS = JSON.stringify([
    { ...issuer, wallet: "0x" + "b".repeat(40) },
  ]);
  await assert.rejects(review(), { code: "not_found" });
  process.env.SIGNUDOC_MAINNET_ISSUERS = JSON.stringify([issuer]);
  pricingAvailable = false;
  await assert.rejects(review(), { code: "not_ready" });
  pricingAvailable = true;
  const synopsis = (await review()).mainnetReview;
  assert.equal(synopsis.organizationId, organizationId);
  assert.equal(synopsis.wallet, issuer.wallet);
  assert.equal(synopsis.networkFeeRate.baseUnitsPerAction, rate.total_fee_wei);
  assert.deepEqual(synopsis.limits, { templates: 1, mints: 1 });
  assert.deepEqual(paid(), [0, 0, 0]);
  assert.equal(
    await readDocumentRequest(
      database,
      workspaceId,
      draft.requestId,
      "mainnet",
    ),
    null,
  );

  const approved = {
    ...draft,
    confirm: true,
    mainnetReviewSha256: synopsis.digest,
  };
  await assert.rejects(
    issueDocument(context, presence, draft, openInOwnerBrowser),
    { code: "not_ready" },
  );
  await assert.rejects(issueDocument(context, presence, approved), {
    code: "forbidden",
  });
  await assert.rejects(
    issueDocument(
      context,
      presence,
      { ...approved, pdfBase64: Buffer.from(original).toString("base64") },
      openInOwnerBrowser,
    ),
    { code: "not_ready" },
  );
  await assert.rejects(
    issueDemoStatement(context, presence, {
      requestId: randomUUID(),
      closingBalanceCents: 1,
    }),
    { code: "not_found" },
  );
  for (const change of [
    { fileSha256: sha256("changed") },
    { documentType: "image-licence" },
    { requestId: randomUUID() },
    { privateTitle: "Changed title" },
  ]) {
    await assert.rejects(
      issueDocument(
        context,
        presence,
        { ...approved, ...change },
        openInOwnerBrowser,
      ),
      { code: "conflict" },
    );
  }
  rate.total_fee_wei = "11000000000000000";
  await assert.rejects(
    issueDocument(context, presence, approved, openInOwnerBrowser),
    { code: "conflict" },
  );
  rate.total_fee_wei = synopsis.networkFeeRate.baseUnitsPerAction;
  assert.deepEqual(paid(), [0, 0, 0]);

  const sandbox = await reserveDocument(
    database,
    workspaceId,
    {
      requestId: randomUUID(),
      documentType: "certificate",
      fileSha256,
      wallet: issuer.wallet,
      issuer: issuer.name,
    },
    Date.now(),
  );
  provider.inject(
    { method: "POST", path: /^\/ebus\/execute$/, plane: "mainnet" },
    "network",
    { afterProcessing: true },
  );
  const pending = await issueDocument(
    context,
    presence,
    approved,
    openInOwnerBrowser,
  );
  assert.equal(pending.status, "pending");
  assert.notEqual(pending.reference, sandbox.reference);
  assert.deepEqual(paid(), [1, 1, 0]);
  const aliasDraft = { ...draft, requestId: randomUUID() };
  const alias = (
    await reviewDocumentFees(context, presence, {
      action: "review_fees",
      ...aliasDraft,
    })
  ).mainnetReview;
  await assert.rejects(
    issueDocument(
      context,
      presence,
      { ...aliasDraft, confirm: true, mainnetReviewSha256: alias.digest },
      openInOwnerBrowser,
    ),
    { code: "duplicate_document" },
  );
  const result = await issueDocument(
    context,
    presence,
    { requestId: draft.requestId },
    openInOwnerBrowser,
  );
  assert.equal(result.status, "issued");
  assert.equal(result.reference, pending.reference);
  assert.equal(result.issuerHeld, true);
  assert.equal(result.statusAvailable, false);
  assert.equal(result.fileSha256, fileSha256);
  assert.ok("dualReferences" in result && result.dualReferences);
  assert.ok("actualMintFeeWei" in result && result.actualMintFeeWei);
  assert.deepEqual(paid(), [1, 1, 0]);
  assert.equal(await issuedStatementProof(database, result.reference), null);
  const proof = await issuedStatementProof(
    database,
    result.reference,
    "mainnet",
  );
  assert.ok(proof);
  assert.equal(proof.anchor.network, "dual-mainnet");
  assert.equal(proof.anchor.organizationId, organizationId);
  assert.equal(proof.anchor.owner, issuer.wallet);
  assert.equal(proof.anchor.actor, issuer.wallet);
  assert.equal(proof.anchor.objectId, result.dualReferences.objectId);
  assert.equal(proof.anchor.actionId, result.dualReferences.actionId);
  assert.equal(proof.anchor.templateId, result.dualReferences.templateId);
  assert.equal(proof.proof.fileSha256, fileSha256);
  assert.equal(
    await receiptFingerprint(proof.key, proof.proof),
    result.dualReferences.receiptFingerprint,
  );
  assert.equal(await verifyReceipt(proof.key, proof.proof, issuer.name), true);
  assert.equal(
    (
      await readDocumentRequest(
        database,
        workspaceId,
        draft.requestId,
        "mainnet",
      )
    )?.pdf_bytes,
    null,
  );
  assert.equal(
    (await recentDocuments(database, workspaceId, "recent", "mainnet"))[0]
      ?.reference,
    result.reference,
  );
  assert.equal(
    (await recentDocuments(database, workspaceId))[0]?.reference,
    sandbox.reference,
  );
  assert.deepEqual(
    await issueDocument(context, presence, approved, openInOwnerBrowser),
    result,
  );
  assert.deepEqual(paid(), [1, 1, 0]);
  assert.equal(provider.count("sandbox", "POST", /.*/), 0);

  // A document grant cannot invoke any unbound native write.
  const credential = {
    kind: "session" as const,
    organizationId,
    token: "unused",
  };
  const narrowed = {
    ...transport,
    mainnetOperationWrites: {
      organizationId,
      operation: "document_issuance",
      digest: synopsis.digest,
    },
  };
  const forbidden = await callTenantDual(
    "createTemplate",
    { credential, body: {} },
    narrowed,
  );
  assert.equal(forbidden.kind, "refused");
  assert.deepEqual(paid(), [1, 1, 0]);
});
