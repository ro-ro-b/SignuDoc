import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import {
  requireTenantContext,
  type TenantContext,
} from "@/lib/dual-tenant/context";
import { tenantErrorResponse } from "@/lib/dual-tenant/http";
import {
  clientAddress,
  limitRequest,
  NO_STORE,
  readJsonObject,
} from "@/lib/dual-workspace/http";
import { isSameOriginRequest } from "@/lib/security/same-origin";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { maxFileBytes } from "@/lib/private-agent-room/protocol";
import {
  previewPrivateJob,
  sellerPrivateJob,
} from "@/lib/private-agent-room/store";

type Route = { params: Promise<{ jobId: string }> };
async function respond(request: Request, route: Route) {
  if (!privateJobsOrigin())
    return new Response(null, { status: 404, headers: NO_STORE });
  let context: TenantContext | null = null;
  try {
    context = requireTenantContext();
    if (!isSameOriginRequest(request))
      throw new TenantError(
        "forbidden",
        "Use this private job from its original site.",
        403,
      );
    const { jobId } = await route.params;
    const blocked = await limitRequest(request, [
      {
        category: "private_agent_seller",
        key: [clientAddress(request)],
        limit: 120,
        windowMs: 60_000,
      },
    ]);
    if (blocked) return blocked;
    const token =
      /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
        request.headers.get("authorization") ?? "",
      )?.[1] ?? null;
    const result =
      request.method === "GET"
        ? { preview: await previewPrivateJob(context, jobId, token) }
        : await sellerPrivateJob(
            context,
            jobId,
            await readJsonObject(
              request,
              4 * Math.ceil(maxFileBytes / 3) + 8192,
            ),
            token,
          );
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    return tenantErrorResponse(error, request, "private_agent_seller", context);
  }
}
export const GET = respond;
export const POST = respond;
