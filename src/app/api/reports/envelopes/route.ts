import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import {
  buildReportFileName,
  parseEnvelopeReportFilters,
  openEnvelopeReportCsv,
} from "@/lib/envelope-report";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { buildContentDisposition } from "@/lib/services/storage";
import { getEnv } from "@/lib/utils/env";

const noStore = { "cache-control": "private, no-store" };

// The sender's envelope status report as CSV: every envelope of theirs that
// the filters in the query string match, the same filters as /reports.
// Only ever the signed-in sender's own envelopes.
export async function GET(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const rateLimitResponse = await applyRateLimit({
    category: "envelope_report_export",
    key: buildRateLimitKey(["envelope-report", session.user.id]),
    limit: 30,
    message: "Too many downloads. Please try again in a few minutes.",
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const now = Math.floor(Date.now() / 1000);

  try {
    const filters = parseEnvelopeReportFilters(
      new URL(request.url).searchParams,
    );
    let appUrl: string | null = null;

    try {
      appUrl = getEnv().appUrl ?? null;
    } catch {
      appUrl = null;
    }

    const csv = await openEnvelopeReportCsv(session.user.id, filters, {
      appUrl,
      database: getDb(),
      now,
    });

    return new Response(csv.stream, {
      headers: {
        ...noStore,
        "content-disposition": buildContentDisposition(
          buildReportFileName(now),
        ),
        "content-type": "text/csv; charset=utf-8",
        "x-content-type-options": "nosniff",
        // How many envelopes the file holds, for anyone checking it.
        "x-report-rows": String(csv.rowCount),
      },
    });
  } catch (error) {
    logRouteError(error, {
      category: "envelope_report_export_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while exporting the envelope report.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "The report could not be downloaded. Please try again." },
      { headers: noStore, status: 500 },
    );
  }
}
