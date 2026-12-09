import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import {
  getEnterprisePolicy,
  setEnterprisePolicy,
} from "@/lib/dual-workspace/enterprise-policy";

export async function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "enterprise-policy-read",
    run: ({ context, presence }) => getEnterprisePolicy(context, presence),
  });
}
export async function POST(request: Request) {
  return tenantWrite(request, {
    category: "enterprise-policy-write",
    run: ({ context, presence, body }) =>
      setEnterprisePolicy(context, presence, body),
  });
}
