// Run inside the signing installation using its normal configuration. Only a
// fictional probe PDF and public certificate may leave the signing process.
import { X509Certificate } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { getDb } from "../src/lib/db/connection.ts";
import {
  getSealIdentity,
  readInstallationSealCertificates,
  saveInstallSealedPdf,
} from "../src/lib/services/seal-identity.ts";

const args = process.argv.slice(2);
const [network, previous, output] =
  args.length === 1 && args[0] === "--release-proof"
    ? [
        process.env.DUAL_WORKSPACE_NETWORK?.trim() || "sandbox",
        process.env.SIGNUDOC_SEAL_PROOF_FROM,
        "public/verify/installation-proof",
      ]
    : args;
if (
  !output ||
  !["sandbox", "mainnet"].includes(network ?? "") ||
  network !== (process.env.DUAL_WORKSPACE_NETWORK?.trim() || "sandbox") ||
  process.env.SEAL_REQUIRE_ML_DSA_65 !== "true" ||
  !/^(?:[a-f0-9]{64}|empty)$/.test(previous ?? "") ||
  (previous === "empty"
    ? Boolean(process.env.SEAL_MIGRATE_FROM_SHA256)
    : process.env.SEAL_MIGRATE_FROM_SHA256 !== previous)
) {
  throw new Error(
    "Provide the target network, approved prior fingerprint (or empty), output directory and matching strict installation policy.",
  );
}

const pin = (cert: X509Certificate) =>
  cert.fingerprint256.replaceAll(":", "").toLowerCase();
const database = getDb();
try {
  const observed = await readInstallationSealCertificates(database);
  if (observed.active) {
    const active = new X509Certificate(observed.active);
    const historical = observed.historical.map((pem) =>
      pin(new X509Certificate(pem)),
    );
    if (
      pin(active) !== previous &&
      !(
        active.publicKey.asymmetricKeyType === "ml-dsa-65" &&
        (previous === "empty" || historical.includes(previous!))
      )
    ) {
      throw new Error(
        "Active certificate differs from the approved installation.",
      );
    }
  } else if (previous !== "empty") {
    throw new Error("The approved previous certificate is missing.");
  }
  const identity = await getSealIdentity({ database });
  const cert = new X509Certificate(identity.certificateChainPem[0]!);
  if (cert.publicKey.asymmetricKeyType !== "ml-dsa-65")
    throw new Error("ML-DSA-65 required.");
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  page.drawText("SignuDoc installation signature check", {
    x: 48,
    y: 720,
    size: 18,
  });
  page.drawText("Fictional document. No agreement or participant.", {
    x: 48,
    y: 680,
    size: 12,
  });
  page.drawText(network + " / " + new Date().toISOString(), {
    x: 48,
    y: 650,
    size: 12,
  });
  const sealed = await saveInstallSealedPdf(pdf, "signed-document", {
    identity,
    database,
  });
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "certificate.pem"), cert.toString());
  await writeFile(join(output, "agreement-check.pdf"), sealed);
  console.log(
    "Verified installation signing operation for",
    network,
    pin(cert),
  );
} finally {
  await database.end();
}
