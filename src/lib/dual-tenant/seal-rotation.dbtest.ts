import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import { test } from "node:test";

import { PDFDocument } from "pdf-lib";

import { checkCertificateAgreement } from "../../../public/verify/dual/lib/seal-check.js";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { recordAuditEvent, verifyAuditChain } from "../services/audit.ts";
import { fillSignature } from "../services/pdf-incremental.ts";
import { appendRevision } from "../services/pdf-revision.ts";
import {
  buildCadesSignature,
  createSelfSignedSealIdentity,
  saveSealedPdf,
  sha256Hex,
  type SealIdentity,
} from "../services/pdf-seal.ts";
import {
  encryptPrivateKey,
  secretKeyFor,
  getSealIdentity,
  resetSealIdentityCache,
} from "../services/seal-identity.ts";
import { retainedSealPin } from "./publish.ts";

function fingerprint(identity: SealIdentity) {
  return sha256Hex(new X509Certificate(identity.certificateChainPem[0]!).raw);
}

async function completeCertificatePdf(install: SealIdentity) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const guest = createSelfSignedSealIdentity({
    commonName: "Fictional test guest",
    organization: null,
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
  });
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Fictional certificate agreement");
  const signedByGuest = await saveSealedPdf(pdf, guest, {
    name: "Fictional test guest",
    reason: "Agreement signature",
  });
  const completion = await appendRevision(signedByGuest, {
    signature: {
      fieldName: "SignuDoc installation seal",
      reason: "Agreement completion",
      signingTime: new Date(),
    },
  });
  assert.ok(completion.signedContent);
  const cms = await buildCadesSignature(completion.signedContent, install);
  return fillSignature(completion.bytes, Buffer.from(cms));
}

test("an explicitly migrated RSA installation retains its original agreement pin and reuses one new ML-DSA key", async (t) => {
  const database = await openTestDatabase();
  const previousPool = replaceDbPoolForTests(database);
  const activeKey = async () =>
    (
      await database.query<{ id: string; certificate_pem: string }>(
        "SELECT id, certificate_pem FROM seal_keys WHERE retired_at IS NULL",
      )
    ).rows[0];

  const priorKey = await activeKey();
  const generatedKeys: string[] = [];
  const userId = randomUUID();
  const envelopeId = randomUUID();
  t.after(async () => {
    resetSealIdentityCache();
    if (previousPool) replaceDbPoolForTests(previousPool);
    try {
      await database.query('DELETE FROM "user" WHERE id = $1', [userId]);
      await database.query("DELETE FROM seal_keys WHERE id = ANY($1::text[])", [
        generatedKeys,
      ]);
      if (priorKey) {
        await database.query(
          "UPDATE seal_keys SET retired_at = NULL WHERE id = $1",
          [priorKey.id],
        );
      }
    } finally {
      await database.end();
    }
  });

  const env = { BETTER_AUTH_SECRET: randomUUID() };
  const rsa = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const legacy = createSelfSignedSealIdentity({
    commonName: "Fictional original installation",
    publicKeyPem: rsa.publicKey,
    privateKeyPem: rsa.privateKey,
  });
  if (priorKey)
    await database.query("UPDATE seal_keys SET retired_at = 1 WHERE id = $1", [
      priorKey.id,
    ]);
  const originalId = randomUUID();
  await database.query(
    "INSERT INTO seal_keys (id, certificate_pem, encrypted_private_key, created_at) VALUES ($1,$2,$3,1)",
    [
      originalId,
      legacy.certificatePem,
      encryptPrivateKey(
        legacy.privateKeyPem,
        secretKeyFor("signudoc/seal-key/v1", env),
      ),
    ],
  );
  generatedKeys.push(originalId);
  resetSealIdentityCache();
  const original = await getSealIdentity({ database, env });
  const originalRow = await activeKey();
  assert.ok(originalRow);
  const originalPin = fingerprint(original);
  assert.equal(originalRow.certificate_pem, original.certificateChainPem[0]);
  const sealedPdf = await completeCertificatePdf(original);
  const completedSha256 = sha256Hex(sealedPdf);
  const signedPdfKey = `fictional/${envelopeId}/signed.pdf`;

  await database.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role) VALUES ($1, $2, $3, true, $4)',
    [userId, "Fictional sender", `${userId}@example.test`, "admin"],
  );
  await database.query(
    `INSERT INTO envelopes (id, user_id, title, status, source_pdf_key,
        source_pdf_filename, source_pdf_size_bytes, source_pdf_hash, page_count,
        signed_pdf_key, signed_pdf_sha256, completed_at)
      VALUES ($1, $2, 'Fictional certificate agreement', 'completed', $3,
        'original.pdf', 1, $4, 1, $5, $6, extract(epoch from now())::bigint)`,
    [
      envelopeId,
      userId,
      `fictional/${envelopeId}/original.pdf`,
      sha256Hex(new Uint8Array([0])),
      signedPdfKey,
      completedSha256,
    ],
  );
  resetSealIdentityCache();
  const required = { ...env, SEAL_REQUIRE_ML_DSA_65: "true" };
  await assert.rejects(
    getSealIdentity({ database, env: required }),
    /required/,
  );
  await assert.rejects(
    getSealIdentity({
      database,
      env: { ...env, BETTER_AUTH_SECRET: randomUUID() },
    }),
    /Restore/,
  );
  await assert.rejects(
    getSealIdentity({
      database,
      env: { ...required, SEAL_MIGRATE_FROM_SHA256: "0".repeat(64) },
    }),
    /approved migration/,
  );
  assert.equal((await activeKey())?.id, originalId);
  const authorized = { ...required, SEAL_MIGRATE_FROM_SHA256: originalPin };
  const [rotated, retry] = await Promise.all([
    getSealIdentity({ database, env: authorized }),
    getSealIdentity({ database, env: authorized }),
  ]);
  assert.equal(fingerprint(rotated), fingerprint(retry));
  assert.equal(
    new X509Certificate(rotated.certificateChainPem[0]!).publicKey
      .asymmetricKeyType,
    "ml-dsa-65",
  );
  const rotatedRow = await activeKey();
  assert.ok(rotatedRow);
  generatedKeys.push(rotatedRow.id);
  assert.notEqual(rotatedRow.id, originalRow.id);
  assert.equal(rotatedRow.certificate_pem, rotated.certificateChainPem[0]);
  const retired = await database.query<{ retired: boolean }>(
    "SELECT retired_at IS NOT NULL AS retired FROM seal_keys WHERE id = $1",
    [originalRow.id],
  );
  assert.equal(retired.rows[0]?.retired, true);
  resetSealIdentityCache();
  const newPin = fingerprint(
    await getSealIdentity({ database, env: required }),
  );
  assert.equal(newPin, fingerprint(rotated));
  assert.notEqual(newPin, originalPin);

  // A completion made before the audit stored pins still resolves to its
  // retired RSA certificate by checking every revision of the retained file.
  assert.equal(
    await retainedSealPin(database, envelopeId, completedSha256, {
      bytes: sealedPdf,
      guestCount: 1,
    }),
    originalPin,
  );
  await recordAuditEvent(
    {
      actorType: "system",
      envelopeId,
      event: "completed",
      metadata: {
        sealCertificateSha256: originalPin,
        signedPdfSha256: completedSha256,
      },
    },
    database,
  );

  const retained = await retainedSealPin(database, envelopeId, completedSha256);
  assert.equal(retained, originalPin);
  const proof = await checkCertificateAgreement(
    { bytes: sealedPdf, pinSha256: retained },
    1,
  );
  assert.equal(proof?.verdict, "SEAL_VALID_PINNED", JSON.stringify(proof));
  assert.equal(
    (
      await checkCertificateAgreement(
        { bytes: sealedPdf, pinSha256: newPin },
        1,
      )
    )?.verdict,
    "REJECTED",
  );

  const changed = Buffer.from(sealedPdf);
  changed[6] ^= 1;
  await assert.rejects(
    retainedSealPin(database, envelopeId, sha256Hex(changed)),
    { code: "mismatch" },
  );
  assert.equal(
    (
      await checkCertificateAgreement(
        { bytes: changed, pinSha256: retained },
        1,
      )
    )?.verdict,
    "REJECTED",
  );
  assert.deepEqual(await verifyAuditChain(envelopeId, database), {
    ok: true,
    chainedEvents: 1,
  });
});
