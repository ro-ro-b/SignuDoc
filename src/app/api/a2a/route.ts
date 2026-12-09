import { A2aError, handleA2a } from "@/lib/a2a/protocol";
import {
  getListedPrivateJobTask,
  getPrivateJobTask,
  sendPrivateJobMessage,
} from "@/lib/a2a/jobs";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import {
  clientAddress,
  limitRequest,
  NO_STORE,
} from "@/lib/dual-workspace/http";
import { PrivateJobTerminalError } from "@/lib/private-agent-room/store";
import { logSecurityEvent } from "@/lib/security/logging";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: Request) {
  const origin = privateJobsOrigin();
  if (!origin) return new Response(null, { status: 404, headers: NO_STORE });

  async function context() {
    const blocked = await limitRequest(request, [
      {
        category: "private_agent_seller",
        key: [clientAddress(request)],
        limit: 120,
        windowMs: 60_000,
      },
    ]);
    if (blocked) throw new A2aError("rateLimit", 429);
    return requireTenantContext();
  }

  return handleA2a(request, {
    origin,
    send: async (call, input) => {
      try {
        return await sendPrivateJobMessage(await context(), call, input);
      } catch (error) {
        if (error instanceof PrivateJobTerminalError)
          throw new A2aError("unsupported");
        throw error;
      }
    },
    get: async (call, input) => getPrivateJobTask(await context(), call, input),
    list: async (call, input) =>
      getListedPrivateJobTask(await context(), call, input),
    onUnexpectedError: () =>
      logSecurityEvent("error", {
        category: "private_agent_a2a",
        message: "A private job request failed unexpectedly.",
        path: "/api/a2a",
      }),
  });
}
