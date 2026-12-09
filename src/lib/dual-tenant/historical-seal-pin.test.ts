import assert from "node:assert/strict";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";

import type { DbPool } from "../db/connection.ts";
import { createMlDsaSealIdentity } from "../services/ml-dsa-certificate.ts";
import { fillSignature } from "../services/pdf-incremental.ts";
import { appendRevision } from "../services/pdf-revision.ts";
import {
  buildCadesSignature,
  createSelfSignedSealIdentity,
  saveSealedPdf,
  sha256Hex,
  type SealIdentity,
} from "../services/pdf-seal.ts";
import { retainedSealPin } from "./publish.ts";

const rsa = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const old = createSelfSignedSealIdentity({
  commonName: "Fictional retired seal",
  privateKeyPem: rsa.privateKey,
  publicKeyPem: rsa.publicKey,
});
const active = createMlDsaSealIdentity("Fictional current seal");
const oldPin = sha256Hex(new X509Certificate(old.certificatePem).raw);
const key = "retained/fictional-agreement.pdf";

async function pdf(identity: SealIdentity) {
  const document = await PDFDocument.create();
  document.addPage().drawText("Fictional pre-pin agreement");
  return saveSealedPdf(document, identity, {
    name: "Fictional agreement",
    reason: "Completion",
  });
}

function historicalDatabase(
  digest: string,
  certs: string[],
  recorded?: { pin: string; digest: string },
) {
  // Reject every write, including generation of a replacement key.
  return {
    async query(sql: string) {
      if (sql.includes("FROM audit_events"))
        return { rows: recorded ? [recorded] : [] };
      if (sql.includes("FROM envelopes")) return { rows: [{ key, digest }] };
      if (sql === "SELECT id, certificate_pem FROM seal_keys")
        return {
          rows: certs.map((certificate_pem, i) => ({
            id: String(i),
            certificate_pem,
          })),
        };
      throw new Error("Unexpected database access during public-key recovery");
    },
  } as unknown as DbPool;
}

test("pre-pin publication recovers the retired certificate from the exact retained PDF", async () => {
  const bytes = await pdf(old);
  const digest = sha256Hex(bytes);
  const db = historicalDatabase(digest, [
    active.certificatePem,
    old.certificatePem,
  ]);
  const storage = () => ({
    async getObject(requested: string) {
      assert.equal(requested, key);
      return {
        body: Buffer.from(bytes),
        bucketName: "fictional",
        key,
        contentType: "application/pdf",
        contentLength: bytes.length,
      };
    },
  });
  assert.equal(
    await retainedSealPin(db, "example", digest, { storage }),
    oldPin,
  );
  const changed = Buffer.from(bytes);
  changed[8] ^= 1;
  await assert.rejects(
    retainedSealPin(db, "example", digest, { bytes: changed }),
    /differs from the recorded/,
  );
  await assert.rejects(
    retainedSealPin(db, "example", sha256Hex(changed), { bytes: changed }),
    /original completion digest/,
  );
  await assert.rejects(
    retainedSealPin(
      historicalDatabase(sha256Hex(changed), [old.certificatePem]),
      "example",
      sha256Hex(changed),
      { bytes: changed },
    ),
    /No enrolled/,
  );
  const unknown = historicalDatabase(digest, [active.certificatePem]);
  await assert.rejects(
    retainedSealPin(unknown, "example", digest, { bytes }),
    /independently trusted original/,
  );
  await assert.rejects(
    retainedSealPin(db, "example", digest, {
      storage: () => ({
        getObject: async () => {
          throw new Error("not found");
        },
      }),
    }),
    /original sealed PDF could not be read/,
  );
});

test("a restored external trust pin permits historical verification without its private key", async (t) => {
  const bytes = await pdf(old);
  const digest = sha256Hex(bytes);
  const db = historicalDatabase(digest, [active.certificatePem]);
  const prior = process.env.SEAL_HISTORICAL_CERTIFICATE_SHA256;
  t.after(() => {
    if (prior === undefined)
      delete process.env.SEAL_HISTORICAL_CERTIFICATE_SHA256;
    else process.env.SEAL_HISTORICAL_CERTIFICATE_SHA256 = prior;
  });
  process.env.SEAL_HISTORICAL_CERTIFICATE_SHA256 = oldPin;
  assert.equal(await retainedSealPin(db, "example", digest, { bytes }), oldPin);
  process.env.SEAL_HISTORICAL_CERTIFICATE_SHA256 = "invalid";
  await assert.rejects(
    retainedSealPin(db, "example", digest, { bytes }),
    /64-digit/,
  );
});

test("certificate agreements require every guest revision and a trusted final installation seal", async () => {
  const guest = createMlDsaSealIdentity("Fictional guest");
  const first = await pdf(guest);
  const final = await appendRevision(first, {
    signature: {
      fieldName: "Completion",
      reason: "Installation seal",
      signingTime: new Date(),
    },
  });
  assert.ok(final.signedContent);
  const bytes = fillSignature(
    final.bytes,
    Buffer.from(await buildCadesSignature(final.signedContent, old)),
  );
  const digest = sha256Hex(bytes);
  const installed = historicalDatabase(digest, [
    active.certificatePem,
    old.certificatePem,
  ]);
  assert.equal(
    await retainedSealPin(installed, "example", digest, {
      bytes,
      guestCount: 1,
    }),
    oldPin,
  );
  await assert.rejects(
    retainedSealPin(installed, "example", digest, { bytes, guestCount: 2 }),
    /No enrolled/,
  );
  await assert.rejects(
    retainedSealPin(
      historicalDatabase(digest, [guest.certificatePem]),
      "example",
      digest,
      { bytes, guestCount: 1 },
    ),
    /No enrolled/,
  );
});

test("recorded completion pins bypass historical recovery and a mismatched recorded digest fails closed", async () => {
  const digest = "ab".repeat(32);
  const db = historicalDatabase(digest, [], { pin: oldPin, digest });
  assert.equal(await retainedSealPin(db, "example", digest), oldPin);
  await assert.rejects(
    retainedSealPin(db, "example", "cd".repeat(32)),
    /stored seal fingerprint/,
  );
});
