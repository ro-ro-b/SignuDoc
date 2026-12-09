import { isLocalDeployment } from "@/lib/utils/env";

import { handleTenantWorker } from "../worker-handler";

export const maxDuration = 300;

export function POST(request: Request) {
  if (
    process.env.SIGNUDOC_LOCAL_INSTALL !== "1" ||
    process.env.SIGNUDOC_LOCAL_AGREEMENT_WORKER !== "1" ||
    process.env.SIGNUDOC_APP !== "agreements" ||
    process.env.DUAL_WORKSPACE_NETWORK !== "sandbox" ||
    !isLocalDeployment()
  ) {
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  }
  return handleTenantWorker(request, "settlement");
}
