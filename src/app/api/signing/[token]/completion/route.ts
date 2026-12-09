import { tenantContextOrNull } from "@/lib/dual-tenant/context";
import {
  readGuestCompletion,
  readGuestVerificationBundle,
} from "@/lib/dual-tenant/guest-completion";
import { createDownloadResponse } from "@/lib/download-response";
import { DownloadAccessError } from "@/lib/downloads";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress } from "@/lib/security/request";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { verifiedMethodsForRequest } from "@/lib/signing-route";

const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function unavailable() {
  return Response.json(
    { error: "Signing confirmation is unavailable." },
    { headers, status: 404 },
  );
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  try {
    const verified = verifiedMethodsForRequest(token, request);
    if (!verified.includes("email_code")) return unavailable();

    const context = tenantContextOrNull();
    if (!context) return unavailable();
    const file = new URL(request.url).searchParams.get("file");
    if (file !== null && file !== "verification-bundle") return unavailable();

    const category = file
      ? "signing_completion_download"
      : "signing_completion_status";
    const limit = await applyRateLimit({
      category,
      key: buildRateLimitKey([
        category,
        token,
        getClientIpAddress(request.headers) ?? "unknown",
      ]),
      limit: file ? 12 : 60,
      request,
      windowMs: file ? 5 * 60 * 1000 : 60 * 1000,
    });
    if (limit) {
      limit.headers.set("cache-control", headers["cache-control"]);
      return limit;
    }

    if (file === null) {
      const completion = await readGuestCompletion(context, token, verified);
      return completion
        ? Response.json(completion, { headers })
        : unavailable();
    }
    const bundle = await readGuestVerificationBundle(context, token, verified);
    if (!bundle) return unavailable();

    const response = await createDownloadResponse(bundle, {
      storageService: context.storage(),
    });
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  } catch (error) {
    if (
      error instanceof DownloadAccessError &&
      [404, 409].includes(error.statusCode)
    )
      return unavailable();
    logRouteError(error, {
      category: "signing_completion_failure",
      message: "Could not read the signing confirmation.",
      path: "/api/signing/[token]/completion",
    });
    return Response.json(
      { error: "Signing confirmation could not be loaded. Try again shortly." },
      { headers, status: 500 },
    );
  }
}
