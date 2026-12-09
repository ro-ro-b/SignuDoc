import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { afterStatement, openTestDatabase } from "../db/test-database.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { createLocalStorageService } from "../services/storage/local.ts";
import { agreementTemplates } from "./catalog.ts";
import { readAgreementLibraryForm } from "./input.ts";
import { buildAgreementPdf } from "./pdf.ts";
import { saveAgreementLibraryDraft } from "./save.ts";

for (const network of ["sandbox", "mainnet"] as const) {
  test(`${network} library draft is atomic, workspace scoped, and safe to retry`, async (t) => {
    const database = await openTestDatabase();
    const storageDir = await mkdtemp(
      path.join(tmpdir(), "signudoc-library-dbtest-"),
    );
    const workspaceIds = [randomUUID(), randomUUID()];
    t.after(async () => {
      await database.query(
        "DELETE FROM envelopes WHERE workspace_id = ANY($1::text[])",
        [workspaceIds],
      );
      await database.query(
        "DELETE FROM dual_workspaces WHERE id = ANY($1::text[])",
        [workspaceIds],
      );
      await database.end();
      await rm(storageDir, { force: true, recursive: true });
    });
    for (const id of workspaceIds) {
      await database.query(
        `INSERT INTO dual_workspaces
          (id, wallet_id, organization_id, fqdn, organization_name, status, created_at, updated_at)
         VALUES ($1, $1, $2, $3, 'Fictional Library QA', 'active', 1, 1)`,
        [id, randomBytes(12).toString("hex"), `${id}.example.test`],
      );
    }

    const never = () =>
      assert.fail("Saving a draft must never call Dual or send email.");
    const storage = createLocalStorageService({ rootDir: storageDir });
    const storageWrites: string[] = [];
    const { key, keyId } = deriveWorkspaceKey(
      "fixture:agreement-library-test-key",
    );
    const bases = {
      network,
      sandbox: "https://sandbox.example.test",
      identity: "https://identity.example.test",
      mainnet: "https://mainnet.example.test",
    };
    const context = tenantContextFrom(
      {
        bases,
        key,
        keyId,
        consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
        fqdnSuffix: "example.test",
        secureCookies: true,
        standIn: false,
      },
      {
        database,
        transport: { bases, fetch: never, sleep: never },
        email: never,
        storage: () => ({
          ...storage,
          putObject: async (input) => {
            storageWrites.push(input.key);
            return storage.putObject(input);
          },
        }),
      },
    );

    const requestId = randomUUID();
    const document = agreementTemplates.find(
      ({ id }) => id === "work-order",
    )!.initial;
    assert.equal(document.reference, "WO-241");
    const form = new FormData();
    form.set("action", "save");
    form.set("requestId", requestId);
    form.set("document", JSON.stringify(document));
    form.set("guestName", "Jo Finch");
    form.set("guestEmail", "jo@example.test");
    const input = readAgreementLibraryForm(form);
    assert.equal(input.action, "save");
    const owner = { workspace: { id: workspaceIds[0]! } };

    // Interrupt a real transaction after inserting the receipt. Both the
    // receipt and the draft must roll back, and the PDF must be cleaned up.
    const interrupted = afterStatement(
      database,
      (sql) => sql.includes("INSERT INTO agreement_library_saves"),
      async () => {
        throw new Error("Simulated interrupted save");
      },
    );
    await assert.rejects(
      saveAgreementLibraryDraft(
        { ...context, database: interrupted },
        owner,
        input,
        form,
      ),
      /interrupted save/,
    );
    assert.equal((await storage.headObject(storageWrites[0]!)).exists, false);
    assert.equal(
      (
        await database.query(
          "SELECT id FROM envelopes WHERE workspace_id = $1",
          [owner.workspace.id],
        )
      ).rowCount,
      0,
    );

    // Both submissions can miss the first receipt read. Exactly one can
    // create the draft and upload the document. Discard the original response.
    const [, duplicate] = await Promise.all([
      saveAgreementLibraryDraft(context, owner, input, form),
      saveAgreementLibraryDraft(context, owner, input, form),
    ]);
    assert.deepEqual(
      await saveAgreementLibraryDraft(context, owner, input, form),
      duplicate,
    );
    assert.equal(storageWrites.length, 2);

    await assert.rejects(
      saveAgreementLibraryDraft(
        context,
        owner,
        { ...input, document: { ...document, reference: "Changed reference" } },
        form,
      ),
      { code: "mismatch", status: 409 },
    );
    const changedGuest = new FormData();
    changedGuest.set("guestName", "Val Reed");
    changedGuest.set("guestEmail", "val@example.test");
    await assert.rejects(
      saveAgreementLibraryDraft(context, owner, input, changedGuest),
      { code: "mismatch", status: 409 },
    );

    const differentWorkspace = await saveAgreementLibraryDraft(
      context,
      { workspace: { id: workspaceIds[1]! } },
      input,
      form,
    );
    assert.notEqual(duplicate.envelopeId, differentWorkspace.envelopeId);

    const { rows: drafts } = await database.query(
      `SELECT id, status, source_pdf_hash, source_pdf_key, sent_at, tenant_record_version
         FROM envelopes WHERE workspace_id = $1`,
      [owner.workspace.id],
    );
    assert.equal(drafts.length, 1);
    const [draft] = drafts;
    const expectedHash = createHash("sha256")
      .update((await buildAgreementPdf(document)).pdf)
      .digest("hex");
    assert.equal(draft.id, duplicate.envelopeId);
    assert.equal(draft.status, "draft");
    assert.equal(draft.sent_at, null);
    assert.equal(draft.tenant_record_version, 2);
    assert.equal(draft.source_pdf_hash, expectedHash);
    assert.equal(
      createHash("sha256")
        .update((await storage.getObject(draft.source_pdf_key)).body)
        .digest("hex"),
      expectedHash,
    );

    const {
      rows: [activity],
    } = await database.query(
      `SELECT
        (SELECT count(*)::int FROM signers WHERE envelope_id = $1 AND status = 'pending') AS pending,
        (SELECT count(*)::int FROM fields WHERE envelope_id = $1 AND type = 'signature') AS signatures,
        (SELECT array_agg(event ORDER BY created_at) FROM audit_events WHERE envelope_id = $1) AS audit,
        (SELECT count(*)::int FROM dual_tenant_agreements WHERE envelope_id = $1) AS agreements,
        (SELECT count(*)::int FROM dual_tenant_writes WHERE envelope_id = $1) AS writes,
        (SELECT count(*)::int FROM dual_tenant_invitations WHERE envelope_id = $1) AS invitations`,
      [draft.id],
    );
    assert.deepEqual(activity, {
      pending: 1,
      signatures: 1,
      audit: ["created"],
      agreements: 0,
      writes: 0,
      invitations: 0,
    });

    await database.query("DELETE FROM envelopes WHERE id = $1", [draft.id]);
    await assert.rejects(
      saveAgreementLibraryDraft(context, owner, input, form),
      { status: 410 },
    );
  });
}
