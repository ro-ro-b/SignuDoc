import { tenantWrite } from "@/lib/dual-tenant/http";
import { checkEnterpriseMemberAccess } from "@/lib/dual-workspace/enterprise-policy";

export async function POST(request: Request) {
  return tenantWrite(request, {
    category: "enterprise-member-access-check",
    run: ({ context, presence, body }) =>
      checkEnterpriseMemberAccess(context, presence, body),
  });
}
