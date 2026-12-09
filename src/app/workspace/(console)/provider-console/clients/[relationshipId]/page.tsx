import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Check, Lock } from "lucide-react";

import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { readProviderConsole } from "@/lib/managed-provider/access";
import {
  COLLABORATOR_LABELS,
  PROVIDER_SCOPES,
  SCOPE_DETAILS,
  SCOPE_LABELS,
} from "@/lib/managed-provider/protocol";
import {
  readProviderClientDetail,
  type ProviderClientDetail,
} from "@/lib/managed-provider/services";

import { Panel, ProviderConsoleFrame } from "../../_components/frame";
import {
  MapTemplateForm,
  PrepareHandoffForm,
} from "../../_components/handoff-forms";
import {
  HANDOFF_LABELS,
  pillClass,
  relationshipLabel,
} from "../../_components/labels";
import { LocalTime } from "../../_components/local-time";
import { PostActionButton } from "../../_components/post-action";

export const metadata: Metadata = { title: "Client · Provider console" };

type Params = { params: Promise<{ relationshipId: string }> };

export default async function ProviderClientPage({ params }: Params) {
  const { relationshipId } = await params;
  const state = await readProviderConsole();

  if (state.state !== "ready") notFound();

  const { access, actor, context } = state;
  let detail: ProviderClientDetail;

  try {
    // The relationship must be this provider's, on this network, and visible
    // to this actor; a direct id to anything else is the same 404.
    detail = await readProviderClientDetail(
      context.database,
      actor,
      relationshipId,
      context.now(),
    );
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "not_found")
      notFound();
    throw error;
  }

  const { grant } = detail;
  const owner = actor.role === "owner";
  const status = relationshipLabel(grant);
  const validMappings = detail.mappings.filter((mapping) => !mapping.stale);

  return (
    <ProviderConsoleFrame
      actions={
        <Link className="btn-quiet" href="/workspace/provider-console/clients">
          <ArrowLeft aria-hidden="true" className="size-4" /> All clients
        </Link>
      }
      current="clients"
      description="What this client allowed you, their templates you may map to, and the drafts you prepared for their owner."
      network={access.network}
      providerName={access.provider.displayName}
      role={actor.role}
      title={grant.clientName}
    >
      <Panel
        actions={<span className={pillClass(status.tone)}>{status.label}</span>}
        title="Access"
      >
        {!grant.live ? (
          <p className="notice notice-warning">
            {grant.status === "revoked"
              ? "The client revoked your access. Nothing of theirs is visible any more."
              : grant.status === "ended"
                ? "This relationship has ended. Nothing of the client’s is visible any more."
                : "This client’s workspace changed since they approved you, so the approval no longer applies. Ask them for a new approval with a new code."}
          </p>
        ) : (
          <>
            <ul className="grid gap-2 md:grid-cols-3">
              {PROVIDER_SCOPES.map((scope) => {
                const allowed = grant.scopes.includes(scope);

                return (
                  <li className="well space-y-1 p-3" key={scope}>
                    <p className="flex items-center gap-1.5 text-sm font-bold text-(--fg)">
                      {allowed ? (
                        <Check
                          aria-hidden="true"
                          className="size-4 text-(--success)"
                        />
                      ) : (
                        <Lock
                          aria-hidden="true"
                          className="size-4 text-(--tertiary)"
                        />
                      )}
                      {SCOPE_LABELS[scope]}
                    </p>
                    <p className="text-xs leading-5 text-(--secondary)">
                      {allowed
                        ? SCOPE_DETAILS[scope]
                        : "Not allowed by this client."}
                    </p>
                  </li>
                );
              })}
            </ul>
            <p className="text-sm text-(--secondary)">
              {COLLABORATOR_LABELS[grant.collaborators]} · approved by the
              client&apos;s owner <LocalTime at={grant.approvedAt} />
            </p>
          </>
        )}
        {owner && grant.status === "active" && (
          <PostActionButton
            body={{ action: "end", confirm: true }}
            confirmText={`End your relationship with ${grant.clientName}? Drafts waiting for them are withdrawn, and you would need a new approval to work for them again.`}
            path={`/api/workspace/provider-console/clients/${grant.id}`}
            variant="ghost"
          >
            End relationship
          </PostActionButton>
        )}
      </Panel>

      {grant.live && detail.templates !== null && (
        <Panel
          description="Names and signing roles only. The PDFs, fields and approvers stay in the client’s workspace."
          title="The client’s templates"
        >
          {detail.templates.length === 0 ? (
            <p className="text-sm text-(--secondary)">
              This client has no agreement templates yet.
            </p>
          ) : (
            <ul className="divide-y divide-(--border)">
              {detail.templates.map((template) => (
                <li
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5 text-sm"
                  key={template.id}
                >
                  <span className="font-bold text-(--fg)">{template.name}</span>
                  <span className="text-(--secondary)">
                    {template.roleNames.join(" → ")}
                  </span>
                  {template.approvalRequired && (
                    <span className="pill pill-accent">Needs approval</span>
                  )}
                  {template.routing !== "ordered" && (
                    <span className="pill pill-neutral">
                      {template.routing === "parallel"
                        ? "Any order"
                        : template.routing}
                    </span>
                  )}
                  {template.unusable && (
                    <span className="w-full text-xs text-(--warning)">
                      {template.unusable}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {detail.canMap && (
            <div className="border-t border-(--border) pt-4">
              <h3 className="mb-3 text-sm font-bold text-(--fg)">
                Map a package to one of these templates
              </h3>
              <MapTemplateForm
                packages={detail.packages.map((pkg) => ({
                  approval: pkg.approval,
                  id: pkg.id,
                  name: pkg.name,
                  roleCount: pkg.signingRoles.length,
                }))}
                relationshipId={grant.id}
                templates={detail.templates}
              />
            </div>
          )}
        </Panel>
      )}

      {grant.live && detail.canPrepare && (
        <Panel
          description="A mapped package can be prepared as a draft. The client’s owner names the guests and starts it in their own workspace."
          title="Packages for this client"
        >
          {detail.mappings.length === 0 ? (
            <p className="text-sm text-(--secondary)">
              {detail.templates === null
                ? "This client has not allowed you to see their templates, so no package can be mapped."
                : "No package is mapped to this client yet."}
            </p>
          ) : (
            <ul className="space-y-4">
              {detail.mappings.map((mapping) => (
                <li className="well space-y-3 p-4" key={mapping.packageId}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Link
                      className="text-sm font-bold text-(--fg) underline-offset-2 hover:underline"
                      href={`/workspace/provider-console/packages/${mapping.packageId}`}
                    >
                      {mapping.packageName}
                    </Link>
                    <span className="text-sm text-(--secondary)">
                      → “{mapping.templateName}”
                    </span>
                    {mapping.stale && (
                      <span className="pill pill-warning">
                        Needs mapping again
                      </span>
                    )}
                    {owner && (
                      <span className="ml-auto">
                        <PostActionButton
                          body={{ action: "unmap", relationshipId: grant.id }}
                          path={`/api/workspace/provider-console/packages/${mapping.packageId}`}
                          size="xs"
                          variant="ghost"
                        >
                          Remove mapping
                        </PostActionButton>
                      </span>
                    )}
                  </div>
                  {mapping.stale ? (
                    <p className="text-xs text-(--warning)">{mapping.stale}</p>
                  ) : (
                    <PrepareHandoffForm
                      clients={[
                        {
                          name: grant.clientName,
                          relationshipId: grant.id,
                          templateName: mapping.templateName,
                        },
                      ]}
                      packageId={mapping.packageId}
                      titlePrefix={
                        detail.packages.find(
                          (pkg) => pkg.id === mapping.packageId,
                        )?.titlePrefix ?? mapping.packageName
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {validMappings.length === 0 && detail.mappings.length > 0 && (
            <p className="text-xs text-(--tertiary)">
              Map the package again to prepare drafts.
            </p>
          )}
        </Panel>
      )}

      {grant.live && detail.canPrepare && (
        <Panel title="Prepared drafts">
          <HandoffList handoffs={detail.handoffs} />
        </Panel>
      )}
    </ProviderConsoleFrame>
  );
}

function HandoffList({
  handoffs,
}: {
  handoffs: ProviderClientDetail["handoffs"];
}) {
  if (handoffs.length === 0) {
    return (
      <p className="text-sm text-(--secondary)">
        Nothing prepared for this client yet.
      </p>
    );
  }

  return (
    <ul className="divide-y divide-(--border)">
      {handoffs.map((handoff) => {
        const status = HANDOFF_LABELS[handoff.display];
        const waiting =
          handoff.display === "waiting" || handoff.display === "follow_up";

        return (
          <li
            className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-3"
            key={handoff.id}
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-(--fg)">{handoff.title}</p>
              <p className="text-xs text-(--tertiary)">
                {handoff.packageName} · prepared{" "}
                <LocalTime at={handoff.preparedAt} />
                {handoff.preparedByRole === "member" ? " by a team member" : ""}
                {waiting && (
                  <>
                    {" "}
                    · follow up <LocalTime at={handoff.followUpAt} /> · expires{" "}
                    <LocalTime at={handoff.expiresAt} />
                  </>
                )}
              </p>
            </div>
            <span className={pillClass(status.tone)}>{status.label}</span>
            {waiting && (
              <PostActionButton
                body={{ action: "cancel" }}
                confirmText="Withdraw this prepared draft? The client will no longer be able to start it."
                path={`/api/workspace/provider-console/handoffs/${handoff.id}`}
                size="xs"
                variant="ghost"
              >
                Withdraw
              </PostActionButton>
            )}
          </li>
        );
      })}
    </ul>
  );
}
