import assert from "node:assert/strict";
import test from "node:test";
import { TenantError } from "../dual-tenant/protocol.ts";
import { DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import {
  extractFilebaseAsset,
  type RegisteredFilebaseCar,
} from "./filebase-car.ts";
import {
  readAgreementFilebaseCopy,
  readFilebaseAsset,
  registeredFilebaseCopy,
} from "./filebase.ts";
import {
  ARCHIVE_ASSET_SCHEMA,
  ARCHIVE_SCHEMA,
  archiveDigest,
  type ArchiveReceipt,
} from "./proof.ts";

// Small real CARv1 containing an independently generated synthetic encrypted
// envelope at /assets/fixture. The original signing material is not used here.
const car = Buffer.from(
  "OqJlcm9vdHOB2CpYJQABcBIgj7xLFkWsdZ6Ehq0wW2Px19v47/AJ0aVIxjIk9uijwhtndmVyc2lvbgFbAXASII+8SxZFrHWehIatMFtj8dfb+O/wCdGlSMYyJPboo8IbEjEKJAFwEiCdAZEpTx8YXwWhFMT9GQ0MAKtfVBB/GlCVev7rnmAX1xIGYXNzZXRzGMsBCgIIAVwBcBIgnQGRKU8fGF8FoRTE/RkNDACrX1QQfxpQlXr+655gF9cSMgokAVUSIN1cxfbobkOSpHHQnRtnLkSSpygEhbgyjk+76O41kPpZEgdmaXh0dXJlGJMBCgIIAbcBAVUSIN1cxfbobkOSpHHQnRtnLkSSpygEhbgyjk+76O41kPpZeyJzY2hlbWEiOiJzaWdudWRvYy1hcmNoaXZlLWNpcGhlcnRleHQtdjEiLCJjaXBoZXJ0ZXh0IjoiVTBSQlVrTklBQUVBQUFBWmZrVzUveUFkaHFaQXRNc1FBUkhWSWQvbHVkbG9JK3JlQVQrVC91VUNDbWlxQ2hCMDg4ald4V3NtTjdxYTJ6NmZsS0pLZ01RPSJ9",
  "base64",
);
const source: RegisteredFilebaseCar = {
  fileCid: "QmRK9vFx5oaENu44SbUHor7KSzxEJzbXoJGNehxxAo5Ee4",
  carBytes: 429,
  carSha256: "9defdf9a16832de3faa6080d7432b5f11e57a1e711e02fce2945bdb7855ac37c",
  originalIpfsPath:
    "/ipfs/bafybeiepxrfrmrnmowpijbvngbnwh4ox3p4o74aj2gsurrrset3ori6cdm/assets/fixture",
  assetBytes: 147,
  assetSha256:
    "dd5cc5f6e86e4392a471d09d1b672e4492a7280485b8328e4fbbe8ee3590fa59",
  ciphertextSha256:
    "8d856ecaa6c74d53cfbf7bb70ba626ecdabcc7a0ce99daeda26a3cef221e3afe",
};

test("Filebase receives one credential-free GET for the wrapper and returns only the encrypted JSON asset", async () => {
  let reads = 0;
  const bytes = await readFilebaseAsset(source, async (url, init) => {
    reads++;
    assert.equal(
      String(url),
      `https://rough-salmon-lemming.myfilebase.com/ipfs/${source.fileCid}`,
    );
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(init?.body, undefined);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.equal(new Headers(init?.headers).has("cookie"), false);
    return new Response(Uint8Array.from(car), {
      headers: { "x-ipfs-roots": source.fileCid },
    });
  });
  assert.equal(reads, 1);
  assert.equal(bytes.length, source.assetBytes);
  assert.equal(archiveDigest(bytes), source.assetSha256);
  const json = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(Object.keys(json).sort(), ["ciphertext", "schema"]);
  assert.equal(json.schema, ARCHIVE_ASSET_SCHEMA);
  assert.equal(
    archiveDigest(Buffer.from(json.ciphertext, "base64")),
    source.ciphertextSha256,
  );
});

test("CAR framing, root, raw block and encrypted content must match the committed file", () => {
  for (const offset of [
    0,
    23,
    130,
    car.length - source.assetBytes - 1,
    car.length - 1,
  ]) {
    const changed = Buffer.from(car);
    changed[offset] ^= 1;
    assert.throws(
      () => extractFilebaseAsset(changed, source),
      /size or digest mismatch/,
    );
  }
  assert.throws(
    () =>
      extractFilebaseAsset(car, {
        ...source,
        assetBytes: source.assetBytes + 1,
      }),
    /asset block mismatch/,
  );
  assert.throws(
    () => extractFilebaseAsset(car, { ...source, assetSha256: "f".repeat(64) }),
    /asset block mismatch/,
  );
  assert.throws(
    () =>
      extractFilebaseAsset(car, {
        ...source,
        ciphertextSha256: "f".repeat(64),
      }),
    /ciphertext digest mismatch/,
  );
});

test("provider failures, redirect replies and invalid or oversized downloads never use another source", async () => {
  for (const [response, expectedStatus] of [
    [new Response("sensitive upstream detail", { status: 503 }), 503],
    [Response.redirect("https://example.test", 302), 503],
    [
      new Response(Uint8Array.from(car), {
        headers: { "x-ipfs-roots": source.originalIpfsPath.split("/")[2] },
      }),
      502,
    ],
    [
      new Response(Uint8Array.from(car), {
        headers: { "content-length": "50000000" },
      }),
      502,
    ],
    [new Response(new Uint8Array(car.length + 1)), 502],
    [new Response("sensitive upstream detail"), 502],
    [new Response(car.subarray(0, 100)), 502],
  ] as const) {
    let reads = 0;
    await assert.rejects(
      readFilebaseAsset(source, async () => {
        reads++;
        return response;
      }),
      (error) =>
        error instanceof TenantError &&
        error.status === expectedStatus &&
        !error.message.includes("sensitive upstream detail"),
    );
    assert.equal(reads, 1);
  }
});

const snapshot: ArchiveReceipt["snapshot"] = {
  schema: ARCHIVE_SCHEMA,
  organization_id: "6b016ba5de2e8c6516d96350",
  agreement_object_id: "6b036cad45ab78f7c4da1fa0",
  completion_action_id: "6b038e7345ab78f7c4da266d",
  sealed_pdf_sha256:
    "cf3b7cae01432037feee3b2ef069070e99d697964b6a06d060230354494d6f85",
  asset_sha256:
    "6a17a970cf05fab8589ef1b77cc834e5a0c0324946f6cde05fde746fe609e413",
  ciphertext_sha256:
    "8968c3bf6206a34e2f0bc196280551ecc08aa19ce0bf5ee88bfb6fecb8f4d17d",
  revision: 1,
  retained_until: 1826938911928,
  storage_receipt_sha256: "a".repeat(64),
};
const receipt = {
  objectId: "6b03aca145ab78f7c4da2c7c",
  actionId: "6b03aca145ab78f7c4da2c7d",
  snapshot,
};
const original = {
  envelope_id: "502f1728-dc3c-4556-87f3-c552defb422b",
  organization_id: snapshot.organization_id,
  owner_address: "0x" + "e".repeat(40),
  agreement_record: {
    business_ref: "SDT-RTW2TFND11N8",
    dual_origin: DUAL_SANDBOX_ORIGIN,
    organization_id: snapshot.organization_id,
    owner: "0x" + "e".repeat(40),
    object_id: snapshot.agreement_object_id,
    final_sha256: snapshot.sealed_pdf_sha256,
    stages: [{ stage: "completed", action_id: snapshot.completion_action_id }],
  },
};
const copies = {
  ipfsPath:
    "/ipfs/bafybeifszgmvcajsk42edhi4kbvl3gec5uc254oi2udduoxxfktw75kmj4/assets/6b03ac8686270c6f6273aa82",
};

test("Filebase is available for the original agreement and a verified renewal of the same immutable archive", () => {
  const registered = registeredFilebaseCopy(
    DUAL_SANDBOX_ORIGIN,
    original,
    receipt,
    copies,
  );
  assert.equal(
    registered?.fileCid,
    "QmexX72cK1euGgXJbo8Lvmj1TMxw6me1SETAd7kyYhAf8m",
  );
  const renewed = {
    ...receipt,
    actionId: "b".repeat(24),
    snapshot: {
      ...snapshot,
      revision: 2,
      retained_until: snapshot.retained_until + 10000,
      storage_receipt_sha256: "c".repeat(64),
    },
  };
  assert.equal(
    registeredFilebaseCopy(DUAL_SANDBOX_ORIGIN, original, renewed, copies),
    registered,
  );
});

test("other agreements, tenants, approvals, assets or paths cannot select the registered Filebase download", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected request");
  });
  const other = "f".repeat(24);
  for (const [row, head, storage] of [
    [{ ...original, envelope_id: "another-envelope" }, receipt, copies],
    [{ ...original, organization_id: other }, receipt, copies],
    [
      {
        ...original,
        agreement_record: {
          ...original.agreement_record,
          business_ref: "SDT-ANOTHER",
        },
      },
      receipt,
      copies,
    ],
    [original, { ...receipt, objectId: other }, copies],
    [original, { ...receipt, actionId: other }, copies],
    [
      original,
      { ...receipt, snapshot: { ...snapshot, completion_action_id: other } },
      copies,
    ],
    [
      original,
      { ...receipt, snapshot: { ...snapshot, agreement_object_id: other } },
      copies,
    ],
    [
      original,
      { ...receipt, snapshot: { ...snapshot, asset_sha256: "f".repeat(64) } },
      copies,
    ],
    [
      original,
      {
        ...receipt,
        snapshot: { ...snapshot, sealed_pdf_sha256: "f".repeat(64) },
      },
      copies,
    ],
    [original, receipt, { ...copies, ipfsPath: copies.ipfsPath + "-another" }],
  ] as const) {
    assert.equal(
      registeredFilebaseCopy(DUAL_SANDBOX_ORIGIN, row, head, storage),
      undefined,
    );
    await assert.rejects(
      readAgreementFilebaseCopy(DUAL_SANDBOX_ORIGIN, row, head, storage),
      (error) => error instanceof TenantError && error.status === 404,
    );
  }
  assert.equal(
    registeredFilebaseCopy("http://localhost", original, receipt, copies),
    undefined,
  );
  // The sparse record satisfies the identity lookup but cannot pass the live
  // agreement verifier. Even this registered copy must stay unfetched.
  await assert.rejects(
    readAgreementFilebaseCopy(DUAL_SANDBOX_ORIGIN, original, receipt, copies),
    (error) => error instanceof TenantError && error.status === 409,
  );
  assert.equal(request.mock.callCount(), 0);
});
