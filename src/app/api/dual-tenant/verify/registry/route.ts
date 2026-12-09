import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/connection";
import { tenantRegistry } from "@/lib/dual-tenant/publish";
import { logRouteError } from "@/lib/security/logging";

// Public: every workspace agreement this install has completed and
// released, by reference and final SHA-256. No names, addresses, titles or
// document contents.

export async function GET(request: Request) {
  try {
    return new NextResponse(await tenantRegistry(getDb(), process.env.DUAL_WORKSPACE_NETWORK === "mainnet" ? "mainnet" : "sandbox"), {
      headers: {
        "cache-control": "public, max-age=30",
        "content-type": "application/json; charset=utf-8",
      },
    });
  } catch (error) {
    logRouteError(error, {
      category: "dual_tenant_registry",
      message: "The workspace agreement registry could not be read.",
      path: new URL(request.url).pathname,
    });

    return NextResponse.json(
      { error: "Not available." },
      { headers: { "cache-control": "no-store" }, status: 503 },
    );
  }
}
