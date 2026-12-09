import assert from "node:assert/strict";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import forge from "node-forge";
import type { DbPool } from "../db/connection.ts";
import {
  checkCertificateAgreement,
  checkSeal,
  VERDICT,
} from "../../../public/verify/dual/lib/seal-check.js";
import { verifyDetachedCms } from "../../../public/verify/dual/lib/cms.js";
import {
  createMlDsaSealIdentity,
  ML_DSA_65_OID,
} from "./ml-dsa-certificate.ts";
import {
  buildCadesSignature,
  createSelfSignedSealIdentity,
  saveSealedPdf,
  sha256Hex,
} from "./pdf-seal.ts";
import { der } from "./der.ts";
import { CMS_OIDS } from "./signer-cms.ts";
import { fillSignature } from "./pdf-incremental.ts";
import { appendRevision } from "./pdf-revision.ts";
import { getSealIdentity, trustedInstallSealPins } from "./seal-identity.ts";

const install = createMlDsaSealIdentity(
  "Fictional ML-DSA seal",
  "Étude & Finch",
);
const certificate = new X509Certificate(install.certificatePem);
const pin = sha256Hex(certificate.raw);
const options = {
  name: "Fictional installation",
  reason: "Fictional agreement completion",
};

async function makePdf() {
  const document = await PDFDocument.create();
  document.addPage().drawText("Fictional agreement for local verification");
  return document;
}

test("new ML-DSA-65 X.509 installation seal covers the PDF and checks against the original pin", async () => {
  assert.equal(certificate.publicKey.asymmetricKeyType, "ml-dsa-65");
  assert.ok(certificate.verify(certificate.publicKey));
  assert.match(certificate.subject, /Étude & Finch/);
  const bytes = await saveSealedPdf(await makePdf(), install, options);
  const report = await checkSeal({ bytes, pinSha256: pin });
  assert.equal(report.verdict, VERDICT.VALID_PINNED);
  assert.deepEqual(report.signed_attributes, {
    content_type: "data",
    message_digest: "matches the signed bytes",
    signing_certificate: "matches (SHA-512)",
    signing_time: null,
    digest_algorithm: "SHA-512",
    signature_algorithm: "ML-DSA-65",
  });
  assert.equal((await checkSeal({ bytes })).verdict, VERDICT.INTACT_UNPINNED);
  assert.equal(
    (await checkSeal({ bytes, pinSha256: "00".repeat(32) })).verdict,
    VERDICT.REJECTED,
  );
  const changed = Buffer.from(bytes);
  changed[8] ^= 1;
  assert.equal(
    (await checkSeal({ bytes: changed, pinSha256: pin })).verdict,
    VERDICT.REJECTED,
  );
});

test("ML-DSA/CMS rejects altered signatures, altered content, and substituted digest and signature identifiers", async () => {
  const content = Buffer.from("Fictional agreement");
  const cms = Buffer.from(await buildCadesSignature(content, install));
  const verify = (cmsDer: Uint8Array, data = content) =>
    verifyDetachedCms({
      cmsDer,
      content: data,
      requireSigningCertificate: true,
    });
  const corrupt = Buffer.from(cms);
  corrupt[corrupt.length - 1] ^= 1;
  await assert.rejects(verify(corrupt), { code: "SIGNATURE_INVALID" });
  await assert.rejects(verify(cms, Buffer.from("Fictional agreement!")), {
    code: "CONTENT_DIGEST_MISMATCH",
  });
  // The digest set and SignerInfo are outside the signed attributes.
  for (const index of [
    cms.indexOf(der.oid(CMS_OIDS.sha512)),
    cms.lastIndexOf(der.oid(ML_DSA_65_OID)),
  ]) {
    assert.ok(index > 0);
    const altered = Buffer.from(cms);
    altered[index + der.oid(ML_DSA_65_OID).length - 1] -= 1;
    await assert.rejects(verify(altered));
  }
});

test("classical guest revision remains valid under a pinned ML-DSA-65 completion seal", async () => {
  const rsa = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const guest = createSelfSignedSealIdentity({
    commonName: "Fictional guest",
    privateKeyPem: rsa.privateKey,
    publicKeyPem: rsa.publicKey,
  });
  const original = await saveSealedPdf(await makePdf(), guest, options);
  assert.equal(
    (
      await checkSeal({
        bytes: original,
        pinSha256: sha256Hex(new X509Certificate(guest.certificatePem).raw),
      })
    ).verdict,
    VERDICT.VALID_PINNED,
  );
  const final = await appendRevision(original, {
    signature: {
      fieldName: "Installation",
      reason: "Agreement completion",
      signingTime: new Date(),
    },
  });
  assert.ok(final.signedContent);
  const bytes = fillSignature(
    final.bytes,
    Buffer.from(await buildCadesSignature(final.signedContent, install)),
  );
  const checked = await checkCertificateAgreement({ bytes, pinSha256: pin }, 1);
  assert.equal(checked?.verdict, VERDICT.VALID_PINNED);
  assert.equal(
    (await checkCertificateAgreement({ bytes, pinSha256: pin }, 2))?.verdict,
    VERDICT.REJECTED,
  );
  await assert.rejects(
    buildCadesSignature(Buffer.of(1), {
      ...install,
      privateKeyPem: rsa.privateKey,
    }),
    /does not match/,
  );
});

test("strict operator-provisioned ML-DSA keys survive reload, reject mismatches and reject conflicting key sources", async () => {
  const env = {
    SEAL_REQUIRE_ML_DSA_65: "true",
    SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64: Buffer.from(
      install.certificatePem,
    ).toString("base64"),
    SEAL_ML_DSA_PRIVATE_KEY_BASE64: Buffer.from(install.privateKeyPem).toString(
      "base64",
    ),
  };
  assert.equal(
    new X509Certificate(
      (await getSealIdentity({ env })).certificateChainPem[0]!,
    ).fingerprint256,
    certificate.fingerprint256,
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_REQUIRE_ML_DSA_65: "on" } }),
    /true or false/,
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_P12_BASE64: "conflict" } }),
    /PKCS#12/,
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_ML_DSA_PRIVATE_KEY_BASE64: "" } }),
    /both/,
  );
  const other = createMlDsaSealIdentity("Fictional other key");
  await assert.rejects(
    getSealIdentity({
      env: {
        ...env,
        SEAL_ML_DSA_PRIVATE_KEY_BASE64: Buffer.from(
          other.privateKeyPem,
        ).toString("base64"),
      },
    }),
    /must match/,
  );
});

test("configured rollover requires the actual self-signed predecessor and preserves both installation pins", async () => {
  const rsa = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const legacy = createSelfSignedSealIdentity({
    commonName: "Fictional legacy installation",
    privateKeyPem: rsa.privateKey,
    publicKeyPem: rsa.publicKey,
  });
  const oldPin = sha256Hex(new X509Certificate(legacy.certificatePem).raw);
  const legacyKey = forge.pki.privateKeyFromPem(legacy.privateKeyPem);
  const oldCertificate = forge.pki.certificateFromPem(legacy.certificatePem);
  function bundle(certificate: forge.pki.Certificate) {
    const p12 = forge.pkcs12.toPkcs12Asn1(legacyKey, [certificate], "fixture", {
      algorithm: "3des",
    });
    return Buffer.from(forge.asn1.toDer(p12).getBytes(), "binary").toString(
      "base64",
    );
  }
  const replacement = {
    SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64: Buffer.from(
      install.certificatePem,
    ).toString("base64"),
    SEAL_ML_DSA_PRIVATE_KEY_BASE64: Buffer.from(install.privateKeyPem).toString(
      "base64",
    ),
    SEAL_REQUIRE_ML_DSA_65: "true",
  };
  const env = {
    ...replacement,
    SEAL_P12_BASE64: bundle(oldCertificate),
    SEAL_P12_PASSWORD: "fixture",
    SEAL_MIGRATE_FROM_SHA256: oldPin,
  };
  const identity = await getSealIdentity({ env });
  assert.equal(
    sha256Hex(new X509Certificate(identity.certificateChainPem[0]!).raw),
    pin,
  );
  const historical = await saveSealedPdf(await makePdf(), legacy, options);
  const current = await saveSealedPdf(await makePdf(), identity, options);
  assert.equal(
    (await checkSeal({ bytes: historical, pinSha256: oldPin })).verdict,
    VERDICT.VALID_PINNED,
  );
  assert.equal(
    (await checkSeal({ bytes: current, pinSha256: pin })).verdict,
    VERDICT.VALID_PINNED,
  );
  assert.equal(
    (await checkSeal({ bytes: historical, pinSha256: pin })).verdict,
    VERDICT.REJECTED,
  );
  const db = { query: async () => ({ rows: [] }) } as unknown as DbPool;
  assert.deepEqual(
    await trustedInstallSealPins(db, env),
    new Set([oldPin, pin]),
  );
  assert.deepEqual(
    await trustedInstallSealPins(db, {
      ...replacement,
      SEAL_HISTORICAL_CERTIFICATE_SHA256: oldPin,
    }),
    new Set([oldPin, pin]),
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_MIGRATE_FROM_SHA256: pin } }),
    /predecessor fingerprint/,
  );
  await assert.rejects(
    trustedInstallSealPins(db, { ...env, SEAL_MIGRATE_FROM_SHA256: pin }),
    /predecessor fingerprint/,
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_REQUIRE_ML_DSA_65: "false" } }),
    /requires/,
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_P12_PASSWORD: "incorrect" } }),
  );
  await assert.rejects(
    getSealIdentity({ env: { ...env, SEAL_ML_DSA_PRIVATE_KEY_BASE64: "" } }),
    /both/,
  );

  // Issuer and subject deliberately have the same name. The issuer's
  // different key must defeat a self-signature check even with an exact pin.
  const issuerKey = forge.pki.rsa.generateKeyPair(2048).privateKey;
  const issuedCertificate = forge.pki.certificateFromPem(legacy.certificatePem);
  issuedCertificate.sign(issuerKey, forge.md.sha256.create());
  const issuedPem = forge.pki.certificateToPem(issuedCertificate);
  await assert.rejects(
    getSealIdentity({
      env: {
        ...env,
        SEAL_P12_BASE64: bundle(issuedCertificate),
        SEAL_MIGRATE_FROM_SHA256: sha256Hex(new X509Certificate(issuedPem).raw),
      },
    }),
    /self-signed RSA end-entity/,
  );
  const authority = forge.pki.certificateFromPem(legacy.certificatePem);
  authority.setExtensions([
    { name: "basicConstraints", critical: true, cA: true },
  ]);
  authority.sign(legacyKey, forge.md.sha256.create());
  await assert.rejects(
    getSealIdentity({
      env: {
        ...env,
        SEAL_P12_BASE64: bundle(authority),
        SEAL_MIGRATE_FROM_SHA256: sha256Hex(
          new X509Certificate(forge.pki.certificateToPem(authority)).raw,
        ),
      },
    }),
    /self-signed RSA end-entity/,
  );
});
