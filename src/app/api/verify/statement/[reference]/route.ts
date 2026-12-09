import { issuedStatementProof } from "@/lib/demo-statement/journal";
import { findMainnetReceiptIssuer } from "@/lib/demo-statement/mainnet-issuer";
import {
  DEMO_STATEMENT_REFERENCE,
  publicDocumentCheckerOrigin,
  DOCUMENT_REFERENCE,
} from "@/lib/demo-statement/policy";
import { tenantContextOrNull } from "@/lib/dual-tenant/context";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  const { reference } = await params;
  const headers = new Headers({
    "cache-control": "no-store",
    vary: "Origin",
    "x-content-type-options": "nosniff",
  });
  const origin = publicDocumentCheckerOrigin(request.headers.get("origin"));
  if (origin) {
    headers.set("access-control-allow-origin", origin);
  }
  const missing = () =>
    Response.json({ code: "not_found" }, { status: 404, headers });
  if (
    !DEMO_STATEMENT_REFERENCE.test(reference) &&
    !DOCUMENT_REFERENCE.test(reference)
  )
    return missing();
  try {
    const context = tenantContextOrNull();
    if (!context) return missing();
    const network = workspaceNetwork(context.transport.bases);
    const requested = new URL(request.url).searchParams.getAll("network");
    if (
      requested.length &&
      (requested.length !== 1 || requested[0] !== network)
    )
      return missing();
    if (network === "mainnet" && !DOCUMENT_REFERENCE.test(reference))
      return missing();
    const receipt = await issuedStatementProof(
      context.database,
      reference,
      network,
    );
    if (!receipt) return missing();
    if (network === "sandbox") return Response.json(receipt, { headers });

    const registration = findMainnetReceiptIssuer(
      receipt.proof.issuer,
      receipt.anchor,
    );
    if (!registration || receipt.issuerHeld !== true) return missing();
    return Response.json({ ...receipt, registration }, { headers });
  } catch {
    return Response.json({ code: "unavailable" }, { status: 503, headers });
  }
}
