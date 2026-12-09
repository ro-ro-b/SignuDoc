import { handleTenantWorker } from "../dual-tenant/worker-handler";

export const maxDuration = 300;

export function GET(request: Request) {
  return handleTenantWorker(request, "kickoffs");
}
