import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { createSelfSignedSealIdentity, saveSealedPdf } from "./pdf-seal.ts";

/** A freshly sealed fictional document for verifier tests. */
export async function sealedTestDocument() {
  const keys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const identity = createSelfSignedSealIdentity({
    commonName: "Example test installation",
    privateKeyPem: keys.privateKey,
    publicKeyPem: keys.publicKey,
  });
  const document = await PDFDocument.create();
  document.addPage().drawText("Fictional agreement for verifier tests");
  const sealed = Buffer.from(await saveSealedPdf(document, identity, {
    name: "Example test installation",
    reason: "Verifier test",
  }));
  return { sealed, certificate: new X509Certificate(identity.certificatePem) };
}
