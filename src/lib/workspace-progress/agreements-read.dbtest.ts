import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { withTransaction } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import {
  newBusinessRef,
  TenantError,
  TENANT_STAGES,
} from "../dual-tenant/protocol.ts";
import { buildTenantSnapshot } from "../dual-tenant/snapshot.ts";
import {
  readAgreementProgress,
  sealedAgreementRelationHash,
} from "./agreements-read.ts";

test("agreement progress resolves the exact workspace item beyond the first 100 agreements", async (t) => {
  const database = await openTestDatabase();
  t.after(() => database.end());

  const workspaceId = randomUUID();
  const foreignId = randomUUID();
  const envelopeId = randomUUID();
  const draftId = randomUUID();
  const foreignEnvelope = randomUUID();
  const organizationId = workspaceId.replaceAll("-", "").slice(0, 24);
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  const source = "1".repeat(64);
  const final = "2".repeat(64);
  const object = "3".repeat(24);
  const manifest = Buffer.from("{}");
  const hash = createHash("sha256").update(manifest).digest("hex");
  const businessRef = newBusinessRef();

  for (const id of [workspaceId, foreignId]) {
    await database.query(
      `INSERT INTO dual_workspaces (id, wallet_id, organization_id, organization_name, fqdn, status, created_at, updated_at)
       VALUES ($1, $1, $2, 'Temporary progress test', $3, 'active', $4, $4)`,
      [id, id.replaceAll("-", "").slice(0, 24), `${id}.example.test`, now],
    );
  }
  for (const [id, workspace, status, title] of [
    [envelopeId, workspaceId, "completed", "Sealed agreement"],
    [draftId, workspaceId, "draft", "Draft agreement"],
    [foreignEnvelope, foreignId, "draft", "Foreign agreement"],
  ]) {
    await database.query(
      `INSERT INTO envelopes (id, workspace_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, source_pdf_hash, page_count, signed_pdf_key, signed_pdf_sha256, completed_at, created_at)
       VALUES ($1, $2, $3, $4, 'private/source', 'source.pdf', 100, $5, 1,
        CASE WHEN $4 = 'completed' THEN 'private/final' END,
        CASE WHEN $4 = 'completed' THEN $6::text END,
        CASE WHEN $4 = 'completed' THEN $7::bigint END, $8::bigint)`,
      [
        id,
        workspace,
        title,
        status,
        source,
        final,
        seconds,
        id === envelopeId ? 1 : seconds,
      ],
    );
  }
  await database.query(
    `INSERT INTO envelopes (
       id, workspace_id, title, status, source_pdf_key, source_pdf_filename,
       source_pdf_size_bytes, source_pdf_hash, page_count, created_at
     ) SELECT id, $1, 'Unrelated newer agreement', 'draft',
       'private/source', 'source.pdf', 100, $2, 1, $3::bigint
       FROM unnest($4::text[]) AS newer(id)`,
    [
      workspaceId,
      source,
      seconds,
      Array.from({ length: 101 }, () => randomUUID()),
    ],
  );
  await database.query(
    `INSERT INTO dual_tenant_agreements (
       envelope_id, workspace_id, organization_id, wallet_id, owner_address, business_ref,
       template_name, manifest, manifest_sha256, source_sha256, object_id, seal_key_id,
       created_at, updated_at, completion_released_at, registration
     ) VALUES ($1, $2, $3, $2, $4, $5, $6, $7, $8, $9, $10, 'test', $11, $11, $11, '{}')`,
    [
      envelopeId,
      workspaceId,
      organizationId,
      "0x" + "1".repeat(40),
      businessRef,
      `test-${envelopeId}`,
      manifest,
      hash,
      source,
      object,
      now,
    ],
  );
  for (const stage of TENANT_STAGES) {
    const snapshot = buildTenantSnapshot(
      { businessRef, organizationId },
      stage,
      {
        source_sha256: source,
        manifest_sha256: hash,
        first_sha256: "4".repeat(64),
        second_sha256: "5".repeat(64),
        final_sha256: final,
      },
    );
    await database.query(
      `INSERT INTO dual_tenant_writes (
        envelope_id, step, attempt, credential, request_sha256, snapshot, dispatch, settled,
        result_id, object_id, facts, created_at, updated_at
      ) VALUES ($1, $2, 1, 'session', $3, $4, 'accepted', 'confirmed', $5, $6, $7, $8, $8)`,
      [
        envelopeId,
        stage,
        source,
        JSON.stringify(snapshot),
        `tested-${stage}`,
        object,
        JSON.stringify({ action_id: `tested-${stage}` }),
        now,
      ],
    );
  }

  const read = (id: string, role: "owner" | "member" = "member") =>
    withTransaction(async (db) => {
      await db.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      );
      return readAgreementProgress(
        db,
        workspaceId,
        id,
        "sandbox",
        {
          role,
          walletId: role === "owner" ? workspaceId : "teammate",
        },
        now,
      );
    }, database);
  const released = await read(envelopeId);
  assert.equal(released.id, envelopeId);
  assert.equal(released.title, "Sealed agreement");
  assert.equal(released.stage, "Signed and sealed");
  assert.deepEqual(released.agreementHashes, [final]);
  assert.equal(sealedAgreementRelationHash(released), final);
  assert.deepEqual(
    released.refs.find(({ label }) => label === "Agreement object")?.value,
    object,
  );
  assert.deepEqual(
    released.refs.find(({ label }) => label === "Completion action")?.value,
    "tested-completed",
  );
  assert.equal(JSON.stringify(released).includes("private/"), false);

  const draft = await read(draftId);
  assert.equal(draft.id, draftId);
  assert.equal(draft.title, "Draft agreement");
  assert.equal(draft.next?.who, "others");
  assert.equal((await read(draftId, "owner")).next?.who, "workspace");
  assert.equal(sealedAgreementRelationHash(draft), undefined);
  const missing = (error: unknown) =>
    error instanceof TenantError &&
    error.status === 404 &&
    error.code === "not_found" &&
    error.message === "No such agreement.";
  for (const id of [foreignEnvelope, randomUUID(), "invalid-id"]) {
    await assert.rejects(read(id), missing);
    await assert.rejects(read(id, "owner"), missing);
  }
});
