import { TENANT_WORK_BUDGET_MS } from "@/lib/dual-tenant/worker";
import { ProviderSigningError } from "@/lib/provider-signing";
import { resumeProviderSigningForRequest } from "@/lib/signing-submit-route";
import { smartDemoWorkspaceId } from "@/lib/services/smart-id-demo";
import { isSameOriginRequest } from "@/lib/security/same-origin";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress } from "@/lib/security/request";

export const maxDuration = 300;
export async function POST(request: Request) {
  const workDeadlineMs = Date.now() + TENANT_WORK_BUDGET_MS;
  const reply = (body: object, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (!smartDemoWorkspaceId()) return reply({ error: "Unavailable." }, 404);
  const url = new URL(request.url);
  if (
    (!request.headers.has("origin") &&
      !request.headers.has("sec-fetch-site")) ||
    !isSameOriginRequest(request)
  )
    return reply({ error: "Open the verified signing invitation." }, 403);
  const session = url.searchParams.get("state");
  if (!session || !/^[\w-]{32}$/.test(session))
    return reply({ error: "Invalid demo session." }, 400);
  const limited = await applyRateLimit({
    category: "signing_submit",
    key: buildRateLimitKey([
      "smart-id-demo",
      session,
      getClientIpAddress(request.headers) ?? "unknown",
    ]),
    request,
    limit: 35,
    windowMs: 120_000,
  });
  if (limited) return limited;
  try {
    const result = await resumeProviderSigningForRequest(
      request, session, workDeadlineMs, { smartDemoPoll: true },
    );
    if ("redirectPath" in result)
      return reply({ completed: true, path: result.redirectPath });
    return reply({ pending: true, code: result.verificationCode }, 202);
  } catch (error) {
    if (error instanceof ProviderSigningError && error.problem === "readback")
      return reply(
        {
          error:
            "The saved provider result needs review. Reopen this page to check it.",
        },
        503,
      );
    return reply(
      {
        error:
          "This demo signature could not be confirmed. Review the original invitation.",
      },
      409,
    );
  }
}
