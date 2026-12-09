import { X509Certificate } from "node:crypto";
import { getDb } from "../src/lib/db/connection.ts";
import { readInstallationSealCertificates } from "../src/lib/services/seal-identity.ts";

// Read only public certificate metadata and the named pilot's rollover state.
const db = getDb();
const describe = (pem: string) => {
  const cert = new X509Certificate(pem);
  return {
    sha256: cert.fingerprint256.replaceAll(":", "").toLowerCase(),
    algorithm: cert.publicKey.asymmetricKeyType,
  };
};
try {
  const keys = await readInstallationSealCertificates(db);
  const rows = await db.query<{ certificate_pem: string }>(
    "SELECT certificate_pem FROM seal_keys WHERE retired_at IS NULL",
  );
  let pilot = "disabled";
  if (process.env.DUAL_HOSTED === "1") {
    const result = await db.query<{ status: string }>(
      `
      SELECT CASE WHEN a.registration IS NOT NULL THEN 'published'
                  WHEN e.signed_pdf_sha256 IS NOT NULL THEN 'sealed'
                  ELSE 'in-progress' END AS status
      FROM dual_hosted_agreements a JOIN envelopes e ON e.id = a.envelope_id
      WHERE a.business_ref = $1
    `,
      [process.env.DUAL_HOSTED_REF],
    );
    pilot = result.rows[0]?.status ?? "unused";
  }
  console.log(
    "SIGNUDOC_SEAL_PREFLIGHT",
    JSON.stringify({
      network: process.env.DUAL_WORKSPACE_NETWORK || "sandbox",
      active: keys.active ? describe(keys.active) : null,
      dbActive: rows.rows.map((row) => describe(row.certificate_pem)),
      pilot,
    }),
  );
} finally {
  await db.end();
}
