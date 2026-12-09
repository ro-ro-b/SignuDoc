import { queryMany } from "../db/connection.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  requiredSignerChecks,
  type SignerCheckMethod,
} from "../signer-checks.ts";
import { SIGNING_LINK_TTL_SECONDS } from "../types/domain.ts";
import type { TenantContext } from "./context.ts";
import { approvalClearSql, tenantV2TablesExist } from "./store.ts";

type SignedGuest = {
  envelopeId: string;
  workspaceId: string;
  title: string;
  status: "sent" | "completed" | "declined" | "voided";
  accessCodeHash: string | null;
  accountUserId: string | null;
  requireEmailCode: boolean;
};

/**
 * The invitation keeps the link binding after the signer row consumes the token.
 * A lost mail acknowledgement can leave a delivered invitation marked unknown.
 */
export async function readSignedGuest(
  context: TenantContext | null,
  token: string,
  verifiedMethods: readonly SignerCheckMethod[],
): Promise<SignedGuest | null> {
  if (
    !context ||
    !token ||
    token.length > 256 ||
    !verifiedMethods.includes("email_code") ||
    !(await tenantV2TablesExist(context.database))
  )
    return null;

  const matches = await queryMany<SignedGuest>(
    context.database,
    `
      SELECT e.id AS "envelopeId", e.workspace_id AS "workspaceId", e.title, e.status,
             s.access_code_hash AS "accessCodeHash", s.user_id AS "accountUserId",
             s.require_email_code AS "requireEmailCode"
      FROM dual_tenant_invitations i
      JOIN dual_tenant_agreements a ON a.envelope_id = i.envelope_id
      JOIN envelopes e ON e.id = a.envelope_id AND e.workspace_id = a.workspace_id
      JOIN signers s ON s.id = i.signer_id AND s.envelope_id = e.id AND s.sign_order = i.position
      WHERE i.token_sha256 = $1 AND i.state IN ('sent', 'unknown') AND s.role = 'signer'
        AND s.status = 'signed' AND s.signed_at IS NOT NULL AND s.require_email_code
        AND e.status IN ('sent', 'completed', 'declined', 'voided')
        AND coalesce(e.expires_at, s.turn_started_at + $3::bigint) > $2
        AND ${approvalClearSql("i.envelope_id")}
        AND NOT dual_tenant_withdrawal_held(i.envelope_id)
      LIMIT 2
    `,
    [
      hashOpaqueToken(token),
      Math.floor(context.now() / 1000),
      SIGNING_LINK_TTL_SECONDS,
    ],
  );

  const [row] = matches;
  return matches.length === 1 &&
    requiredSignerChecks(row).every((method) =>
      verifiedMethods.includes(method),
    )
    ? row
    : null;
}
