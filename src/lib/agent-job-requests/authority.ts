import type { SenderPresence } from "../dual-tenant/authority.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { parseOrganization } from "../dual-workspace/contract.ts";
/** Use the organization bound to the authenticated workspace and its live owner on Dual. */
export async function verifiedPrivateRequester(
  presence: SenderPresence,
): Promise<string> {
  const org = await presence.access.read(
    "readOrganization",
    { params: { organizationId: presence.workspace.organizationId } },
    parseOrganization,
    "your organization",
  );
  if (
    org.state !== "ok" ||
    org.data.id !== presence.workspace.organizationId ||
    org.data.ownerId !== presence.workspace.walletId
  )
    throw new TenantError(
      "identity_unproved",
      "Dual could not confirm ownership of this workspace. Open your workspace and try again.",
      409,
    );
  return org.data.name;
}
