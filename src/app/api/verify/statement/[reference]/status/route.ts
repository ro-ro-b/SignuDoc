import { lookupDocumentStatus } from "@/lib/demo-statement/document-status";
import {
  publicDocumentCheckerOrigin,
  DOCUMENT_REFERENCE,
} from "@/lib/demo-statement/policy";
import {
  tenantContextOrNull,
  withTenantWorkDeadline,
} from "@/lib/dual-tenant/context";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";

export const maxDuration = 30;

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
  if (!DOCUMENT_REFERENCE.test(reference)) return missing();
  const requested = new URL(request.url).searchParams.getAll("network");
  if (
    requested.length &&
    (requested.length !== 1 || requested[0] !== "sandbox")
  )
    return missing();

  try {
    const context = tenantContextOrNull();
    if (!context || workspaceNetwork(context.transport.bases) !== "sandbox") {
      return missing();
    }
    const status = await lookupDocumentStatus(
      withTenantWorkDeadline(context, context.now() + 23_000),
      reference,
    );
    return status ? Response.json(status, { headers }) : missing();
  } catch {
    return Response.json({ status: "unavailable" }, { status: 503, headers });
  }
}
