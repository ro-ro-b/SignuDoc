import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { canonicalJson } from "../utils/canonical-json.ts";
import {
  confirmsHolderReceipt,
  forgetArchivedRecordsTableForTests,
  PRIVATE_AGREEMENT_RECEIPT_SCHEMA,
} from "./publish.ts";
import { forgetTenantTablesForTests } from "./store.ts";

const objectId = "a".repeat(24);
const receipt = {
  record_schema: PRIVATE_AGREEMENT_RECEIPT_SCHEMA,
  object_id: objectId,
  salt: "b".repeat(64),
  stages: [],
};
const digest = createHash("sha256").update(canonicalJson(receipt)).digest("hex");

function database(registration: unknown) {
  return {
    async query(sql: string) {
      if (sql.includes("to_regclass('public.dual_tenant_writes')")) return { rows: [{ present: true }] };
      if (sql.includes("to_regclass('public.dual_tenant_archived_records')")) return { rows: [{ present: true }] };
      return { rows: registration === undefined ? [] : [{ registration: JSON.stringify({ record: registration }) }] };
    },
  };
}

test("holder confirmation exposes only whether the canonical private receipt matches", async () => {
  forgetTenantTablesForTests();
  forgetArchivedRecordsTableForTests();
  assert.equal(await confirmsHolderReceipt(database(receipt) as never, objectId, digest), true);
  assert.equal(await confirmsHolderReceipt(database(receipt) as never, objectId, "c".repeat(64)), false);
  assert.equal(await confirmsHolderReceipt(database(undefined) as never, objectId, digest), false);
  assert.equal(await confirmsHolderReceipt(database(receipt) as never, "wrong", digest), false);
});

test("holder confirmation binds browser-view reporting to the exact receipt", async () => {
  const stored = { ...receipt, browser_view_reports: [1] };
  const tampered = { ...stored, browser_view_reports: [] };
  const sha256 = (record: object) => createHash("sha256").update(canonicalJson(record)).digest("hex");
  assert.equal(await confirmsHolderReceipt(database(stored) as never, objectId, sha256(stored)), true);
  assert.equal(await confirmsHolderReceipt(database(stored) as never, objectId, sha256(tampered)), false);
});
