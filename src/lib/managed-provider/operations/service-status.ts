import { queryOne, type DbExecutor } from "../../db/connection.ts";
import { claimView } from "../../dual-workspace/faucet-view.ts";
import type { ClaimRow, ClaimState } from "../../dual-workspace/store.ts";
import type { ProviderNetwork } from "./access.ts";
import { PROVIDER_SCOPE_CTE, scopeParams, type ScopedClient } from "./scope.ts";

// Service status per client, only from records the installation already
// keeps as authority: the invitation outbox, faucet claims, integration
// grants and recovery archives. Nothing here probes a service or infers health
// from the absence of a record; what is not recorded is said to be unknown.

export type SignalTone = "ok" | "attention" | "unknown";

export type ServiceSignal = {
  area: "email" | "funding" | "integrations" | "recovery";
  title: string;
  tone: SignalTone;
  summary: string;
  /** Milliseconds since the epoch of the record behind the summary. */
  asOf: number | null;
  handoff: { path: string; label: string } | null;
};

type StatusRow = {
  invitationsUnknown: number;
  invitationsFailed: number;
  invitationsQueued: number;
  invitationsSent: number;
  latestClaim: {
    id: string;
    state: ClaimState;
    dispatchedAt: number;
    resolvedAt: number | null;
    confirmedAt: number | null;
    nextClaimAt: number | null;
  } | null;
  integrationsActive: number;
  integrationsExpiring: number;
  integrationsRevoking: number;
  archivesConfirmed: number;
  archivesPending: number;
  completedReleased: number;
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export function emailSignal(row: StatusRow): ServiceSignal {
  const base = {
    area: "email" as const,
    title: "Invitation email",
    asOf: null,
    handoff: {
      path: "/workspace/agreements",
      label: "Agreements in the client workspace",
    },
  };
  if (row.invitationsUnknown > 0)
    return {
      ...base,
      tone: "attention",
      summary: `${plural(row.invitationsUnknown, "invitation")} on open agreements ha${row.invitationsUnknown === 1 ? "s" : "ve"} no confirmed delivery outcome. Review delivery before resending anything.`,
    };
  if (row.invitationsFailed > 0)
    return {
      ...base,
      tone: "attention",
      summary: `${plural(row.invitationsFailed, "invitation")} on open agreements could not be delivered and wait${row.invitationsFailed === 1 ? "s" : ""} to be retried.`,
    };
  const total = row.invitationsQueued + row.invitationsSent;
  if (!total)
    return {
      ...base,
      tone: "unknown",
      summary:
        "No invitations are open on this client’s agreements, so there is no recent delivery to report.",
    };
  return {
    ...base,
    tone: "ok",
    summary: `${plural(row.invitationsSent, "invitation")} on open agreements delivered${row.invitationsQueued ? `; ${plural(row.invitationsQueued, "more")} queued` : ""}.`,
  };
}

export function fundingSignal(
  network: ProviderNetwork,
  claim: StatusRow["latestClaim"],
  workspace: Pick<ScopedClient, "workspaceId" | "organizationId">,
): ServiceSignal {
  const base = {
    area: "funding" as const,
    title: network === "mainnet" ? "Network funding" : "Sandbox test DUAL",
    handoff: {
      path: "/workspace/funding",
      label: "Funding in the client workspace",
    },
  };
  if (network === "mainnet")
    return {
      ...base,
      tone: "unknown",
      asOf: null,
      summary: "The client owner can see their balance in Funding.",
    };
  if (!claim)
    return {
      ...base,
      tone: "unknown",
      asOf: null,
      summary: "No faucet claim is recorded for this client.",
    };
  const row: ClaimRow = {
    amount: null,
    balanceAfter: null,
    balanceBefore: null,
    balanceReadback: null,
    confirmedAt: claim.confirmedAt,
    detail: null,
    dispatchedAt: claim.dispatchedAt,
    errorCode: null,
    httpStatus: null,
    id: claim.id,
    nextClaimAt: claim.nextClaimAt,
    organizationId: workspace.organizationId,
    resolvedAt: claim.resolvedAt,
    state: claim.state,
    workspaceId: workspace.workspaceId,
  };
  const view = claimView(row);
  return {
    ...base,
    tone:
      view.open || view.tone === "danger" || view.tone === "warning"
        ? "attention"
        : "ok",
    asOf: claim.confirmedAt ?? claim.resolvedAt ?? claim.dispatchedAt,
    summary: `Latest faucet claim: ${view.label}.`,
  };
}

export function integrationSignal(row: StatusRow): ServiceSignal {
  const base = {
    area: "integrations" as const,
    title: "Integration grants",
    asOf: null,
    handoff: {
      path: "/workspace/integrations",
      label: "Integrations in the client workspace",
    },
  };
  if (row.integrationsRevoking > 0)
    return {
      ...base,
      tone: "attention",
      summary: `${plural(row.integrationsRevoking, "integration grant")} ha${row.integrationsRevoking === 1 ? "s" : "ve"} a revocation requested and not yet completed.`,
    };
  if (row.integrationsExpiring > 0)
    return {
      ...base,
      tone: "attention",
      summary: `${plural(row.integrationsExpiring, "active integration grant")} expire${row.integrationsExpiring === 1 ? "s" : ""} within 7 days.`,
    };
  if (!row.integrationsActive)
    return {
      ...base,
      tone: "unknown",
      summary: "No active integration grants are recorded.",
    };
  return {
    ...base,
    tone: "ok",
    summary: `${plural(row.integrationsActive, "active integration grant")}, none expiring within 7 days.`,
  };
}

export function recoverySignal(row: StatusRow): ServiceSignal {
  const base = {
    area: "recovery" as const,
    title: "Off-host recovery archive",
    asOf: null,
    handoff: {
      path: "/workspace/proof-and-recovery",
      label: "Proof and recovery in the client workspace",
    },
  };
  if (row.archivesPending > 0)
    return {
      ...base,
      tone: "attention",
      summary: `${plural(row.archivesPending, "archive write")} on Dual ${row.archivesPending === 1 ? "is" : "are"} awaiting exact readback. Reopening the archive reconciles ${row.archivesPending === 1 ? "it" : "them"}; nothing is resent.`,
    };
  if (!row.archivesConfirmed)
    return {
      ...base,
      tone: "unknown",
      summary: `No agreement has a confirmed off-host archive (${plural(row.completedReleased, "released agreement")}). Archiving is the client owner’s choice.`,
    };
  return {
    ...base,
    tone: "ok",
    summary: `${row.archivesConfirmed} of ${plural(row.completedReleased, "released agreement")} ha${row.archivesConfirmed === 1 ? "s" : "ve"} a confirmed off-host archive.`,
  };
}

/** Service signals for one scoped client, in the caller's read snapshot. */
export async function readClientServiceStatus(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
  now: number,
): Promise<ServiceSignal[] | null> {
  const row = await queryOne<StatusRow>(
    db,
    `WITH ${PROVIDER_SCOPE_CTE},
     open_invitations AS (
       SELECT i.state FROM provider_scope s
       JOIN public.dual_tenant_agreements a ON a.workspace_id = s.workspace_id
       JOIN public.envelopes e ON e.id = a.envelope_id AND e.workspace_id = s.workspace_id
       JOIN public.dual_tenant_invitations i ON i.envelope_id = a.envelope_id
       WHERE e.status = 'sent'
     ),
     archives AS (
       SELECT r.state FROM provider_scope s
       JOIN public.dual_agreement_archives r ON r.workspace_id = s.workspace_id
     )
     SELECT
       (SELECT count(*) FROM open_invitations WHERE state = 'unknown')::int AS "invitationsUnknown",
       (SELECT count(*) FROM open_invitations WHERE state = 'failed')::int AS "invitationsFailed",
       (SELECT count(*) FROM open_invitations WHERE state IN ('pending', 'leased'))::int AS "invitationsQueued",
       (SELECT count(*) FROM open_invitations WHERE state = 'sent')::int AS "invitationsSent",
       (SELECT json_build_object(
          'id', c.id, 'state', c.state,
          'dispatchedAt', c.dispatched_at,
          'resolvedAt', c.resolved_at, 'confirmedAt', c.confirmed_at,
          'nextClaimAt', c.next_claim_at)
        FROM provider_scope s
        JOIN public.dual_workspace_faucet_claims c
          ON c.workspace_id = s.workspace_id AND c.organization_id = s.organization_id
        ORDER BY c.dispatched_at DESC, c.id DESC LIMIT 1) AS "latestClaim",
       (SELECT count(*) FROM provider_scope s JOIN public.dual_integration_grants g
          ON g.workspace_id = s.workspace_id AND g.organization_id = s.organization_id
        WHERE NOT g.revoke_requested AND g.expires_at > $4)::int AS "integrationsActive",
       (SELECT count(*) FROM provider_scope s JOIN public.dual_integration_grants g
          ON g.workspace_id = s.workspace_id AND g.organization_id = s.organization_id
        WHERE NOT g.revoke_requested AND g.expires_at > $4 AND g.expires_at <= $4 + $5)::int AS "integrationsExpiring",
       (SELECT count(*) FROM provider_scope s JOIN public.dual_integration_grants g
          ON g.workspace_id = s.workspace_id AND g.organization_id = s.organization_id
        WHERE g.revoke_requested AND g.expires_at > $4)::int AS "integrationsRevoking",
       (SELECT count(*) FROM archives
        WHERE jsonb_typeof(state->'receipt') = 'object')::int AS "archivesConfirmed",
       (SELECT count(*) FROM archives
        WHERE jsonb_typeof(state->'pending') = 'object')::int AS "archivesPending",
       (SELECT count(*) FROM provider_scope s
        JOIN public.dual_tenant_agreements a ON a.workspace_id = s.workspace_id
        JOIN public.envelopes e ON e.id = a.envelope_id AND e.workspace_id = s.workspace_id
        WHERE e.status = 'completed' AND a.completion_released_at IS NOT NULL)::int AS "completedReleased",
       (SELECT count(*) FROM provider_scope)::int AS scoped`,
    [
      ...scopeParams({ network, clients: [client] }),
      now,
      WEEK_MS,
    ],
  );
  if (!row || (row as StatusRow & { scoped: number }).scoped !== 1) return null;
  return [
    emailSignal(row),
    fundingSignal(network, row.latestClaim, client),
    integrationSignal(row),
    recoverySignal(row),
  ];
}
