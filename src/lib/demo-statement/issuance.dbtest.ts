import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { PDFDocument } from "pdf-lib";
import type { Pool } from "pg";
import { createStatementVerifier, verifyIssuedDocumentDigest } from "../../../public/verify/statement/engine.mjs";
import { submitDocument } from "../../app/workspace/(console)/issue/document-input.ts";
import { issuerDeclarationPath } from "../../../public/verify/statement/issuer-identity.mjs";
import {
  receiptFingerprint,
  sandboxWorkspaceIssuerName,
  sandboxWorkspaceReceiptVersion,
  verifyReceipt,
} from "../../../public/verify/statement/receipt.mjs";
import { GET as sandboxDeclaration } from "../../app/.well-known/signudoc-issuer.json/route.ts";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  replaceTenantSeamsForTests,
  tenantContextFrom,
} from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { readWorkspaceMode } from "../dual-workspace/config.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  requestSignInCode,
  signIn,
  startSignup,
} from "../dual-workspace/flow.ts";
import {
  workspaceCookieName,
  type WorkspaceContext,
} from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import {
  manageWorkspaceMcpGrant,
  type WorkspaceMcpScope,
} from "../product-mcp/grants.ts";
import {
  assertDocumentSourceCanDispatch,
  issuedDocumentFile,
  issuedStatementFile,
  issuedStatementProof,
  readDocumentRequest,
  recentDocuments,
  recentStatements,
  reserveDocument,
} from "./journal.ts";
import { createDocumentFile } from "./document-pdf.ts";
import { DEMO_STATEMENT_ORGANIZATION, DEMO_STATEMENT_OWNER } from "./policy.ts";
import {
  documentHistoryItem,
  issueDemoStatement,
  issueDocument,
} from "./service.ts";

let database: Pool;
let h: Awaited<ReturnType<typeof harness>>;
const mcpSite = "http://127.0.0.1:3999";
const mcpEnvironment = {
  APP_URL: mcpSite,
  DUAL_WORKSPACES: "on",
  DUAL_WORKSPACE_NETWORK: "sandbox",
  DUAL_WORKSPACE_SECRET: "demo-bank-local-only-test-key-at-least-32-characters",
  DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:1",
  DUAL_WORKSPACE_FQDN_SUFFIX: "signudoc.test",
  VERCEL: "0",
};

before(async () => {
  database = await openTestDatabase();
  h = await harness();
});
after(async () => {
  if (h && database) {
    const workspaceId = h.presence.workspace.id;
    await database.query(
      "delete from public.signudoc_document_status_changes where workspace_id=$1",
      [workspaceId],
    );
    await database.query(
      "delete from public.signudoc_demo_statements where workspace_id=$1",
      [workspaceId],
    );
    await database.query("delete from public.dual_workspaces where id=$1", [
      workspaceId,
    ]);
  }
  await database?.end();
});

async function harness(fictionalIssuer = true) {
  const now = Date.now;
  const mode = readWorkspaceMode(mcpEnvironment);
  assert.equal(mode.state, "on");
  const standIn = new DualStandIn({
    bases: mode.config.bases,
    now,
    ...(fictionalIssuer && { fixtureOwner: {
      address: DEMO_STATEMENT_OWNER,
      organizationId: DEMO_STATEMENT_ORGANIZATION,
    } }),
  });
  const transport = {
    bases: standIn.bases,
    fetch: standIn.fetch,
    sleep: async () => {},
  };
  const workspace: WorkspaceContext = {
    config: mode.config,
    database,
    now,
    sleep: async () => {},
    transport,
  };
  const context = tenantContextFrom(workspace.config, {
    database,
    workspace,
    now,
    transport,
    sleep: async () => {},
    settleDelaysMs: [],
  });
  const email = `demo-bank-${randomUUID()}@example.test`;
  const organizationName = fictionalIssuer ? "First Quote Studio" : "Independent Test Workspace";
  const started = await startSignup(workspace, null, {
    consent: true,
    email,
    organizationName,
  });
  const token = started.session!.token;
  await confirmEmail(workspace, token, {
    code: standIn.latestCode(email, "confirm"),
  });
  const created = await createOrganization(workspace, token, {
    confirm: true,
    organizationName,
  });
  assert.equal(created.view.step, "active");
  const presence = await senderPresence(context, token);
  if (fictionalIssuer) {
    assert.equal(presence.workspace.walletAddress, DEMO_STATEMENT_OWNER);
    assert.equal(presence.workspace.organizationId, DEMO_STATEMENT_ORGANIZATION);
  }
  await claimFaucet(workspace, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: presence.workspace.organizationId,
  });
  return {
    email,
    standIn,
    context,
    presence,
    token,
    writes: () => [
      standIn.count("sandbox", "POST", /^\/templates$/),
      standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
    ],
  };
}

async function insertLegacyReservation(
  workspaceId: string,
  upload: Buffer,
  options: { createdAt: number; templateDispatched?: boolean },
) {
  const requestId = randomUUID();
  const reference = "SDOC-" + randomBytes(10).toString("hex").toUpperCase();
  const { bytes } = await createDocumentFile(
    upload,
    reference,
    "other",
    "First Quote Studio",
  );
  // Freeze an authentic pre-v3 receipt for the historical reservation, even
  // though the current PDF writer now emits hybrid receipts.
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const key = publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64");
  const fileSha256 = createHash("sha256").update(bytes).digest("hex");
  const issuer = "First Quote Studio";
  const message = Buffer.from(
    JSON.stringify([
      "signudoc-document-v2",
      issuer,
      reference,
      "other",
      fileSha256,
    ]),
  );
  const proof = {
    issuer,
    reference,
    documentType: "other",
    fileSha256,
    signature: sign("sha256", message, {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64"),
  };
  await database.query(
    `insert into public.signudoc_demo_statements (
       workspace_id, request_id, reference, document_type, upload_sha256, pdf_bytes,
       issuer_key, proof, fingerprint, created_at, publishing_wallet, template_dispatched
     ) values ($1,$2,$3,'other',$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      workspaceId,
      requestId,
      reference,
      createHash("sha256").update(upload).digest("hex"),
      bytes,
      key,
      proof,
      await receiptFingerprint(key, proof),
      options.createdAt,
      DEMO_STATEMENT_OWNER,
      options.templateDispatched ?? false,
    ],
  );
  return { requestId, reference };
}

test("Sandbox owner can reconcile lost template and mint responses without duplicate writes", async () => {
  const { standIn, context, presence, writes } = h;
  const input = { requestId: randomUUID(), closingBalanceCents: 712345 };
  const run = () => issueDemoStatement(context, presence, input);
  const workspaceId = presence.workspace.id;
  standIn.inject({ method: "POST", path: /^\/templates$/ }, "network", {
    afterProcessing: true,
  });
  const pending = await run();
  assert.equal(pending.status, "pending");
  assert.match(pending.reference, /^WCD-[A-F0-9]{20}$/);
  assert.deepEqual(writes(), [1, 0]);
  assert.equal(
    await issuedStatementFile(database, workspaceId, pending.reference),
    null,
  );
  assert.equal(await issuedStatementProof(database, pending.reference), null);

  standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
    afterProcessing: true,
  });
  assert.deepEqual(await run(), pending);
  assert.deepEqual(writes(), [1, 1]);
  assert.equal(await issuedStatementProof(database, pending.reference), null);

  standIn.historyLag = 1;
  assert.deepEqual(await run(), pending);
  standIn.historyLag = 0;
  const issued = await run();
  assert.equal(issued.status, "issued");
  assert.equal(issued.reference, pending.reference);
  assert.deepEqual(await run(), issued);
  assert.deepEqual(writes(), [1, 1]);
  await assert.rejects(
    issueDemoStatement(context, presence, { ...input, closingBalanceCents: 1 }),
    (error) => error instanceof TenantError && error.status === 409,
  );

  const file = await issuedStatementFile(
    database,
    workspaceId,
    issued.reference,
  );
  const evidence = await issuedStatementProof(database, issued.reference);
  assert.ok(file && evidence);
  assert.equal(
    await issuedStatementFile(database, "unrelated", issued.reference),
    null,
  );
  assert.equal(
    (await recentStatements(database, workspaceId))[0]?.request_id,
    input.requestId,
  );
  assert.equal(
    (await recentStatements(database, workspaceId))[0]?.issued,
    true,
  );
  assert.deepEqual(Object.keys(evidence).sort(), ["anchor", "key", "proof"]);
  assert.equal(
    evidence.proof.fileSha256,
    createHash("sha256").update(file.pdf_bytes).digest("hex"),
  );
  assert.equal(evidence.anchor.actor, DEMO_STATEMENT_OWNER);
  assert.ok(file.pdf_bytes.includes(issued.reference));
  assert.equal((await PDFDocument.load(file.pdf_bytes)).getPageCount(), 1);

  const verify = createStatementVerifier(evidence, (url, init) =>
    standIn.fetch(
      new URL(
        String(url).replace(
          "https://api-sandbox.dual.network",
          standIn.bases.sandbox,
        ),
      ),
      init,
    ),
  );
  assert.equal(
    (await verify(new File([Uint8Array.from(file.pdf_bytes)], "demo.pdf")))
      .status,
    "verified",
  );
  const altered = Buffer.concat([file.pdf_bytes, Buffer.from("\nchanged")]);
  assert.equal(
    (await verify(new File([Uint8Array.from(altered)], "changed.pdf"))).status,
    "changed",
  );

  await assert.rejects(
    database.query(
      "update public.signudoc_demo_statements set pdf_bytes=$1 where reference=$2",
      [altered, issued.reference],
    ),
    /issuance is immutable/,
  );
});

test("concurrent copies of a request share an immutable ref and later new requests get a fresh ref", async () => {
  const { context, presence, writes } = h;
  const before = writes();
  const input = { requestId: randomUUID(), closingBalanceCents: 0 };
  const run = () => issueDemoStatement(context, presence, input);
  const concurrent = await Promise.all([run(), run(), run()]);
  assert.equal(new Set(concurrent.map(({ reference }) => reference)).size, 1);
  const first = await run();
  assert.equal(first.status, "issued");
  assert.deepEqual(
    writes(),
    before.map((count) => count + 1),
  );

  const next = await issueDemoStatement(context, presence, {
    ...input,
    requestId: randomUUID(),
  });
  assert.equal(next.status, "issued");
  assert.notEqual(next.reference, first.reference);
  assert.deepEqual(
    writes(),
    before.map((count) => count + 2),
  );
});

test("scope and malformed amounts fail before a journal or native write", async () => {
  const { context, presence, writes } = h;
  const before = writes();
  const requestId = randomUUID();
  const input = { requestId, closingBalanceCents: 5 };
  const fail404 = (error: unknown) =>
    error instanceof TenantError && error.status === 404;
  await assert.rejects(
    issueDemoStatement(
      {
        ...context,
        transport: {
          ...context.transport,
          bases: { ...context.transport.bases, network: "mainnet" },
        },
      },
      presence,
      input,
    ),
    fail404,
  );
  await assert.rejects(
    issueDemoStatement(
      context,
      {
        ...presence,
        workspace: { ...presence.workspace, organizationId: "a".repeat(24) },
      },
      input,
    ),
    fail404,
  );
  for (const balance of [-1, 1.01, 100000001]) {
    await assert.rejects(
      issueDemoStatement(context, presence, {
        requestId,
        closingBalanceCents: balance,
      }),
      (error) => error instanceof TenantError && error.status === 400,
    );
  }
  assert.ok(
    !(await recentStatements(database, presence.workspace.id)).some(
      (row) => row.request_id === requestId,
    ),
  );
  assert.deepEqual(writes(), before);
});

test("generic PDF issuance resumes by ID alone and publishes only settled receipt metadata", async () => {
  const { context, presence, standIn, writes } = h;
  const before = writes();
  const workspaceId = presence.workspace.id;
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.setSubject("Original invoice subject");
  const upload = Buffer.from(await pdf.save());
  const requestId = randomUUID();
  const input = {
    requestId,
    documentType: "invoice",
    privateTitle: "The invoice is private",
    pdfBase64: upload.toString("base64"),
  };
  const resume = () => issueDocument(context, presence, { requestId });
  const hasStatus = (status: number) => (error: unknown) =>
    error instanceof TenantError && error.status === status;
  await assert.rejects(resume(), hasStatus(404));
  assert.deepEqual(writes(), before);

  standIn.inject({ method: "POST", path: /^\/templates$/ }, "network", {
    afterProcessing: true,
  });
  const pending = await issueDocument(context, presence, input);
  assert.equal(pending.status, "pending");
  assert.equal(pending.requestId, requestId);
  assert.equal(pending.documentType, "invoice");
  assert.match(pending.reference, /^SDOC-[A-F0-9]{20}$/);
  assert.equal(
    await issuedDocumentFile(database, workspaceId, pending.reference),
    null,
  );
  assert.equal(await issuedStatementProof(database, pending.reference), null);
  const pendingRow = (await recentDocuments(database, workspaceId)).find(
    (row) => row.request_id === requestId,
  );
  assert.ok(pendingRow);
  assert.equal(pendingRow.issued, false);
  const pendingJournal = await readDocumentRequest(
    database,
    workspaceId,
    requestId,
  );
  assert.ok(pendingJournal?.public_receipt_id);
  assert.match(pendingJournal.public_receipt_id, /^[a-f0-9]{32}$/);
  assert.equal(pendingRow.private_title, input.privateTitle);
  assert.equal(pendingRow.issued_at, null);
  assert.equal(pendingRow.dual_references, null);
  assert.ok(Number.isSafeInteger(pendingRow.created_at));
  assert.ok(
    !(await recentStatements(database, workspaceId)).some(
      ({ request_id }) => request_id === requestId,
    ),
  );
  await assert.rejects(
    issueDocument(context, presence, { ...input, documentType: "certificate" }),
    hasStatus(409),
  );
  const different = Buffer.concat([upload, Buffer.from("\n")]);
  await assert.rejects(
    issueDocument(context, presence, {
      ...input,
      pdfBase64: different.toString("base64"),
    }),
    hasStatus(409),
  );
  await assert.rejects(
    issueDemoStatement(context, presence, {
      requestId,
      closingBalanceCents: 0,
    }),
    hasStatus(409),
  );
  assert.deepEqual(writes(), [before[0]! + 1, before[1]]);

  standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
    afterProcessing: true,
  });
  assert.deepEqual(await resume(), pending);
  assert.equal(await issuedStatementProof(database, pending.reference), null);
  assert.deepEqual(writes(), [before[0]! + 1, before[1]! + 1]);

  const issued = await resume();
  assert.equal(issued.status, "issued");
  assert.equal(issued.reference, pending.reference);
  assert.equal(
    issued.downloadUrl,
    `/api/workspace/documents/${pending.reference}`,
  );
  assert.deepEqual(await resume(), issued);
  assert.deepEqual(await issueDocument(context, presence, input), issued);
  assert.deepEqual(writes(), [before[0]! + 1, before[1]! + 1]);

  const file = await issuedDocumentFile(
    database,
    workspaceId,
    issued.reference,
  );
  const evidence = await issuedStatementProof(database, issued.reference);
  assert.ok(file && evidence);
  assert.equal(
    (await PDFDocument.load(file.pdf_bytes)).getSubject(),
    "Original invoice subject",
  );
  assert.equal(
    await issuedDocumentFile(database, "another-workspace", issued.reference),
    null,
  );
  assert.equal(
    await issuedStatementFile(database, workspaceId, issued.reference),
    null,
  );
  assert.deepEqual(await recentDocuments(database, "another-workspace"), []);
  assert.deepEqual(Object.keys(evidence).sort(), ["anchor", "key", "proof"]);
  assert.deepEqual(Object.keys(evidence.proof).sort(), [
    "documentType",
    "fileSha256",
    "issuer",
    "postQuantumPublicKey",
    "postQuantumSignature",
    "receiptVersion",
    "reference",
    "signature",
    "signatureSuite",
  ]);
  assert.equal(evidence.proof.issuer, "First Quote Studio");
  assert.equal(evidence.proof.documentType, "invoice");
  assert.equal(
    evidence.proof.fileSha256,
    createHash("sha256").update(file.pdf_bytes).digest("hex"),
  );
  assert.equal(await verifyReceipt(evidence.key, evidence.proof), true);
  assert.equal(
    await verifyReceipt(evidence.key, {
      ...evidence.proof,
      documentType: "certificate",
    }),
    false,
  );
  assert.equal(evidence.anchor.actor, DEMO_STATEMENT_OWNER);
  const issuedRow = (await recentDocuments(database, workspaceId)).find(
    (row) => row.request_id === requestId,
  );
  assert.ok(issuedRow);
  const { objectId, actionId, templateId } = evidence.anchor;
  const [publicTemplate, publicObject, publicAction] = await Promise.all(
    [
      `/public/templates/${templateId}`,
      `/public/objects/${objectId}`,
      `/public/action-logs?id=${actionId}&limit=1`,
    ].map(async (path) => {
      const response = await standIn.fetch(standIn.bases.sandbox + path);
      assert.equal(response.status, 200);
      return response.json();
    }),
  );
  assert.equal(
    publicTemplate.name,
    `receipt-${pendingJournal.public_receipt_id}`,
  );
  assert.deepEqual(publicTemplate.object.metadata, { name: "Receipt" });
  assert.deepEqual(publicObject.metadata, { name: "Receipt" });
  assert.deepEqual(publicObject.custom, {
    fingerprint: await receiptFingerprint(evidence.key, evidence.proof),
    status_fingerprint: "",
  });
  const publication = JSON.stringify([
    publicTemplate,
    publicObject,
    publicAction,
  ]);
  for (const privateValue of [
    input.documentType,
    input.privateTitle,
    pending.reference,
    evidence.proof.fileSha256,
  ]) {
    assert.ok(!publication.includes(privateValue));
  }
  assert.equal(
    (await readDocumentRequest(database, workspaceId, requestId))
      ?.public_receipt_id,
    pendingJournal.public_receipt_id,
  );
  const historyItem = documentHistoryItem(issuedRow);
  assert.equal(historyItem.postQuantumReceipt, true);
  assert.deepEqual(historyItem.dualReferences, {
    objectId,
    actionId,
    templateId,
    receiptFingerprint: await receiptFingerprint(evidence.key, evidence.proof),
  });
  const incomplete = documentHistoryItem({
    ...issuedRow,
    dual_references: { ...historyItem.dualReferences, templateId: null },
  });
  assert.equal(incomplete.status, "issued");
  assert.equal("dualReferences" in incomplete, false);

  await assert.rejects(
    database.query(
      "update public.signudoc_demo_statements set document_type='certificate' where reference=$1",
      [issued.reference],
    ),
    /issuance is immutable/,
  );
  await assert.rejects(
    database.query(
      "update public.signudoc_demo_statements set upload_sha256=$1 where reference=$2",
      ["0".repeat(64), issued.reference],
    ),
    /issuance is immutable/,
  );
  const beforeInvalid = writes();
  for (const invalid of [
    { ...input, requestId: randomUUID(), documentType: "statements" },
    {
      ...input,
      requestId: randomUUID(),
      pdfBase64: file.pdf_bytes.toString("base64"),
    },
  ]) {
    await assert.rejects(
      issueDocument(context, presence, invalid),
      hasStatus(400),
    );
    await assert.rejects(
      issueDocument(context, presence, { requestId: invalid.requestId }),
      hasStatus(404),
    );
  }
  const existingBank = (await recentStatements(database, workspaceId))[0];
  assert.ok(existingBank);
  await assert.rejects(
    issueDocument(context, presence, { requestId: existingBank.request_id }),
    hasStatus(404),
  );
  assert.deepEqual(writes(), beforeInvalid);

  // The old request has no prepared mint. Its row survives, but checking its
  // original ID cannot begin a write after its same-source sibling completed.
  const shadow = await insertLegacyReservation(workspaceId, upload, {
    createdAt: pendingRow.created_at,
  });
  await assert.rejects(
    issueDocument(context, presence, { requestId: shadow.requestId }),
    {
      code: "duplicate_document",
      status: 409,
      message: `Another request already covers this file. Find ${issued.reference} in Recent documents.`,
    },
  );
  assert.equal(await issuedStatementProof(database, shadow.reference), null);
  assert.deepEqual(writes(), beforeInvalid);

  const newInput = { ...input, requestId: randomUUID() };
  const fresh = await issueDocument(context, presence, newInput);
  assert.equal(fresh.status, "issued");
  assert.equal(fresh.requestId, newInput.requestId);
  assert.notEqual(fresh.reference, issued.reference);
  assert.deepEqual(await resume(), issued);
  assert.deepEqual(
    writes(),
    beforeInvalid.map((count) => count + 1),
  );
  await database.query(
    `update public.signudoc_demo_statements
     set template_dispatched=true, template_id=$3, mint_nonce=$4
     where workspace_id=$1 and request_id=$2`,
    [workspaceId, shadow.requestId, randomBytes(12).toString("hex"), 1],
  );
  const displaced = await readDocumentRequest(
    database,
    workspaceId,
    shadow.requestId,
  );
  assert.equal(displaced?.mint_nonce, 1);
  assert.ok(displaced);
  await assert.rejects(
    assertDocumentSourceCanDispatch(database, {
      ...displaced,
      mint_nonce: null,
    }),
    { code: "duplicate_document", status: 409 },
  );
});

test("concurrent same-file reservations converge on one workspace request, including legacy reservations", async (t) => {
  const { presence, context, writes } = h;
  const workspaceId = presence.workspace.id;
  const otherWorkspaceId = randomUUID();
  const before = writes();
  t.after(() =>
    database.query(
      "delete from public.signudoc_demo_statements where workspace_id=$1",
      [otherWorkspaceId],
    ),
  );
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Fictional concurrent issuance");
  const upload = Buffer.from(await pdf.save());
  const input = {
    documentType: "invoice" as const,
    issuer: "First Quote Studio",
    privateTitle: "First private title",
    upload,
    wallet: DEMO_STATEMENT_OWNER,
  };
  const one = { ...input, requestId: randomUUID() };
  const two = {
    ...input,
    documentType: "certificate" as const,
    privateTitle: "Second private title",
    requestId: randomUUID(),
  };
  const [first, second] = await Promise.all([
    reserveDocument(database, workspaceId, one, context.now()),
    reserveDocument(database, workspaceId, two, context.now()),
  ]);
  assert.equal(first.request_id, second.request_id);
  assert.equal(first.reference, second.reference);
  assert.ok(first.public_receipt_id);
  assert.match(first.public_receipt_id, /^[a-f0-9]{32}$/);
  assert.equal(first.public_receipt_id, second.public_receipt_id);
  const alias = first.request_id === one.requestId ? two : one;
  assert.equal(
    (await readDocumentRequest(database, workspaceId, alias.requestId))
      ?.request_id,
    first.request_id,
  );
  assert.equal(
    await readDocumentRequest(database, otherWorkspaceId, alias.requestId),
    null,
  );
  const independent = await reserveDocument(
    database,
    otherWorkspaceId,
    alias,
    context.now(),
  );
  assert.notEqual(independent.reference, first.reference);
  assert.notEqual(independent.public_receipt_id, first.public_receipt_id);
  assert.equal(independent.request_id, alias.requestId);
  await assert.rejects(
    database.query(
      "update public.signudoc_demo_statements set public_receipt_id=$1 where workspace_id=$2 and request_id=$3",
      [randomBytes(16).toString("hex"), workspaceId, first.request_id],
    ),
    /public receipt ID is immutable/,
  );
  await assert.rejects(
    reserveDocument(
      database,
      workspaceId,
      { ...alias, privateTitle: "Changed private title" },
      context.now(),
    ),
    { status: 409 },
  );
  assert.deepEqual(writes(), before);

  // A historical second row may already have dispatched its template.
  // It should be resumed before initiating anything for the untouched row.
  const oneWeek = 7 * 24 * 60 * 60 * 1000;
  const legacy = await insertLegacyReservation(workspaceId, upload, {
    createdAt: context.now() - oneWeek,
    templateDispatched: true,
  });
  const untouched = await insertLegacyReservation(workspaceId, upload, {
    createdAt: context.now() - 2 * oneWeek,
  });
  const thirdId = randomUUID();
  const resumed = await reserveDocument(
    database,
    workspaceId,
    { ...input, requestId: thirdId },
    context.now(),
  );
  assert.equal(resumed.request_id, legacy.requestId);
  assert.equal(resumed.status_tracking, false);
  assert.equal(resumed.public_receipt_id, null);
  assert.equal(resumed.proof.receiptVersion, undefined);
  assert.equal(await verifyReceipt(resumed.issuer_key, resumed.proof), true);
  await assert.rejects(
    issueDocument(context, presence, { requestId: untouched.requestId }),
    {
      code: "duplicate_document",
      status: 409,
      message: `Another request already covers this file. Find ${legacy.reference} in Recent documents.`,
    },
  );
  assert.equal(
    (await readDocumentRequest(database, workspaceId, alias.requestId))
      ?.reference,
    first.reference,
  );
  const recorded = (await recentDocuments(database, workspaceId)).filter(
    (row) =>
      [first.reference, legacy.reference, untouched.reference].includes(
        row.reference,
      ),
  );
  assert.deepEqual(
    new Set(recorded.map((row) => row.request_id)),
    new Set([first.request_id, legacy.requestId, untouched.requestId]),
  );
  assert.deepEqual(writes(), before);
});

test("issuer-held proof recovery keeps the exact original digest separate from hosted copies", async () => {
  const { context, presence, standIn, writes } = h;
  const workspaceId = presence.workspace.id;
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Fictional document for issuer-held proof only");
  const upload = Buffer.from(await pdf.save());
  const fileSha256 = createHash("sha256").update(upload).digest("hex");
  const hostedId = randomUUID();
  const hosted = await reserveDocument(
    database,
    workspaceId,
    {
      requestId: hostedId,
      documentType: "other",
      issuer: "First Quote Studio",
      wallet: DEMO_STATEMENT_OWNER,
      upload,
    },
    context.now(),
  );
  assert.equal(hosted.issuer_held, false);
  assert.notEqual(hosted.proof.fileSha256, fileSha256);
  const input = {
    requestId: randomUUID(),
    documentType: "student-transcript",
    fileSha256: fileSha256.toUpperCase(),
    privateTitle: "Original kept by issuer",
  };
  const before = writes();
  standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
    afterProcessing: true,
  });
  const pending = await issueDocument(context, presence, input);
  assert.equal(pending.status, "pending");
  assert.equal(pending.issuerHeld, true);
  assert.equal(pending.fileSha256, fileSha256);
  assert.equal("downloadUrl" in pending, false);
  assert.notEqual(pending.reference, hosted.reference);
  assert.equal(await issuedStatementProof(database, pending.reference), null);
  const reserved = await readDocumentRequest(
    database,
    workspaceId,
    pending.requestId,
  );
  assert.ok(reserved);
  assert.equal(reserved.pdf_bytes, null);
  assert.equal(reserved.issuer_held, true);
  assert.equal(reserved.proof.fileSha256, fileSha256);
  assert.equal(await verifyReceipt(reserved.issuer_key, reserved.proof), true);
  assert.equal(
    await readDocumentRequest(database, "another-workspace", pending.requestId),
    null,
  );
  await assert.rejects(
    database.query(
      "update public.signudoc_demo_statements set issuer_held=false, pdf_bytes=$1 where reference=$2",
      [upload, pending.reference],
    ),
    /issuance is immutable/,
  );

  for (const rejected of [
    { requestId: hostedId, fileSha256 },
    { requestId: pending.requestId, pdfBase64: upload.toString("base64") },
  ]) {
    await assert.rejects(issueDocument(context, presence, rejected), {
      status: 409,
    });
  }
  await assert.rejects(
    issueDocument(context, presence, {
      ...input,
      pdfBase64: upload.toString("base64"),
    }),
    { status: 400 },
  );
  assert.deepEqual(
    writes(),
    before.map((count) => count + 1),
  );

  const pendingUpload = await reserveDocument(
    database,
    workspaceId,
    {
      requestId: randomUUID(),
      documentType: "certificate",
      issuer: "First Quote Studio",
      wallet: DEMO_STATEMENT_OWNER,
      upload,
    },
    context.now(),
  );
  assert.equal(pendingUpload.request_id, hostedId);
  const alias = { ...input, requestId: randomUUID(), fileSha256 };
  const issued = await issueDocument(context, presence, alias);
  assert.deepEqual(issued, {
    ...pending,
    status: "issued",
    statusAvailable: true,
    resumedFromRequestId: alias.requestId,
  });
  assert.deepEqual(
    await issueDocument(context, presence, { requestId: alias.requestId }),
    issued,
  );
  assert.deepEqual(
    writes(),
    before.map((count) => count + 1),
  );
  const settled = await issuedStatementProof(database, pending.reference);
  assert.ok(settled);
  assert.equal(settled.issuerHeld, true);
  assert.deepEqual(settled.proof, reserved.proof);
  assert.equal(
    await receiptFingerprint(settled.key, settled.proof),
    reserved.fingerprint,
  );
  assert.equal(
    await issuedDocumentFile(database, workspaceId, pending.reference),
    null,
  );
  const recent = (await recentDocuments(database, workspaceId)).find(
    (row) => row.reference === pending.reference,
  );
  assert.ok(recent);
  const history = documentHistoryItem(recent);
  assert.equal(history.postQuantumReceipt, true);
  assert.equal(history.issuerHeld, true);
  assert.equal(history.fileSha256, fileSha256);
  assert.equal(
    history.dualReferences?.receiptFingerprint,
    reserved.fingerprint,
  );
  assert.equal("downloadUrl" in history, false);
  const issuedHosted = await issueDocument(context, presence, {
    requestId: hostedId,
  });
  assert.equal(issuedHosted.status, "issued");
  assert.ok(issuedHosted.downloadUrl);
  assert.equal("issuerHeld" in issuedHosted, false);
  assert.equal("fileSha256" in issuedHosted, false);
  assert.equal(
    (await issuedStatementProof(database, hosted.reference))?.issuerHeld,
    undefined,
  );
});

test("issuer-held images issue the existing detached receipt without persisting original bytes", async () => {
  const { context, presence, writes } = h;
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jg6gAAAAASUVORK5CYII=",
    "base64",
  );
  const requestId = randomUUID();
  const fileSha256 = createHash("sha256").update(bytes).digest("hex");
  const input = { requestId, documentType: "construction-inspection" };
  const before = writes();
  await assert.rejects(
    issueDocument(context, presence, { ...input, pdfBase64: bytes.toString("base64") }),
    { status: 400 },
  );
  assert.deepEqual(writes(), before);

  const issued = await issueDocument(context, presence, { ...input, fileSha256 });
  assert.equal(issued.status, "issued");
  assert.equal(issued.issuerHeld, true);
  assert.equal("downloadUrl" in issued, false);
  const row = await readDocumentRequest(database, presence.workspace.id, requestId);
  const evidence = await issuedStatementProof(database, issued.reference);
  assert.ok(row?.anchor && evidence);
  assert.equal(row.pdf_bytes, null);
  assert.equal(evidence.issuerHeld, true);
  assert.equal(evidence.proof.fileSha256, fileSha256);
  assert.ok("documentType" in evidence.proof);
  assert.equal(evidence.proof.documentType, input.documentType);
  assert.equal(await receiptFingerprint(evidence.key, evidence.proof), row.fingerprint);
  assert.equal(await verifyReceipt(evidence.key, evidence.proof), true);
  assert.deepEqual(
    await issueDocument(context, presence, { requestId }),
    issued,
  );
});

test("separate workspace clients recover the same issuance and MCP verifies it", async (t) => {
  const { context, email, presence, standIn, token: ownerCookie, writes } = h;
  for (const [name, value] of Object.entries(mcpEnvironment)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const previousPool = replaceDbPoolForTests(database);
  replaceTenantSeamsForTests({
    fetch: standIn.fetch,
    now: context.now,
    sleep: context.sleep,
    settleDelaysMs: [],
  });
  t.after(() => {
    replaceTenantSeamsForTests({});
    if (previousPool) replaceDbPoolForTests(previousPool);
  });

  const hooks = registerHooks({
    resolve(specifier, info, next) {
      if (/^next\/[a-z-]+$/.test(specifier))
        return next(specifier + ".js", info);
      if (specifier.startsWith("@/"))
        return next(
          new URL("../../" + specifier.slice(2) + ".ts", import.meta.url).href,
          info,
        );
      return next(specifier, info);
    },
  });
  t.after(() => hooks.deregister());
  const mcp = await import("../../app/api/mcp/route.ts");
  const documentsRoute =
    await import("../../app/api/workspace/documents/route.ts");
  const documentDownloadRoute =
    await import("../../app/api/workspace/documents/[reference]/route.ts");
  const proofRoute =
    await import("../../app/api/verify/statement/[reference]/route.ts");

  const statusRoute =
    await import("../../app/api/verify/statement/[reference]/status/route.ts");

  async function grant(scope: WorkspaceMcpScope) {
    const request = new Request(mcpSite + "/api/workspace/agent-access", {
      method: "POST",
      headers: {
        cookie: `${workspaceCookieName(context.workspace.config)}=${ownerCookie}`,
        origin: mcpSite,
      },
    });
    const result = await manageWorkspaceMcpGrant(request, context, presence, {
      action: "create",
      id: randomUUID(),
      name: "Fictional document issuer MCP client",
      expectedWorkspace: presence.workspace.id,
      scopes: [scope],
      minutes: 15,
    });
    assert.ok("grant" in result && result.grant);
    assert.deepEqual(result.grant.scopes, [scope]);
    return result.token;
  }

  async function connect(token?: string) {
    const client = new Client({ name: "document-issuer-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(
      new URL("/api/mcp", mcpSite),
      {
        requestInit: {
          headers: token ? { authorization: "Bearer " + token } : {},
        },
        fetch: (input, init) => {
          const request = new Request(input, init);
          assert.equal(request.headers.has("cookie"), false);
          assert.equal(request.headers.has("authorization"), !!token);
          return mcp.POST(request);
        },
      },
    );
    t.after(() => client.close());
    await client.connect(transport);
    return client;
  }

  async function invoke(
    client: Client,
    name: string,
    arguments_: Record<string, unknown> = {},
  ) {
    return CallToolResultSchema.parse(
      await client.callTool({ name, arguments: arguments_ }),
    );
  }
  async function call(
    client: Client,
    name: string,
    args?: Record<string, unknown>,
  ) {
    const result = await invoke(client, name, args);
    assert.ok(
      !result.isError && result.structuredContent,
      JSON.stringify(result),
    );
    return result.structuredContent;
  }

  function browserRequest(token: string): typeof fetch {
    return (path, options) => {
      const headers = new Headers(options?.headers);
      headers.set(
        "cookie",
        `${workspaceCookieName(context.workspace.config)}=${token}`,
      );
      headers.set("origin", mcpSite);
      return documentsRoute.POST(
        new Request(new URL(String(path), mcpSite), { ...options, headers }),
      );
    };
  }

  const issuer = await connect(await grant("documents:issue"));
  const reader = await connect(await grant("workspace:read"));
  const anonymous = await connect();
  const before = writes();
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Fictional workshop completion certificate");
  const upload = Buffer.from(await pdf.save());
  const requestId = randomUUID();
  const input = {
    requestId,
    pdfBase64: upload.toString("base64"),
  };
  for (const client of [reader, anonymous]) {
    const denied = await invoke(client, "issue_document", input);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.code, "forbidden");
  }
  assert.equal(
    (await invoke(issuer, "get_connection_identity")).structuredContent?.code,
    "forbidden",
  );
  assert.equal(
    (await invoke(issuer, "resume_document_issuance", { requestId }))
      .structuredContent?.code,
    "not_found",
  );
  assert.deepEqual(writes(), before);

  standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
    afterProcessing: true,
  });
  const signal = new AbortController().signal;
  const firstBrowser = await submitDocument(
    { requestId, documentType: "other", status: "pending" },
    signal,
    input.pdfBase64,
    browserRequest(ownerCookie),
  );
  assert.equal(firstBrowser.state, "ready");
  const pending = firstBrowser.issue;
  const reference = String(pending.reference);
  assert.match(reference, /^SDOC-[A-F0-9]{20}$/);
  assert.equal(pending.status, "pending");
  assert.equal(pending.requestId, requestId);
  assert.equal(pending.documentType, "other");
  const oneWrite = before.map((count) => count + 1);
  assert.deepEqual(writes(), oneWrite);
  const pendingHistory = await call(issuer, "list_issued_documents");
  assert.ok(Array.isArray(pendingHistory.documents));
  const pendingEntry = pendingHistory.documents.find(
    (document) => document.requestId === requestId,
  );
  assert.equal(pendingEntry?.status, "pending");
  assert.equal("dualReferences" in pendingEntry, false);
  assert.equal(
    (await invoke(issuer, "read_issued_document", { reference }))
      .structuredContent?.code,
    "not_found",
  );

  const signInChallenge = await requestSignInCode(context.workspace, null, {
    email,
  });
  const secondSession = await signIn(
    context.workspace,
    signInChallenge.session!.token,
    { code: standIn.latestCode(email, "otp") },
  );
  assert.equal(secondSession.view.step, "active");
  const secondCookie = secondSession.session!.token;
  assert.notEqual(secondCookie, ownerCookie);
  assert.equal(
    (await senderPresence(context, secondCookie)).workspace.id,
    presence.workspace.id,
  );
  const secondBrowser = {
    requestId: randomUUID(),
    documentType: "certificate",
    privateTitle: "Alternate private title",
    status: "pending",
  } as const;
  const sendBrowserRequest = browserRequest(secondCookie);
  let lostResult;
  await assert.rejects(
    submitDocument(
      secondBrowser,
      signal,
      input.pdfBase64,
      async (path, options) => {
        const response = await sendBrowserRequest(path, options);
        assert.equal(response.status, 200);
        lostResult = await response.json();
        throw new TypeError("Browser disconnects before receiving the reply");
      },
    ),
    /disconnects/,
  );
  const issued = await call(issuer, "resume_document_issuance", { requestId });
  assert.equal(issued.status, "issued");
  assert.equal(issued.reference, reference);
  const { verifierUrl, ...issuedStatus } = issued;
  assert.equal(
    new URL(String(verifierUrl)).searchParams.get("reference"),
    reference,
  );
  assert.deepEqual(lostResult, {
    ...issuedStatus,
    resumedFromRequestId: secondBrowser.requestId,
  });
  for (const payload of [undefined, undefined, input.pdfBase64]) {
    assert.deepEqual(
      await submitDocument(secondBrowser, signal, payload, sendBrowserRequest),
      { state: "ready", issue: issuedStatus },
    );
  }
  assert.equal(
    (
      await invoke(issuer, "issue_document", {
        requestId: secondBrowser.requestId,
        pdfBase64: input.pdfBase64,
        documentType: "other",
      })
    ).structuredContent?.code,
    "mismatch",
  );
  assert.deepEqual(
    await call(issuer, "resume_document_issuance", { requestId }),
    issued,
  );
  assert.deepEqual(await call(issuer, "issue_document", input), issued);
  assert.deepEqual(
    await call(issuer, "issue_document", { ...input, documentType: "other" }),
    issued,
  );
  assert.deepEqual(writes(), oneWrite);
  const publicReads = standIn.count("sandbox", "GET", /^\/public\//);
  const { documents } = await call(issuer, "list_issued_documents");
  assert.ok(Array.isArray(documents));
  assert.equal(
    documents.filter((document) => document.reference === reference).length,
    1,
  );
  assert.ok(
    !documents.some(
      (document) => document.requestId === secondBrowser.requestId,
    ),
  );
  const entry = documents.find((document) => document.reference === reference);
  const {
    rows: [historyRow],
  } = await database.query(
    "select created_at, anchor, fingerprint from public.signudoc_demo_statements where workspace_id=$1 and request_id=$2",
    [presence.workspace.id, requestId],
  );
  assert.deepEqual(entry, {
    requestId,
    reference,
    documentType: "other",
    status: "issued",
    downloadUrl: `/api/workspace/documents/${reference}`,
    statusAvailable: true,
    createdAt: new Date(historyRow.created_at).toISOString(),
    issuedAt: historyRow.anchor.issuedAt,
    postQuantumReceipt: true,
    dualReferences: {
      objectId: historyRow.anchor.objectId,
      actionId: historyRow.anchor.actionId,
      templateId: historyRow.anchor.templateId,
      receiptFingerprint: historyRow.fingerprint,
    },
  });
  const historyResponse = await documentsRoute.GET(
    new Request(mcpSite + "/api/workspace/documents", {
      headers: {
        cookie: `${workspaceCookieName(context.workspace.config)}=${ownerCookie}`,
      },
    }),
  );
  assert.equal(historyResponse.status, 200);
  assert.deepEqual(await historyResponse.json(), {
    workspaceId: presence.workspace.id,
    documents,
  });
  assert.equal(standIn.count("sandbox", "GET", /^\/public\//), publicReads);
  assert.deepEqual(writes(), oneWrite);
  for (const [tool, args] of [
    ["list_issued_documents", {}],
    ["read_issued_document", { reference }],
  ] as const) {
    const denied = await invoke(reader, tool, args);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.code, "forbidden");
  }

  const first = await call(issuer, "read_issued_document", {
    reference,
    length: 128,
  });
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 128);
  const rest = await call(issuer, "read_issued_document", {
    reference,
    offset: first.nextOffset,
  });
  assert.equal(rest.offset, first.nextOffset);
  assert.equal(rest.nextOffset, null);
  assert.equal(rest.sha256, first.sha256);
  const downloaded = Buffer.concat(
    [first, rest].map((range) => Buffer.from(String(range.base64), "base64")),
  );
  assert.equal(downloaded.length, first.sizeBytes);
  assert.deepEqual(downloaded.subarray(0, upload.length), upload);
  const stored = await issuedDocumentFile(
    database,
    presence.workspace.id,
    reference,
  );
  assert.deepEqual(downloaded, stored?.pdf_bytes);
  const fileSha256 = createHash("sha256").update(downloaded).digest("hex");
  assert.equal(first.sha256, fileSha256);

  const lookups: string[] = [];
  const authorisations: string[] = [];
  const expectedDigests = new Map([[reference, fileSha256]]);
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(init?.method, "GET");
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.body, undefined);
      if (
        url.origin === "https://icbmatrix-signudoc-sandbox.vercel.app" &&
        url.pathname === issuerDeclarationPath
      ) {
        assert.equal(url.search, "");
        authorisations.push(url.pathname);
        return sandboxDeclaration();
      }
      if (url.origin === mcpSite) {
        if (url.pathname.endsWith("/status")) {
          const ref = url.pathname.split("/").at(-2);
          assert.ok(ref && expectedDigests.has(ref));
          return statusRoute.GET(new Request(url, init), {
            params: Promise.resolve({ reference: ref }),
          });
        }
        lookups.push(url.pathname);
        const lookupReference = url.pathname.slice(
          "/api/verify/statement/".length,
        );
        assert.equal(url.pathname, `/api/verify/statement/${lookupReference}`);
        assert.ok(expectedDigests.has(lookupReference));
        const response = await proofRoute.GET(new Request(url, init), {
          params: Promise.resolve({ reference: lookupReference }),
        });
        const evidence = await response.clone().json();
        assert.equal(evidence.proof.reference, lookupReference);
        assert.equal(
          evidence.proof.fileSha256,
          expectedDigests.get(lookupReference),
        );
        assert.equal(await verifyReceipt(evidence.key, evidence.proof), true);
        return response;
      }
      assert.equal(url.origin, "https://api-sandbox.dual.network");
      return standIn.fetch(
        new URL(standIn.bases.sandbox + url.pathname + url.search),
        init,
      );
    },
  );

  const verified = await call(anonymous, "verify_issued_document", {
    reference,
    fileSha256,
  });
  assert.equal(verified.status, "verified");
  assert.equal(verified.reference, reference);
  assert.equal(verified.documentType, "other");
  assert.equal(verified.issuerSignatureVerified, true);
  assert.equal((verified.issuerIdentity as { status: string }).status, "demo");
  assert.deepEqual(verified.documentStatus, { status: "current" });
  const changedSha256 = createHash("sha256")
    .update(downloaded)
    .update("\nchanged")
    .digest("hex");
  const changed = await call(anonymous, "verify_issued_document", {
    reference,
    fileSha256: changedSha256,
  });
  assert.equal(changed.status, "changed");
  assert.equal(changed.reference, reference);
  assert.deepEqual(changed.record, verified.record);
  assert.equal(changed.issuerSignatureVerified, false);
  assert.equal(
    (changed.issuerIdentity as { status: string }).status,
    "unverified",
  );
  assert.deepEqual(
    lookups,
    Array(2).fill(`/api/verify/statement/${reference}`),
  );
  assert.deepEqual(authorisations, [issuerDeclarationPath]);
  assert.deepEqual(writes(), oneWrite);

  const bankPdf = await PDFDocument.create();
  bankPdf.addPage().drawText("Fictional bank statement");
  const bank = await call(issuer, "issue_document", {
    requestId: randomUUID(),
    documentType: "bank-statement",
    pdfBase64: Buffer.from(await bankPdf.save()).toString("base64"),
  });
  assert.equal(bank.status, "issued");
  assert.equal(bank.documentType, "bank-statement");
  const bankReference = String(bank.reference);
  assert.match(bankReference, /^SDOC-[A-F0-9]{20}$/);
  const bankFile = await issuedDocumentFile(
    database,
    presence.workspace.id,
    bankReference,
  );
  assert.ok(bankFile);
  const bankSha256 = createHash("sha256")
    .update(bankFile.pdf_bytes)
    .digest("hex");
  expectedDigests.set(bankReference, bankSha256);
  const bankResult = await call(anonymous, "verify_issued_document", {
    reference: bankReference,
    fileSha256: bankSha256,
  });
  assert.equal(bankResult.status, "verified");
  assert.equal(bankResult.documentType, "bank-statement");
  assert.equal(bankResult.issuerSignatureVerified, true);
  assert.equal(
    (bankResult.issuerIdentity as { status: string }).status,
    "demo",
  );
  assert.deepEqual(
    writes(),
    before.map((count) => count + 2),
  );
  const replacement = {
    requestId: randomUUID(),
    reference,
    replacementReference: bankReference,
  };
  const withdrawal = { requestId: randomUUID(), reference: bankReference };
  for (const client of [anonymous, reader, issuer]) {
    for (const [name, args] of [
      ["replace_issued_document", replacement],
      ["withdraw_issued_document", withdrawal],
    ] as const) {
      const denied = await invoke(client, name, args);
      assert.equal(denied.structuredContent?.code, "forbidden");
    }
  }
  const manager = await connect(await grant("documents:manage"));
  const transition = await call(
    manager,
    "replace_issued_document",
    replacement,
  );
  assert.equal(transition.status, "completed");
  assert.deepEqual(
    await call(manager, "replace_issued_document", replacement),
    transition,
  );
  const checkedOriginal = await call(anonymous, "verify_issued_document", {
    reference,
    fileSha256,
  });
  assert.equal(checkedOriginal.status, "verified");
  assert.equal(
    (checkedOriginal.documentStatus as { status: string }).status,
    "replaced",
  );
  assert.equal(
    (checkedOriginal.documentStatus as { replacementReference: string })
      .replacementReference,
    bankReference,
  );
  assert.equal(
    (await call(manager, "withdraw_issued_document", withdrawal)).status,
    "completed",
  );
  const checkedReplacement = await call(anonymous, "verify_issued_document", {
    reference: bankReference,
    fileSha256: bankSha256,
  });
  assert.equal(checkedReplacement.status, "verified");
  assert.equal(
    (checkedReplacement.documentStatus as { status: string }).status,
    "withdrawn",
  );

  const proofInput = {
    requestId: randomUUID(),
    documentType: "certificate",
    privateTitle: "Issuer-held workshop copy",
    fileSha256: createHash("sha256").update(upload).digest("hex"),
  };
  const beforeProof = writes();
  for (const client of [reader, anonymous]) {
    const denied = await invoke(client, "issue_document_proof", proofInput);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.code, "forbidden");
  }
  assert.deepEqual(writes(), beforeProof);
  const response = await browserRequest(ownerCookie)(
    "/api/workspace/documents",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proofInput),
    },
  );
  assert.equal(response.status, 200);
  const issuerHeld = await response.json();
  const proofReference = issuerHeld.reference;
  assert.match(proofReference, /^SDOC-[A-F0-9]{20}$/);
  assert.notEqual(proofReference, reference);
  assert.deepEqual(issuerHeld, {
    ...proofInput,
    reference: proofReference,
    status: "issued",
    statusAvailable: true,
    issuerHeld: true,
  });
  const confirmed = await call(issuer, "issue_document_proof", proofInput);
  const proofVerifierUrl = new URL(String(confirmed.verifierUrl));
  assert.equal(proofVerifierUrl.searchParams.get("reference"), proofReference);
  assert.deepEqual(confirmed, {
    ...issuerHeld,
    verifierUrl: proofVerifierUrl.href,
  });
  assert.deepEqual(
    await call(issuer, "resume_document_issuance", {
      requestId: proofInput.requestId,
    }),
    confirmed,
  );
  const deniedDownload = await invoke(issuer, "read_issued_document", {
    reference: proofReference,
  });
  assert.equal(deniedDownload.structuredContent?.code, "not_found");
  const browserDownload = await documentDownloadRoute.GET(
    new Request(mcpSite + `/api/workspace/documents/${proofReference}`, {
      headers: {
        cookie: `${workspaceCookieName(context.workspace.config)}=${ownerCookie}`,
      },
    }),
    { params: Promise.resolve({ reference: proofReference }) },
  );
  assert.equal(browserDownload.status, 404);
  const publicProof = await proofRoute.GET(
    new Request(mcpSite + `/api/verify/statement/${proofReference}`),
    { params: Promise.resolve({ reference: proofReference }) },
  );
  assert.equal(publicProof.status, 200);
  const publicEvidence = await publicProof.json();
  assert.deepEqual(Object.keys(publicEvidence).sort(), [
    "anchor",
    "issuerHeld",
    "key",
    "proof",
  ]);
  assert.equal(publicEvidence.issuerHeld, true);
  assert.equal(publicEvidence.proof.receiptVersion, 3);
  assert.equal(
    publicEvidence.proof.signatureSuite,
    "ECDSA-P256-SHA256+ML-DSA-65",
  );
  assert.equal(publicEvidence.proof.fileSha256, proofInput.fileSha256);
  expectedDigests.set(proofReference, proofInput.fileSha256);
  const verifiedProof = await call(anonymous, "verify_issued_document", {
    reference: proofReference,
    fileSha256: proofInput.fileSha256,
  });
  assert.equal(verifiedProof.status, "verified");
  assert.equal(verifiedProof.issuerSignatureVerified, true);
  assert.equal(
    verifiedProof.receiptSignatureSuite,
    "ECDSA-P256-SHA256+ML-DSA-65",
  );
  assert.deepEqual(verifiedProof.documentStatus, { status: "current" });
  assert.deepEqual(
    writes(),
    beforeProof.map((count) => count + 1),
  );
});

test("an independent Sandbox organisation issues and verifies on its own installation", async (t) => {
  const { context, presence, standIn, writes } = await harness(false);
  const { id: workspaceId, organizationId, walletAddress: wallet } = presence.workspace;
  assert.ok(wallet);
  assert.notEqual(organizationId, DEMO_STATEMENT_ORGANIZATION);
  assert.notEqual(wallet, DEMO_STATEMENT_OWNER);
  t.after(async () => {
    await database.query("delete from public.signudoc_demo_statements where workspace_id=$1", [workspaceId]);
    await database.query("delete from public.dual_workspaces where id=$1", [workspaceId]);
  });

  const request = {
    requestId: randomUUID(),
    documentType: "student-transcript",
    fileSha256: createHash("sha256").update("synthetic transcript").digest("hex"),
    privateTitle: "Private test title",
  };
  const before = writes();
  for (const [wrongIdentity, expected] of [
    [{ organizationId: DEMO_STATEMENT_ORGANIZATION }, { code: "credential_scope", status: 409 }],
    [{ walletAddress: DEMO_STATEMENT_OWNER }, { code: "identity_unproved", status: 403 }],
  ] as const) {
    await assert.rejects(
      issueDocument(context, {
        ...presence,
        workspace: { ...presence.workspace, ...wrongIdentity },
      }, request),
      expected,
    );
  }
  const mainnetBases = { ...context.transport.bases, network: "mainnet" as const };
  await assert.rejects(
    issueDocument(
      {
        ...context,
        transport: { ...context.transport, bases: mainnetBases },
        workspace: {
          ...context.workspace,
          transport: { ...context.workspace.transport, bases: mainnetBases },
        },
      },
      presence,
      request,
      { allowMainnetOwnerApproval: true },
    ),
    { code: "not_found", status: 404 },
  );
  assert.deepEqual(writes(), before);
  assert.equal(await readDocumentRequest(database, workspaceId, request.requestId), null);

  const issued = await issueDocument(context, presence, request);
  assert.equal(issued.status, "issued");
  assert.deepEqual(writes(), before.map((n) => n + 1));
  assert.deepEqual(await issueDocument(context, presence, { requestId: request.requestId }), issued);
  assert.deepEqual(writes(), before.map((n) => n + 1));
  const recent = await recentDocuments(database, workspaceId);
  assert.equal(recent[0]?.post_quantum_receipt, true);
  assert.equal(await issuedStatementProof(database, issued.reference, "mainnet"), null);

  const evidence = await issuedStatementProof(database, issued.reference);
  assert.ok(evidence);
  assert.equal(evidence.issuerHeld, true);
  assert.equal("privateTitle" in evidence, false);
  assert.equal(evidence.proof.issuer, sandboxWorkspaceIssuerName);
  assert.equal(evidence.proof.receiptVersion, sandboxWorkspaceReceiptVersion);
  assert.deepEqual(
    "sandboxWorkspace" in evidence.proof && evidence.proof.sandboxWorkspace,
    { organizationId, wallet },
  );
  assert.equal(evidence.anchor.network, "dual-sandbox");
  assert.equal(evidence.anchor.organizationId, organizationId);
  assert.equal(evidence.anchor.actor, wallet);

  const lookups: string[] = [];
  const receiptOrigin = "https://independent-issuer.example";
  const fetchPublic: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === receiptOrigin) {
      lookups.push(url.pathname);
      if (url.pathname === `/api/verify/statement/${issued.reference}`)
        return Response.json(evidence);
      assert.equal(url.pathname, `/api/verify/statement/${issued.reference}/status`);
      return Response.json({ status: "current" });
    }
    assert.equal(url.origin, "https://api-sandbox.dual.network");
    return standIn.fetch(standIn.bases.sandbox + url.pathname + url.search, init);
  };
  const verified = await verifyIssuedDocumentDigest(
    issued.reference,
    request.fileSha256,
    fetchPublic,
    { receiptOrigin },
  );
  assert.equal(verified.status, "verified");
  assert.equal(verified.issuerIdentity.status, "demo");
  assert.equal(verified.issuerIdentity.wallet, wallet);
  assert.deepEqual(lookups, [
    `/api/verify/statement/${issued.reference}`,
    `/api/verify/statement/${issued.reference}/status`,
  ]);
  const changed = await verifyIssuedDocumentDigest(
    issued.reference,
    "f".repeat(64),
    fetchPublic,
    { receiptOrigin },
  );
  assert.equal(changed.status, "changed");
  assert.equal(changed.issuerIdentity.status, "unverified");
});
