import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ArrowRight, Check, Lock } from "lucide-react";

import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { providerPageContext } from "@/lib/managed-provider/access";
import { managedProvidersConfigured } from "@/lib/managed-provider/feature";
import { signuDocProductHref } from "@/lib/signudoc-app-links";
import {
  COLLABORATOR_LABELS,
  PROVIDER_SCOPES,
  SCOPE_LABELS,
} from "@/lib/managed-provider/protocol";
import {
  readClientProviders,
  type ClientProvidersData,
} from "@/lib/managed-provider/services";

import { Panel } from "../provider-console/_components/frame";
import {
  actorLabel,
  EVENT_LABELS,
  eventDetail,
  HANDOFF_LABELS,
  pillClass,
  relationshipLabel,
} from "../provider-console/_components/labels";
import { LocalTime } from "../provider-console/_components/local-time";
import { ConnectProviderForm } from "./_components/connect-provider";
import { ProviderAccessControls } from "./_components/provider-access";
import { StartHandoffForm } from "./_components/start-handoff";

export const metadata: Metadata = { title: "Service providers" };

// A client workspace's own record of who provides services to it, what
// each may do, what they prepared, and what happened. Its owner approves,
// narrows and revokes; teammates can look.

export default async function ServiceProvidersPage() {
  const page = await providerPageContext();

  if (!page) notFound();

  let data: ClientProvidersData;

  try {
    data = await readClientProviders(page.context, page.token);
  } catch (error) {
    if (
      error instanceof WorkspaceError &&
      (error.code === "dual_unavailable" || error.code === "dual_rate_limited")
    ) {
      return (
        <p className="notice notice-warning" role="alert">
          Dual could not confirm your access just now. Reload the page to try
          again.
        </p>
      );
    }

    if (error instanceof WorkspaceError) notFound();
    throw error;
  }

  // Off unless providers are configured here, or this workspace already has
  // provider history, which stays reviewable and revocable.
  if (!managedProvidersConfigured() && data.providers.length === 0) notFound();

  const active = data.providers.filter(
    (provider) => provider.status === "active",
  );
  const past = data.providers.filter(
    (provider) => provider.status !== "active",
  );
  const waiting = data.handoffs.filter(
    (handoff) =>
      handoff.display === "waiting" || handoff.display === "follow_up",
  );
  const others = data.handoffs.filter((handoff) => !waiting.includes(handoff));

  return (
    <div className="space-y-5">
      <section className="panel space-y-1.5 px-6 py-6 sm:px-8 sm:py-7">
        <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
          Service providers
        </h1>
        <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
          Businesses you let work for {data.workspace.name}. They never become
          owners or members of your organization and never hold your sign-in.
          You keep your templates, your issuer identity and every decision to
          record, send, sign or pay.
        </p>
      </section>

      {data.canManage && (
        <Panel
          description="Your provider gives you a one-time code. Check it here to see who is asking and for what, then allow as much or as little as you choose."
          title="Connect a provider"
        >
          <ConnectProviderForm workspaceName={data.workspace.name} />
        </Panel>
      )}

      {waiting.length > 0 && (
        <Panel
          description="Each is a draft of one of your own templates, prepared by a provider. Starting one makes an ordinary unsent draft in your workspace."
          title="Prepared for you"
        >
          <ul className="space-y-4">
            {waiting.map((handoff) => (
              <li
                className="well space-y-3 p-4"
                key={handoff.id}
                style={
                  handoff.package?.accent
                    ? {
                        borderInlineStart: `4px solid ${handoff.package.accent}`,
                      }
                    : undefined
                }
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-xs font-semibold uppercase tracking-[0.06em] text-(--tertiary)">
                      {handoff.package?.brandLabel ?? handoff.providerName}
                    </p>
                    <p className="text-[0.9375rem] font-bold text-(--fg)">
                      {handoff.title}
                    </p>
                    <p className="text-xs text-(--secondary)">
                      From your template “{handoff.templateName ?? "(deleted)"}”
                      · prepared by {handoff.providerName} (
                      {actorLabel({ ...handoff.preparedBy, side: "provider" })})
                      · <LocalTime at={handoff.preparedAt} /> · expires{" "}
                      <LocalTime at={handoff.expiresAt} />
                    </p>
                  </div>
                  <span className={pillClass(HANDOFF_LABELS.waiting.tone)}>
                    Waiting for you
                  </span>
                </div>
                {handoff.note && (
                  <p className="rounded-xl bg-(--paper) px-3 py-2 text-sm text-(--secondary)">
                    “{handoff.note}”
                  </p>
                )}
                {handoff.package && (
                  <p className="text-xs text-(--tertiary)">
                    {handoff.package.approval === "required"
                      ? "Your template’s approval applies before you can send. "
                      : ""}
                    Your provider suggests a{" "}
                    {handoff.package.reminder.signingPeriodDays}-day signing
                    period; you choose it when you send.
                  </p>
                )}
                {data.canManage ? (
                  <StartHandoffForm
                    agreementsHref={signuDocProductHref(
                      "agreements",
                      "/workspace/agreements",
                    )}
                    handoffId={handoff.id}
                    packageRoles={
                      handoff.package?.signingRoles.map((role) => role.label) ??
                      []
                    }
                    roleNames={handoff.roleNames}
                  />
                ) : (
                  <p className="text-sm text-(--secondary)">
                    Your workspace&apos;s owner can start it.
                  </p>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      <Panel title="Providers with access">
        {active.length === 0 ? (
          <p className="text-sm text-(--secondary)">
            No provider has access to this workspace.
          </p>
        ) : (
          <ul className="space-y-4">
            {active.map((provider) => (
              <li className="well space-y-3 p-4" key={provider.id}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[0.9375rem] font-bold text-(--fg)">
                      {provider.displayName}
                    </p>
                    <p className="text-xs text-(--secondary)">
                      {provider.organizationName} ·{" "}
                      <code className="font-mono">
                        {provider.organizationId}
                      </code>
                      {provider.supportContact
                        ? ` · ${provider.supportContact}`
                        : ""}
                    </p>
                    <p className="text-xs text-(--tertiary)">
                      Approved <LocalTime at={provider.approvedAt} /> ·{" "}
                      {COLLABORATOR_LABELS[provider.collaborators]}
                    </p>
                  </div>
                  <span className={pillClass("success")}>Active</span>
                </div>
                <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {PROVIDER_SCOPES.map((scope) => (
                    <li className="flex items-center gap-1.5" key={scope}>
                      {provider.scopes.includes(scope) ? (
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
                      <span
                        className={
                          provider.scopes.includes(scope)
                            ? "text-(--fg)"
                            : "text-(--tertiary)"
                        }
                      >
                        {SCOPE_LABELS[scope]}
                      </span>
                      <span className="sr-only">
                        {provider.scopes.includes(scope)
                          ? "(allowed)"
                          : "(not allowed)"}
                      </span>
                    </li>
                  ))}
                </ul>
                {data.canManage && (
                  <details className="border-t border-(--border) pt-3">
                    <summary className="cursor-pointer text-sm font-bold text-(--fg)">
                      Change or revoke access
                    </summary>
                    <div className="pt-3">
                      <ProviderAccessControls
                        collaborators={provider.collaborators}
                        providerName={provider.displayName}
                        relationshipId={provider.id}
                        scopes={provider.scopes}
                      />
                    </div>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
        {past.length > 0 && (
          <div className="border-t border-(--border) pt-4">
            <h3 className="mb-2 text-sm font-bold text-(--fg)">
              Past providers
            </h3>
            <ul className="divide-y divide-(--border)">
              {past.map((provider) => {
                const status = relationshipLabel(provider);

                return (
                  <li
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm"
                    key={provider.id}
                  >
                    <span className="font-semibold text-(--fg)">
                      {provider.displayName}
                    </span>
                    <span className={pillClass(status.tone)}>
                      {provider.status === "revoked"
                        ? "Revoked by you"
                        : "Ended by provider"}
                    </span>
                    <span className="text-xs text-(--tertiary)">
                      <LocalTime at={provider.closedAt} />
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </Panel>

      {others.length > 0 && (
        <Panel title="Earlier prepared drafts">
          <ul className="divide-y divide-(--border)">
            {others.map((handoff) => {
              const status = HANDOFF_LABELS[handoff.display];
              const agreement = handoff.envelopeId
                ? signuDocProductHref(
                    "agreements",
                    `/workspace/agreements/${handoff.envelopeId}`,
                  )
                : undefined;
              const signedQuote =
                handoff.display === "completed" &&
                handoff.package?.kind === "quote_variation" &&
                handoff.envelopeId;
              const job = signedQuote
                ? signuDocProductHref(
                    "agreements",
                    `/workspace/jobs/${handoff.envelopeId}`,
                  )
                : undefined;

              return (
                <li
                  className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-3"
                  key={handoff.id}
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-(--fg)">
                      {handoff.title}
                    </p>
                    <p className="text-xs text-(--tertiary)">
                      {handoff.providerName} · prepared{" "}
                      <LocalTime at={handoff.preparedAt} />
                    </p>
                  </div>
                  <span className={pillClass(status.tone)}>
                    {handoff.display === "dismissed"
                      ? "Set aside"
                      : status.label}
                  </span>
                  {agreement && (
                    <a className="btn-quiet" href={agreement}>
                      Open agreement{" "}
                      <ArrowRight aria-hidden="true" className="size-4" />
                    </a>
                  )}
                  {job && (
                    <a className="btn-quiet" href={job}>
                      Book the work{" "}
                      <ArrowRight aria-hidden="true" className="size-4" />
                    </a>
                  )}
                  {handoff.envelopeId && !agreement && (
                    <span className="text-sm text-(--secondary)">
                      Agreement link unavailable
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      <Panel
        description="Everything a provider or you did here, each side recorded separately."
        title="Access history"
      >
        {data.activity.length === 0 ? (
          <p className="text-sm text-(--secondary)">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-(--border) text-sm">
            {data.activity.map((event) => {
              const detail = eventDetail(event.detail);

              return (
                <li
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2.5"
                  key={event.id}
                >
                  <span className="font-semibold text-(--fg)">
                    {event.actor.side === "provider"
                      ? `${event.providerName}: ${actorLabel(event.actor)}`
                      : actorLabel({
                          ...event.actor,
                          email: event.actor.email,
                        })}
                  </span>
                  <span className="text-(--secondary)">
                    {EVENT_LABELS[event.kind]}
                  </span>
                  {event.actor.side === "client" && (
                    <span className="text-(--secondary)">
                      · {event.providerName}
                    </span>
                  )}
                  {detail && (
                    <span className="text-(--secondary)">· “{detail}”</span>
                  )}
                  <span className="ml-auto text-xs text-(--tertiary)">
                    <LocalTime at={event.at} />
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  );
}
