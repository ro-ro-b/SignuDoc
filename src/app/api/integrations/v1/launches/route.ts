import { serviceRequest } from "@/lib/dual-tenant/integration-http";
export const POST = (request: Request) => serviceRequest(request, "launch");
export const GET = (request: Request) => serviceRequest(request, "preflight");
