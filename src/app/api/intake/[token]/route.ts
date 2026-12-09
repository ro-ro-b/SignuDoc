import { createHash } from "node:crypto";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import { openIntake, submitIntake } from "@/lib/dual-tenant/intake";
import { TenantError } from "@/lib/dual-tenant/protocol";
import {
  assertSameOrigin,
  clientAddress,
  limitRequest,
  readJsonObject,
} from "@/lib/dual-workspace/http";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";

type Route = { params: Promise<{ token: string }> };
const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
};
async function handle(request: Request, { params }: Route, submit: boolean) {
  const { token } = await params;
  try {
    // A rate-limit event can log its path. Keep the shareable capability out
    // of both security events and rate-limit storage.
    const limitContext = new Request(new URL("/api/intake", request.url), {
      headers: request.headers,
    });
    const limited = await limitRequest(limitContext, [
      {
        category: submit ? "intake-submit-ip" : "intake-open-ip",
        key: [clientAddress(request)],
        limit: submit ? 12 : 60,
        windowMs: 60000,
      },
      {
        category: submit ? "intake-submit" : "intake-open",
        key: [
          /^[0-9a-f]{64}$/.test(token)
            ? createHash("sha256").update(token).digest("hex")
            : "invalid",
        ],
        limit: submit ? 30 : 150,
        windowMs: 60000,
      },
    ]);
    if (limited) return limited;
    if (submit) assertSameOrigin(request);
    const c = requireTenantContext();
    const result = submit
      ? await submitIntake(c, token, await readJsonObject(request))
      : await openIntake(c, token);
    return Response.json(result, { headers });
  } catch (e) {
    const invalid = e instanceof TenantError && e.code === "invalid_request";
    const status = invalid ? 400 : e instanceof WorkspaceError ? e.status : 404;
    return Response.json(
      {
        error: invalid
          ? e.message
          : status === 403
            ? "This request must come from the form."
            : "This request form is unavailable.",
      },
      { headers, status },
    );
  }
}
export const GET = (r: Request, p: Route) => handle(r, p, false);
export const POST = (r: Request, p: Route) => handle(r, p, true);
