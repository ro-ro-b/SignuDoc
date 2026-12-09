import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { openTestDatabase } from "../db/test-database.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { readWorkspaceMode } from "../dual-workspace/config.ts";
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
import { createDocumentFile } from "./document-pdf.ts";
import {
  changeDocumentStatus,
  lookupDocumentStatus,
  readWorkspaceDocumentStatus,
} from "./document-status.ts";
import {
  issuedDocumentFile,
  issuedStatementProof,
  readReservedIssuance,
  recentDocuments,
} from "./journal.ts";
import { settleNativeIssuance } from "./native.ts";
import { DEMO_STATEMENT_ORGANIZATION, DEMO_STATEMENT_OWNER } from "./policy.ts";
import { documentHistoryItem, issueDocument } from "./service.ts";

test("document status is bound to the exact Dual action and supports retry without duplicate updates", async () => {
  const db = await openTestDatabase();
  let workspaceId: string | undefined;
  try {
    const now = Date.now;
    const mode = readWorkspaceMode({
      APP_URL: "http://127.0.0.1:3999",
      DUAL_WORKSPACES: "on",
      DUAL_WORKSPACE_NETWORK: "sandbox",
      DUAL_WORKSPACE_SECRET:
        "document-lifecycle-test-secret-at-least-32-characters",
      DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:1",
      DUAL_WORKSPACE_FQDN_SUFFIX: "signudoc.test",
      VERCEL: "0",
    });
    assert.equal(mode.state, "on");
    const standIn = new DualStandIn({
      bases: mode.config.bases,
      now,
      fixtureOwner: {
        address: DEMO_STATEMENT_OWNER,
        organizationId: DEMO_STATEMENT_ORGANIZATION,
      },
    });
    const sleep = async () => {};
    const transport = { bases: standIn.bases, fetch: standIn.fetch, sleep };
    const workspace: WorkspaceContext = {
      config: mode.config,
      database: db,
      now,
      sleep,
      transport,
    };
    const context = tenantContextFrom(mode.config, {
      database: db,
      now,
      workspace,
      transport,
      sleep,
    });
    const email = `lifecycle-${randomUUID()}@example.test`;
    const organizationName = "First Quote Studio";
    const started = await startSignup(workspace, null, {
      consent: true,
      email,
      organizationName,
    });
    const token = started.session!.token;
    await confirmEmail(workspace, token, {
      code: standIn.latestCode(email, "confirm"),
    });
    await createOrganization(workspace, token, {
      confirm: true,
      organizationName,
    });
    const presence = await senderPresence(context, token);
    workspaceId = presence.workspace.id;
    await claimFaucet(workspace, token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: true,
      organizationId: DEMO_STATEMENT_ORGANIZATION,
    });

    const pdf = await PDFDocument.create();
    pdf.addPage().drawText("Fictional document");
    const upload = Buffer.from(await pdf.save());
    const pdfBase64 = upload.toString("base64");
    const title = "Private issuer filing title";
    const issue = { requestId: randomUUID(), pdfBase64, privateTitle: title };
    const original = await issueDocument(context, presence, issue);
    assert.equal(original.status, "issued");
    assert.equal(original.privateTitle, title);
    assert.equal(original.statusAvailable, true);
    assert.deepEqual(
      await issueDocument(context, presence, { requestId: issue.requestId }),
      original,
    );
    await assert.rejects(
      issueDocument(context, presence, {
        ...issue,
        privateTitle: "Different title",
      }),
      { status: 409 },
    );
    await assert.rejects(
      issueDocument(context, presence, {
        ...issue,
        requestId: randomUUID(),
        privateTitle: "*".repeat(121),
      }),
      { status: 400 },
    );
    await assert.rejects(
      db.query(
        "update public.signudoc_demo_statements set private_title=$1 where reference=$2",
        ["Changed", original.reference],
      ),
      /immutable/,
    );
    const history = (await recentDocuments(db, workspaceId)).map(
      documentHistoryItem,
    );
    assert.equal(
      history.find((entry) => entry.reference === original.reference)
        ?.privateTitle,
      title,
    );
    const receipt = await issuedStatementProof(db, original.reference);
    const originalFile = await issuedDocumentFile(
      db,
      workspaceId,
      original.reference,
    );
    assert.ok(receipt && originalFile);
    assert.ok(!JSON.stringify(receipt).includes(title));
    assert.ok(!originalFile.pdf_bytes.includes(title));
    assert.deepEqual(await lookupDocumentStatus(context, original.reference), {
      status: "current",
    });
    assert.deepEqual(
      await readWorkspaceDocumentStatus(context, presence, original.reference),
      {
        reference: original.reference,
        documentStatus: { status: "current" },
      },
    );
    const wrongWorkspace = {
      ...presence,
      workspace: { ...presence.workspace, id: "another-workspace" },
    };
    await assert.rejects(
      readWorkspaceDocumentStatus(context, wrongWorkspace, original.reference),
      { status: 404 },
    );
    await assert.rejects(
      changeDocumentStatus(context, wrongWorkspace, {
        requestId: randomUUID(),
        reference: original.reference,
        action: "withdraw",
      }),
      { status: 404 },
    );

    const legacyReference =
      "SDOC-" + randomBytes(10).toString("hex").toUpperCase();
    const legacyRequest = randomUUID();
    const legacy = await createDocumentFile(
      upload,
      legacyReference,
      "other",
      organizationName,
    );
    await db.query(
      `insert into public.signudoc_demo_statements (
        workspace_id, request_id, reference, document_type, upload_sha256,
        pdf_bytes, issuer_key, proof, fingerprint, created_at
      ) values ($1,$2,$3,'other',$4,$5,$6,$7,$8,$9)`,
      [
        workspaceId,
        legacyRequest,
        legacyReference,
        "0".repeat(64),
        legacy.bytes,
        legacy.key,
        legacy.proof,
        legacy.fingerprint,
        now(),
      ],
    );
    const legacyRow = await readReservedIssuance(
      db,
      workspaceId,
      legacyRequest,
    );
    assert.ok(legacyRow);
    await settleNativeIssuance(context, presence, db, legacyRow);
    assert.ok(await issuedStatementProof(db, legacyReference));
    assert.deepEqual(await lookupDocumentStatus(context, legacyReference), {
      status: "unavailable",
      reason: "legacy",
    });
    await assert.rejects(
      changeDocumentStatus(context, presence, {
        requestId: randomUUID(),
        reference: legacyReference,
        action: "withdraw",
      }),
      { status: 409 },
    );

    const trackedLegacyReference =
      "SDOC-" + randomBytes(10).toString("hex").toUpperCase();
    const trackedLegacyRequest = randomUUID();
    const trackedLegacy = await createDocumentFile(
      upload,
      trackedLegacyReference,
      "other",
      organizationName,
    );
    await db.query(
      `insert into public.signudoc_demo_statements (
        workspace_id, request_id, reference, document_type, upload_sha256,
        pdf_bytes, issuer_key, proof, fingerprint, created_at, status_tracking
      ) values ($1,$2,$3,'other',$4,$5,$6,$7,$8,$9,true)`,
      [
        workspaceId,
        trackedLegacyRequest,
        trackedLegacyReference,
        "1".repeat(64),
        trackedLegacy.bytes,
        trackedLegacy.key,
        trackedLegacy.proof,
        trackedLegacy.fingerprint,
        now(),
      ],
    );
    const readTrackedLegacy = () =>
      readReservedIssuance(db, presence.workspace.id, trackedLegacyRequest);
    const unstartedLegacy = await readTrackedLegacy();
    assert.ok(unstartedLegacy);
    standIn.inject({ method: "POST", path: /^\/templates$/ }, "network", {
      afterProcessing: true,
    });
    const templatesBefore = standIn.count("sandbox", "POST", /^\/templates$/);
    await assert.rejects(
      settleNativeIssuance(context, presence, db, unstartedLegacy),
      { code: "dual_uncertain" },
    );
    const dispatchedLegacy = await readTrackedLegacy();
    assert.ok(dispatchedLegacy);
    assert.equal(dispatchedLegacy.public_receipt_id, null);
    assert.equal(dispatchedLegacy.template_dispatched, true);
    await settleNativeIssuance(context, presence, db, dispatchedLegacy);
    assert.equal(
      standIn.count("sandbox", "POST", /^\/templates$/),
      templatesBefore + 1,
    );
    assert.ok(dispatchedLegacy.anchor);
    const templateResponse = await standIn.fetch(
      `${standIn.bases.sandbox}/public/templates/${dispatchedLegacy.anchor.templateId}`,
    );
    assert.equal(templateResponse.status, 200);
    assert.equal(
      (await templateResponse.json()).name,
      `document-lifecycle-receipt-${trackedLegacy.fingerprint}`,
    );
    assert.deepEqual(
      await lookupDocumentStatus(context, trackedLegacyReference),
      {
        status: "current",
      },
    );

    const replacement = await issueDocument(context, presence, {
      requestId: randomUUID(),
      pdfBase64,
    });
    assert.equal(replacement.status, "issued");
    const transition = {
      requestId: randomUUID(),
      reference: original.reference,
      action: "replace",
      replacementReference: replacement.reference,
    };
    const executionCount = () =>
      standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
    const before = executionCount();
    await assert.rejects(
      changeDocumentStatus(context, presence, {
        ...transition,
        replacementReference: original.reference,
      }),
      { status: 409 },
    );
    await assert.rejects(
      changeDocumentStatus(context, presence, {
        ...transition,
        replacementReference: legacyReference,
      }),
      { status: 409 },
    );
    assert.equal(executionCount(), before);
    standIn.pendingReads = 1;
    standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
      afterProcessing: true,
    });
    assert.equal(
      (await changeDocumentStatus(context, presence, transition)).status,
      "pending",
    );
    assert.deepEqual(await lookupDocumentStatus(context, original.reference), {
      status: "unavailable",
    });
    const expiredContext = {
      ...context,
      now: () => Date.parse("2028-01-01T00:00:00.000Z"),
    };
    const replaced = await changeDocumentStatus(
      expiredContext,
      presence,
      transition,
    );
    assert.equal(replaced.status, "completed");
    assert.equal(replaced.documentStatus.status, "replaced");
    assert.equal(
      replaced.documentStatus.replacementReference,
      replacement.reference,
    );
    assert.equal(
      replaced.documentStatus.dualReferences.objectId,
      receipt.anchor.objectId,
    );
    assert.notEqual(
      replaced.documentStatus.dualReferences.actionId,
      receipt.anchor.actionId,
    );
    assert.ok(!JSON.stringify(replaced).includes(title));
    assert.deepEqual(
      await changeDocumentStatus(context, presence, transition),
      replaced,
    );
    assert.deepEqual(
      await lookupDocumentStatus(context, original.reference),
      replaced.documentStatus,
    );
    assert.deepEqual(
      await issuedStatementProof(db, original.reference),
      receipt,
    );
    assert.deepEqual(
      await issuedDocumentFile(db, workspaceId, original.reference),
      originalFile,
    );
    await assert.rejects(
      changeDocumentStatus(context, presence, {
        requestId: randomUUID(),
        reference: replacement.reference,
        action: "replace",
        replacementReference: original.reference,
      }),
      { status: 409 },
    );
    await assert.rejects(
      changeDocumentStatus(context, presence, {
        requestId: transition.requestId,
        reference: original.reference,
        action: "withdraw",
      }),
      { status: 409 },
    );
    assert.equal(executionCount(), before + 1);

    await assert.rejects(
      changeDocumentStatus(expiredContext, presence, {
        requestId: randomUUID(),
        reference: replacement.reference,
        action: "withdraw",
      }),
      { status: 403 },
    );
    assert.deepEqual(
      await readWorkspaceDocumentStatus(
        expiredContext,
        presence,
        replacement.reference,
      ),
      {
        reference: replacement.reference,
        documentStatus: { status: "current" },
      },
    );
    assert.equal(executionCount(), before + 1);

    standIn.pendingReads = 0;
    const withdrew = await changeDocumentStatus(context, presence, {
      requestId: randomUUID(),
      reference: replacement.reference,
      action: "withdraw",
    });
    assert.equal(withdrew.status, "completed");
    assert.equal(withdrew.documentStatus.status, "withdrawn");
    assert.ok(!("replacementReference" in withdrew.documentStatus));
    assert.deepEqual(
      await lookupDocumentStatus(context, original.reference),
      replaced.documentStatus,
    );
    assert.deepEqual(
      await lookupDocumentStatus(context, replacement.reference),
      withdrew.documentStatus,
    );
    assert.equal(executionCount(), before + 2);

    standIn.tamperObject(receipt.anchor.objectId, {
      status_fingerprint: "0".repeat(64),
    });
    assert.deepEqual(await lookupDocumentStatus(context, original.reference), {
      status: "unavailable",
    });
    assert.equal(
      (await changeDocumentStatus(context, presence, transition)).status,
      "pending",
    );
    assert.equal(executionCount(), before + 2);
  } finally {
    try {
      if (workspaceId) {
        await db.query(
          "delete from public.signudoc_document_status_changes where workspace_id=$1",
          [workspaceId],
        );
        await db.query(
          "delete from public.signudoc_demo_statements where workspace_id=$1",
          [workspaceId],
        );
        await db.query("delete from public.dual_workspaces where id=$1", [
          workspaceId,
        ]);
      }
    } finally {
      await db.end();
    }
  }
});
