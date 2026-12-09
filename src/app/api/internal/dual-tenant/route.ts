import { handleTenantWorker } from "./worker-handler";

export const maxDuration = 300;

export function GET(request: Request) {
  return handleTenantWorker(request, "all");
}

export { GET as POST };
