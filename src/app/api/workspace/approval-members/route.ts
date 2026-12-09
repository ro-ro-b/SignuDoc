import { readApprovalRoster } from "@/lib/dual-tenant/approvers";
import { tenantOwnerRead } from "@/lib/dual-tenant/http";

// Who the owner can name to approve agreements from a template:
// {"approvers": [{"walletId": "...", "label": "member@example.com"}]}.
// Read afresh from Dual with the owner's own session; only accepted members
// with the member role, each once, never the owner, a pending invitation or
// someone removed. The workspace's owner only; nothing is written. When Dual
// cannot list the members, the answer says so (503), never an empty list.

export async function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "dual_tenant_approval_members",
    run: async ({ context, presence }) => ({
      approvers: (await readApprovalRoster(context, presence)).map(
        ({ label, walletId }) => ({ label, walletId }),
      ),
    }),
  });
}
