import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { openTestDatabase } from "../db/test-database.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { reserveDocument } from "./journal.ts";

test("a bank statement reservation binds the exact institution and publishing wallet across retries", async () => {
  const database = await openTestDatabase();
  const workspace = randomUUID();
  try {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const input = {
      requestId: randomUUID(),
      documentType: "bank-statement" as const,
      issuer: "Example Bank Fixture",
      wallet: "0x" + "a".repeat(40),
      upload: Buffer.from(await pdf.save()),
    };
    const first = await reserveDocument(database, workspace, input, Date.now());
    assert.equal(first.proof.issuer, input.issuer);
    assert.equal(first.publishing_wallet, input.wallet);
    assert.equal(first.document_type, "bank-statement");
    assert.match(first.reference, /^SDOC-/);
    const retry = await reserveDocument(database, workspace, input, Date.now());
    assert.equal(retry.reference, first.reference);
    for (const changed of [
      { issuer: "Other Entity" },
      { wallet: "0x" + "b".repeat(40) },
    ]) {
      await assert.rejects(
        reserveDocument(
          database,
          workspace,
          { ...input, ...changed },
          Date.now(),
        ),
        (error) => error instanceof TenantError && error.code === "mismatch",
      );
    }
    await assert.rejects(
      database.query(
        "update public.signudoc_demo_statements set publishing_wallet=$1 where reference=$2",
        ["0x" + "c".repeat(40), first.reference],
      ),
      /immutable/,
    );
  } finally {
    await database.query(
      "delete from public.signudoc_demo_statements where workspace_id=$1",
      [workspace],
    );
    await database.end();
  }
});
