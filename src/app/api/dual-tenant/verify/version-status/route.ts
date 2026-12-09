import { NextResponse } from "next/server";
import { z } from "zod";

import { getDb } from "@/lib/db/connection";
import { readHolderVersionStatus } from "@/lib/dual-tenant/holder-version-status";
import { logRouteError } from "@/lib/security/logging";
import { readLimitedBody } from "@/lib/utils/limited-body";

const input = z.union([
  z.strictObject({ businessRef: z.string().regex(/^SDT-[0-9A-Z]{12}$/) }),
  z.strictObject({
    objectId: z.string().regex(/^[a-f0-9]{24}$/),
    receiptSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
const noStore = { "cache-control": "no-store" };

// Public references and possession of an exact private receipt are the only
// entry points. No document, full receipt, private successor ID or list travels.
export async function POST(request: Request) {
  try {
    const body = await readLimitedBody(request, 256);
    const payload =
      body && input.safeParse(JSON.parse(new TextDecoder().decode(body)));
    if (!payload || !payload.success)
      return NextResponse.json(
        { error: "Invalid request." },
        { status: 400, headers: noStore },
      );
    try {
      const status = await readHolderVersionStatus(getDb(), payload.data);
      return status
        ? NextResponse.json(status, { headers: noStore })
        : NextResponse.json(
            { error: "Not found." },
            { status: 404, headers: noStore },
          );
    } catch (error) {
      logRouteError(error, {
        category: "dual_tenant_version_status",
        message: "A signed agreement version status could not be read.",
        path: new URL(request.url).pathname,
      });
      return NextResponse.json(
        { status: "version_status_unavailable" },
        { status: 503, headers: noStore },
      );
    }
  } catch {
    return NextResponse.json(
      { error: "Invalid request." },
      { status: 400, headers: noStore },
    );
  }
}
