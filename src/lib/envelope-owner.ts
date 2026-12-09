import { queryOne, type DbExecutor } from "./db/connection.ts";
import { readWorkspaceMode } from "./dual-workspace/config.ts";
import { deriveTenantKey, openContact } from "./dual-tenant/crypto.ts";

// Who an envelope belongs to: a local account (envelopes.user_id) or a Dual
// workspace (envelopes.workspace_id), never both (a check constraint says
// so). Code that only needs "the owner" reads one value, the owner
// reference: the user id itself, or "workspace-" and the workspace id. A
// Better Auth id never contains a hyphen and a UUID never begins with
// "workspace", so the two can never be confused, and a query of a local
// account (user_id = $1) never matches a workspace's envelope.
//
// A workspace is never a local account and is never looked up by email.

export const WORKSPACE_OWNER_PREFIX = "workspace-";

/** The SQL for an envelope's owner reference, for queries on envelopes. */
export const ENVELOPE_OWNER_REF_SQL = `COALESCE(user_id, '${WORKSPACE_OWNER_PREFIX}' || workspace_id)`;

export function workspaceOwnerRef(workspaceId: string): string {
  return `${WORKSPACE_OWNER_PREFIX}${workspaceId}`;
}

/** The workspace an owner reference names, or null for a local account. */
export function workspaceIdOfOwner(ownerRef: string): string | null {
  return ownerRef.startsWith(WORKSPACE_OWNER_PREFIX)
    ? ownerRef.slice(WORKSPACE_OWNER_PREFIX.length) || null
    : null;
}

export type EnvelopeSender = {
  email: string;
  name: string | null;
  /** Where the sender reviews the envelope, when not the dashboard. */
  reviewPath?: string;
};

/**
 * The sender as signers and the mail see them. For a local account, its
 * name and email. For a workspace, the organization's name, and the
 * notification address the sender left (sealed) when sending; empty when it
 * cannot be opened here, in which case no message goes to the sender.
 */
export async function readEnvelopeSender(
  ownerRef: string,
  envelopeId: string,
  database: DbExecutor,
): Promise<EnvelopeSender | undefined> {
  const workspaceId = workspaceIdOfOwner(ownerRef);

  if (workspaceId === null) {
    return (
      (await queryOne<EnvelopeSender>(
        database,
        `SELECT name, email FROM "user" WHERE id = $1`,
        [ownerRef],
      )) ?? undefined
    );
  }

  const row = await queryOne<{
    contactSealed: Buffer | null;
    name: string;
    organizationId: string | null;
  }>(
    database,
    `
      SELECT
        w.organization_name AS name,
        a.contact_sealed AS "contactSealed",
        a.organization_id AS "organizationId"
      FROM dual_workspaces w
      LEFT JOIN dual_tenant_agreements a
        ON a.envelope_id = $2 AND a.workspace_id = w.id
      WHERE w.id = $1
    `,
    [workspaceId, envelopeId],
  );

  if (!row) {
    return undefined;
  }

  let email = "";
  const mode = readWorkspaceMode();

  if (mode.state === "on" && row.contactSealed && row.organizationId) {
    email =
      openContact(deriveTenantKey(mode.config.key), row.contactSealed, {
        envelopeId,
        organizationId: row.organizationId,
      }) ?? "";
  }

  return {
    email,
    name: row.name,
    reviewPath: `/workspace/agreements/${encodeURIComponent(envelopeId)}`,
  };
}
