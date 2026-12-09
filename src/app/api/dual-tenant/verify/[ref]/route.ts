import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/connection";
import { tenantRecordDocument } from "@/lib/dual-tenant/publish";
import { logRouteError } from "@/lib/security/logging";

// Public: the published record of one completed workspace agreement
// (signudoc-tenant-record-v1), exactly as stored when it was released. 404
// for anything else, so the answer does not say whether a reference exists.

type RouteContext = { params: Promise<{ ref: string }> };

export async function GET(request: Request, routeContext: RouteContext) {
  const { ref } = await routeContext.params;
  const businessRef = ref.replace(/\.json$/, "");

  try {
    const body = await tenantRecordDocument(getDb(), businessRef);

    return body
      ? new NextResponse(body, {
          headers: {
            "cache-control": "public, max-age=300",
            "content-type": "application/json; charset=utf-8",
          },
        })
      : NextResponse.json(
          { error: "Not found." },
          { headers: { "cache-control": "public, max-age=30" }, status: 404 },
        );
  } catch (error) {
    logRouteError(error, {
      category: "dual_tenant_record",
      message: "A workspace agreement record could not be read.",
      path: new URL(request.url).pathname,
    });

    return NextResponse.json(
      { error: "Not available." },
      { headers: { "cache-control": "no-store" }, status: 503 },
    );
  }
}
