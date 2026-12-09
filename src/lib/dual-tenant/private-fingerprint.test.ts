import assert from "node:assert/strict";
import test from "node:test";

import { templateDefinition } from "./ledger.ts";
import {
  PRIVATE_FINGERPRINT_NATIVE_MODE,
  nativeSnapshotFor,
  privateAgreementFingerprint,
} from "./private-fingerprint.ts";
import { TENANT_V2_POLICY, TENANT_V2_SNAPSHOT_SCHEMA } from "./protocol.ts";

const issuer = "0x" + "1".repeat(40);
const salt = Buffer.alloc(32, 7);
const snapshot = {
  schema: TENANT_V2_SNAPSHOT_SCHEMA,
  business_ref: "SDT-ABCDEFGHJKLM",
  stage: "completed",
  organization_id: "org-private",
  source_sha256: "a".repeat(64),
  manifest_sha256: "b".repeat(64),
  signer_count: "2",
  signed_count: "2",
  evidence_sha256: "c".repeat(64),
  previous_evidence_sha256: "d".repeat(64),
  final_sha256: "e".repeat(64),
} as const;

test("private agreement native state exposes one salted fingerprint only", () => {
  const agreement = {
    nativeMode: PRIVATE_FINGERPRINT_NATIVE_MODE,
    ownerAddress: issuer,
    privateFingerprintSalt: salt,
  };
  const native = nativeSnapshotFor(agreement, snapshot);
  const fingerprint = (native as unknown as { fingerprint: string }).fingerprint;
  assert.deepEqual(native, {
    fingerprint: privateAgreementFingerprint({ issuer, salt, snapshot }),
  });
  assert.notEqual(
    fingerprint,
    privateAgreementFingerprint({ issuer, salt: Buffer.alloc(32, 8), snapshot }),
  );
  assert.notEqual(
    fingerprint,
    privateAgreementFingerprint({
      issuer,
      salt,
      snapshot: { ...snapshot, final_sha256: "f".repeat(64) },
    }),
  );
});

test("private agreement template is neutral and publishes only fingerprint", () => {
  const definition = templateDefinition({
    businessRef: "SDT-ABCDEFGHJKLM",
    manifest: Buffer.from("{}"),
    nativeMode: PRIVATE_FINGERPRINT_NATIVE_MODE,
    policy: TENANT_V2_POLICY,
    recordVersion: 2,
    signerCount: 2,
    templateName: "receipt-" + "0".repeat(32),
  });
  assert.deepEqual(definition.object, {
    custom: { fingerprint: "" },
    metadata: { name: "Receipt" },
  });
  assert.deepEqual(definition.public_access, { custom: ["fingerprint"] });
  assert.deepEqual(definition.actions, [
    { access: { type: "private" }, name: "mint" },
    { name: "update" },
  ]);
  assert.equal(JSON.stringify(definition).includes("SDT-ABCDEFGHJKLM"), false);
});

test("a private successor retains its predecessor opening after workspace retention", async () => {
  const { linkedAgreementOpenings } = await import("./linked-agreement-openings.ts");
  const { tenantDataHash, sha256Hex } = await import("./snapshot.ts");
  const objectId = "3".repeat(24);
  const templateName = "receipt-" + "a".repeat(32);
  const dataHash = tenantDataHash({ fingerprint: privateAgreementFingerprint({ issuer, salt, snapshot }) });
  const origin = "https://api-sandbox.dual.network";
  const record = {
    network: "dual-sandbox", dual_origin: origin,
    record_schema: "signudoc-private-agreement-receipt-v1", native_mode: PRIVATE_FINGERPRINT_NATIVE_MODE,
    organization_id: snapshot.organization_id, business_ref: snapshot.business_ref, owner: issuer,
    object_id: objectId, final_sha256: snapshot.final_sha256, salt: salt.toString("hex"), template_name: templateName,
    stages: [{stage: "completed", action_id: "last", snapshot, data_hash: dataHash}],
  };
  const registration = JSON.stringify({ record });
  const retained = { registration, registration_sha256: sha256Hex(registration) };
  const context = { transport: { bases: {sandbox: origin} }, database: { query: async (sql: string) => ({ rows: sql.includes("dual_tenant_archived_records") ? [retained] : [] }) } };
  const agreement = {
    nativeMode: PRIVATE_FINGERPRINT_NATIVE_MODE, organizationId: snapshot.organization_id, ownerAddress: issuer,
    workspaceId: "workspace", manifest: Buffer.from(JSON.stringify({predecessor: ["amendment", snapshot.business_ref, objectId, "last", snapshot.final_sha256].join(":")})),
  };
  assert.deepEqual(await linkedAgreementOpenings(context as never, agreement as never), {
    predecessor_opening: { salt: salt.toString("hex"), snapshot, template_name: templateName },
  });
  retained.registration = JSON.stringify({record: {...record, network: "dual-mainnet"}});
  retained.registration_sha256 = sha256Hex(retained.registration);
  await assert.rejects(linkedAgreementOpenings(context as never, agreement as never), /private proof/);
  retained.registration = registration;
  retained.registration_sha256 = "0".repeat(64);
  await assert.rejects(linkedAgreementOpenings(context as never, agreement as never), /private proof/);
});
