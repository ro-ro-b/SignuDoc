import { X509Certificate } from "node:crypto";

import { getDb } from "@/lib/db/connection";
import { readInstallationSealCertificates } from "@/lib/services/seal-identity";

export const dynamic = "force-dynamic";

function describe(pem: string) {
  const cert = new X509Certificate(pem);
  return {
    sha256: cert.fingerprint256.replaceAll(":", "").toLowerCase(),
    algorithm: cert.publicKey.asymmetricKeyType,
    pem: cert.toString(),
  };
}

/** Public signing certificates only. Reading this endpoint never provisions a key. */
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    const certificates = await readInstallationSealCertificates(getDb());
    return Response.json(
      {
        active: certificates.active ? describe(certificates.active) : null,
        historical: certificates.historical.map(describe),
        requiresPostQuantumSeal: certificates.requiresPostQuantumSeal,
      },
      { headers },
    );
  } catch {
    return Response.json(
      { error: "The installation signing certificate could not be confirmed." },
      { status: 503, headers },
    );
  }
}
