import { serviceRequest } from "@/lib/dual-tenant/integration-http";
export const POST = (request: Request) => serviceRequest(request, "draft");
