import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { readProviderConsole } from "@/lib/managed-provider/access";
import {
  COLLABORATOR_LABELS,
  SCOPE_LABELS,
} from "@/lib/managed-provider/protocol";
import {
  listProviderInvitations,
  listProviderRelationships,
} from "@/lib/managed-provider/relations";

import { Panel, ProviderConsoleFrame } from "../_components/frame";
import { InviteClientForm } from "../_components/invite-client";
import {
  INVITATION_LABELS,
  pillClass,
  relationshipLabel,
} from "../_components/labels";
import { LocalTime } from "../_components/local-time";
import { PostActionButton } from "../_components/post-action";

export const metadata: Metadata = { title: "Clients · Provider console" };

export default async function ProviderClientsPage() {
  const state = await readProviderConsole();

  if (state.state !== "ready") {
    if (state.state === "setup") return <SetupFirst />;
    notFound();
  }

  const { access, actor, context } = state;
  const now = context.now();
  const owner = actor.role === "owner";
  const [relationships, invitations] = await Promise.all([
    listProviderRelationships(context.database, actor),
    listProviderInvitations(context.database, actor, now),
  ]);

  return (
    <ProviderConsoleFrame
      current="clients"
      description={
        owner
          ? "Each client is a business that owns its own workspace. They approve your access with a one-time code, choose its scopes, and can narrow or revoke it at any time."
          : "Clients that allowed your provider’s team. Their owners approved this access and can change it at any time."
      }
      network={access.network}
      providerName={access.provider.displayName}
      role={actor.role}
      title="Clients"
    >
      {owner && (
        <Panel
          description="Make a one-time code and give it to the client’s workspace owner yourself. They enter it under More → Service providers in their own workspace."
          title="Connect a client"
        >
          <InviteClientForm />
        </Panel>
      )}

      <Panel title="Your clients">
        {relationships.length === 0 ? (
          <p className="text-sm text-(--secondary)">No clients yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-left text-sm">
              <thead className="text-xs uppercase tracking-[0.06em] text-(--tertiary)">
                <tr>
                  <th className="py-2 pr-3 font-semibold" scope="col">
                    Client
                  </th>
                  <th className="py-2 pr-3 font-semibold" scope="col">
                    Status
                  </th>
                  <th className="py-2 pr-3 font-semibold" scope="col">
                    Allowed
                  </th>
                  <th className="py-2 font-semibold" scope="col">
                    Since
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-(--border)">
                {relationships.map((grant) => {
                  const status = relationshipLabel(grant);

                  return (
                    <tr key={grant.id}>
                      <td className="py-3 pr-3">
                        <Link
                          className="font-bold text-(--fg) underline-offset-2 hover:underline"
                          href={`/workspace/provider-console/clients/${grant.id}`}
                        >
                          {grant.clientName}
                        </Link>
                        <span className="block text-xs text-(--tertiary)">
                          {COLLABORATOR_LABELS[grant.collaborators]}
                        </span>
                      </td>
                      <td className="py-3 pr-3">
                        <span className={pillClass(status.tone)}>
                          {status.label}
                        </span>
                      </td>
                      <td className="py-3 pr-3 text-(--secondary)">
                        {grant.live
                          ? grant.scopes.length
                            ? grant.scopes
                                .map((scope) => SCOPE_LABELS[scope])
                                .join(" · ")
                            : "Status only"
                          : "Nothing"}
                      </td>
                      <td className="py-3 text-(--secondary)">
                        <LocalTime at={grant.closedAt ?? grant.approvedAt} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {owner && (
        <Panel
          description="Only a code’s last four characters are kept here; the code itself was shown once."
          title="Connection codes"
        >
          {invitations.length === 0 ? (
            <p className="text-sm text-(--secondary)">No codes yet.</p>
          ) : (
            <ul className="divide-y divide-(--border)">
              {invitations.map((invitation) => {
                const status = INVITATION_LABELS[invitation.state];

                return (
                  <li
                    className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3"
                    key={invitation.id}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-(--fg)">
                        {invitation.clientLabel}
                      </p>
                      <p className="text-xs text-(--tertiary)">
                        Code ending {invitation.codeHint} · made{" "}
                        <LocalTime at={invitation.createdAt} />
                        {invitation.state === "open" && (
                          <>
                            {" "}
                            · expires <LocalTime at={invitation.expiresAt} />
                          </>
                        )}
                      </p>
                      <p className="text-xs text-(--secondary)">
                        Asks for:{" "}
                        {invitation.requestedScopes.length
                          ? invitation.requestedScopes
                              .map((scope) => SCOPE_LABELS[scope])
                              .join(" · ")
                          : "status only"}
                        {" · "}
                        {COLLABORATOR_LABELS[invitation.collaborators]}
                      </p>
                    </div>
                    <span className={pillClass(status.tone)}>
                      {status.label}
                    </span>
                    {invitation.state === "open" && (
                      <PostActionButton
                        body={{ action: "withdraw", id: invitation.id }}
                        confirmText={`Withdraw the code for ${invitation.clientLabel}? It will stop working at once.`}
                        path="/api/workspace/provider-console/invitations"
                        variant="ghost"
                      >
                        Withdraw
                      </PostActionButton>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      )}
    </ProviderConsoleFrame>
  );
}

function SetupFirst() {
  return (
    <p className="notice notice-accent">
      Set up your provider profile first, on the{" "}
      <Link
        className="font-semibold underline"
        href="/workspace/provider-console"
      >
        provider console overview
      </Link>
      .
    </p>
  );
}
