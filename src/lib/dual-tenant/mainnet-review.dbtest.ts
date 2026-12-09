import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";

import { openTestDatabase } from "../db/test-database.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import { createLocalStorageService } from "../services/storage/local.ts";
import { readApprovalSetting, readFacts } from "./agreement.ts";
import { senderPresence } from "./authority.ts";
import { readRoutingDecision } from "./conditional-routing.ts";
import { tenantContextFrom } from "./context.ts";
import { createTenantDraft, readTenantEnvelopeRouting } from "./draft.ts";
import {
  mainnetReviewDigest,
  readMainnetAgreementReview,
} from "./mainnet-review.ts";
import { TenantError } from "./protocol.ts";
import { readTenantAgreement } from "./store.ts";

test("an owner can review an unfunded Sandbox draft and actual PDF bytes without recording, inviting, or disclosing a different workspace", async (t) => {
  const database = await openTestDatabase();
  t.after(() => database.end());
  const storageDir = await mkdtemp(path.join(tmpdir(), "signudoc-review-pdf-"));
  t.after(() => rm(storageDir, { force: true, recursive: true }));
  const storage = createLocalStorageService({ rootDir: storageDir });
  const standIn = new DualStandIn();
  const { key, keyId } = deriveWorkspaceKey(
    "fixture:mainnet-review-test-persona-key",
  );
  const config = {
    bases: standIn.bases,
    consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
    fqdnSuffix: "signudoc.test",
    key,
    keyId,
    secureCookies: true,
    standIn: true,
  };
  const transport = {
    bases: standIn.bases,
    fetch: standIn.fetch,
    sleep: async () => {},
  };
  const workspace = {
    config,
    database,
    now: Date.now,
    sleep: transport.sleep,
    transport,
  };
  const context = tenantContextFrom(config, {
    database,
    storage: () => storage,
    workspace,
    transport,
    email: () => {
      throw new Error("The review tried to send mail.");
    },
  });
  const email = "review+" + randomUUID().slice(0, 8) + "@example.test";
  const organizationName = "Fictional Review Studio";
  const signup = await startSignup(workspace, null, {
    consent: true,
    email,
    organizationName,
  });
  const token = signup.session!.token;
  await confirmEmail(workspace, token, {
    code: standIn.latestCode(email, "confirm"),
  });
  await createOrganization(workspace, token, {
    confirm: true,
    organizationName,
  });
  const owner = await senderPresence(context, token);
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  const pdfBytes = await pdf.save();
  const guests = [
    { name: "Jo Finch", email: "jo@example.test" },
    { name: "Val Reed", email: "val@example.test" },
  ];
  const { envelopeId } = await createTenantDraft(context, owner, {
    pdf: pdfBytes,
    title: "Fictional scope",
    filename: "scope.pdf",
    guests,
    routing: "parallel",
  });
  const callsAtReview = standIn.requests.length;
  const emailsAtReview = standIn.outbox.length;
  try {
    const review = await readMainnetAgreementReview(context, owner, envelopeId);
    assert.equal(review.signingNetwork, "sandbox");
    assert.equal(review.deliveryConfigured, false);
    assert.equal(review.organizationId, owner.workspace.organizationId);
    assert.equal(review.organizationName, organizationName);
    assert.equal(review.title, "Fictional scope");
    assert.deepEqual(review.document, {
      filename: "scope.pdf",
      pages: 1,
      sizeBytes: pdfBytes.length,
      sha256: createHash("sha256").update(pdfBytes).digest("hex"),
    });
    assert.deepEqual(
      review.recipients,
      guests.map((guest, i) => ({ ...guest, position: i + 1, group: 1 })),
    );
    assert.equal(review.fieldCount, 2);
    assert.deepEqual(review.problems, []);
    assert.equal(review.recordStarted, false);
    const deliveryBefore = process.env.SIGNUDOC_MAINNET_DELIVERY;
    process.env.SIGNUDOC_MAINNET_DELIVERY = "off";
    t.after(() => {
      if (deliveryBefore === undefined)
        delete process.env.SIGNUDOC_MAINNET_DELIVERY;
      else process.env.SIGNUDOC_MAINNET_DELIVERY = deliveryBefore;
    });
    const mainnetContext = {
      ...context,
      transport: {
        ...transport,
        bases: { ...transport.bases, network: "mainnet" as const },
      },
    };
    const liveReview = await readMainnetAgreementReview(
      mainnetContext,
      owner,
      envelopeId,
    );
    assert.equal(liveReview.signingNetwork, "mainnet");
    assert.equal(liveReview.deliveryConfigured, false);
    assert.equal(liveReview.digest, review.digest);
    assert.deepEqual(liveReview.document, review.document);
    assert.deepEqual(liveReview.problems, []);
    assert.equal(liveReview.plannedActions.total, 4);
    const facts = await readFacts(database, envelopeId);
    const scope = {
      workspaceId: owner.workspace.id,
      organizationId: owner.workspace.organizationId,
      recordVersion: 2,
      routing: await readTenantEnvelopeRouting(database, envelopeId),
      approval: await readApprovalSetting(database, envelopeId),
      routingDecision: await readRoutingDecision(database, envelopeId),
    };
    assert.equal(review.digest, mainnetReviewDigest(facts, scope));
    assert.equal(
      (await readMainnetAgreementReview(context, owner, envelopeId)).digest,
      review.digest,
    );
    const otherWorkspace = {
      ...owner,
      workspace: { ...owner.workspace, id: randomUUID() },
    };
    await assert.rejects(
      readMainnetAgreementReview(
        {
          ...context,
          storage: () => {
            throw new Error("cross-tenant document read");
          },
        },
        otherWorkspace,
        envelopeId,
      ),
      (error) => error instanceof TenantError && error.code === "not_found",
    );
    await database.query("UPDATE envelopes SET title = $1 WHERE id = $2", [
      "Changed scope",
      envelopeId,
    ]);
    const changed = await readMainnetAgreementReview(
      context,
      owner,
      envelopeId,
    );
    assert.notEqual(changed.digest, review.digest);
    assert.equal(changed.document.sha256, review.document.sha256);
    await storage.putObject({
      body: Buffer.from("replaced fixture bytes"),
      key: facts.envelope.sourcePdfKey,
      contentType: "application/pdf",
    });
    await assert.rejects(
      readMainnetAgreementReview(context, owner, envelopeId),
      (error) => error instanceof TenantError && error.code === "mismatch",
    );
    assert.equal(await readTenantAgreement(database, envelopeId), null);
    assert.equal(standIn.requests.length, callsAtReview);
    assert.equal(standIn.outbox.length, emailsAtReview);
  } finally {
    await database.query(
      "DELETE FROM envelopes WHERE id=$1 AND workspace_id=$2",
      [envelopeId, owner.workspace.id],
    );
  }
});
