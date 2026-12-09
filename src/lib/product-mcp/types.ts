import type { TenantContext } from "../dual-tenant/context.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { WorkspaceMcpScope } from "./grants.ts";
export type WorkspaceAuthorize = (
  scope: WorkspaceMcpScope,
) => Promise<{ context: TenantContext; presence: SenderPresence }>;
