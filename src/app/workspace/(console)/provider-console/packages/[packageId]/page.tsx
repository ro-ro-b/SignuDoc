import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { readProviderConsole } from "@/lib/managed-provider/access";
import { PACKAGE_KIND_LABELS } from "@/lib/managed-provider/protocol";
import {
  listPackageMappings,
  listProviderHandoffs,
  readPackage,
  type ServicePackage,
} from "@/lib/managed-provider/services";

import { Panel, ProviderConsoleFrame } from "../../_components/frame";
import { PrepareHandoffForm } from "../../_components/handoff-forms";
import { HANDOFF_LABELS, pillClass } from "../../_components/labels";
import { LocalTime } from "../../_components/local-time";
import { PackageForm } from "../../_components/package-form";
import { PostActionButton } from "../../_components/post-action";

export const metadata: Metadata = {
  title: "Service package · Provider console",
};

type Params = { params: Promise<{ packageId: string }> };

export default async function ProviderPackagePage({ params }: Params) {
  const { packageId } = await params;
  const state = await readProviderConsole();

  if (state.state !== "ready") notFound();

  const { access, actor, context } = state;
  let pkg: ServicePackage;

  try {
    pkg = await readPackage(context.database, actor, packageId);
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "not_found")
      notFound();
    throw error;
  }

  const owner = actor.role === "owner";
  const now = context.now();
  const [mappings, handoffs] = await Promise.all([
    listPackageMappings(context.database, actor, pkg),
    listProviderHandoffs(context.database, actor, now, { packageId: pkg.id }),
  ]);
  const ready = mappings.filter((mapping) => !mapping.stale);
  const archived = pkg.archivedAt !== null;

  return (
    <ProviderConsoleFrame
      actions={
        <Link className="btn-quiet" href="/workspace/provider-console/packages">
          <ArrowLeft aria-hidden="true" className="size-4" /> All packages
        </Link>
      }
      current="packages"
      description={
        pkg.description ??
        `${PACKAGE_KIND_LABELS[pkg.kind]} package, version ${String(pkg.version)}.`
      }
      network={access.network}
      providerName={access.provider.displayName}
      role={actor.role}
      title={pkg.name}
    >
      <Panel title="What the client’s owner sees">
        <div
          className="well space-y-1.5 p-4"
          style={
            pkg.accent
              ? { borderInlineStart: `4px solid ${pkg.accent}` }
              : undefined
          }
        >
          <p className="text-xs font-semibold uppercase tracking-[0.06em] text-(--tertiary)">
            {pkg.brandLabel}
          </p>
          <p className="text-[0.9375rem] font-bold text-(--fg)">
            {pkg.titlePrefix} · QT-1042
          </p>
          <p className="text-sm text-(--secondary)">
            Roles: {pkg.signingRoles.map((role) => role.label).join(" → ")}
            {pkg.approval === "required"
              ? " · their approval before sending"
              : ""}
          </p>
          <p className="text-xs text-(--tertiary)">
            Suggested signing period {pkg.reminder.signingPeriodDays}{" "}
            {pkg.reminder.signingPeriodDays === 1 ? "day" : "days"} · expires{" "}
            {pkg.reminder.expireAfterDays} days after it is prepared
          </p>
        </div>
        {archived && (
          <p className="notice notice-warning">
            This package is archived and cannot be prepared again.
          </p>
        )}
      </Panel>

      {!archived && (
        <Panel
          description="Each client must allow prepared drafts. The draft is made only when their owner starts it, from their own template."
          title="Prepare a draft for a client"
        >
          <PrepareHandoffForm
            clients={ready.map((mapping) => ({
              name: mapping.clientName,
              relationshipId: mapping.relationshipId,
              templateName: mapping.templateName,
            }))}
            packageId={pkg.id}
            titlePrefix={pkg.titlePrefix}
          />
        </Panel>
      )}

      <Panel
        description="Map a package from a client’s own page, where their templates are listed."
        title="Client templates"
      >
        {mappings.length === 0 ? (
          <p className="text-sm text-(--secondary)">
            Not mapped to any client yet.
          </p>
        ) : (
          <ul className="divide-y divide-(--border)">
            {mappings.map((mapping) => (
              <li
                className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm"
                key={mapping.relationshipId}
              >
                <Link
                  className="font-bold text-(--fg) underline-offset-2 hover:underline"
                  href={`/workspace/provider-console/clients/${mapping.relationshipId}`}
                >
                  {mapping.clientName}
                </Link>
                <span className="text-(--secondary)">
                  → “{mapping.templateName}” ({mapping.roleNames.join(", ")})
                </span>
                {mapping.stale ? (
                  <span className="w-full text-xs text-(--warning)">
                    {mapping.stale}
                  </span>
                ) : (
                  <span className="pill pill-success">Ready</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Prepared drafts">
        {handoffs.length === 0 ? (
          <p className="text-sm text-(--secondary)">
            Nothing prepared from this package yet.
          </p>
        ) : (
          <ul className="divide-y divide-(--border)">
            {handoffs.map((handoff) => {
              const status = HANDOFF_LABELS[handoff.display];

              return (
                <li
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3"
                  key={handoff.id}
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-(--fg)">
                      {handoff.title}
                    </p>
                    <p className="text-xs text-(--tertiary)">
                      {handoff.clientName} · prepared{" "}
                      <LocalTime at={handoff.preparedAt} />
                    </p>
                  </div>
                  <span className={pillClass(status.tone)}>{status.label}</span>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {owner && !archived && (
        <Panel
          description="Changing the number of roles or the approval rule asks you to map the package again for each client. Prepared drafts keep what they were prepared with."
          title="Edit package"
        >
          <PackageForm
            initial={{
              accent: pkg.accent,
              approval: pkg.approval,
              brandLabel: pkg.brandLabel,
              description: pkg.description,
              kind: pkg.kind,
              name: pkg.name,
              reminder: pkg.reminder,
              signingRoles: pkg.signingRoles,
              titlePrefix: pkg.titlePrefix,
            }}
            packageId={pkg.id}
            providerName={access.provider.displayName}
          />
          <div className="border-t border-(--border) pt-4">
            <PostActionButton
              body={{ action: "archive" }}
              confirmText={`Archive ${pkg.name}? It can no longer be prepared; drafts already prepared are not changed.`}
              path={`/api/workspace/provider-console/packages/${pkg.id}`}
              variant="ghost"
            >
              Archive package
            </PostActionButton>
          </div>
        </Panel>
      )}
    </ProviderConsoleFrame>
  );
}
