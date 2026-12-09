import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowRight, Check, Circle } from "lucide-react";

import { readProviderConsole } from "@/lib/managed-provider/access";
import { SCOPE_LABELS } from "@/lib/managed-provider/protocol";
import { listProviderRelationships } from "@/lib/managed-provider/relations";
import {
  listPackages,
  listProviderActivity,
  listProviderHandoffs,
} from "@/lib/managed-provider/services";

import { Panel, ProviderConsoleFrame, Stat } from "./_components/frame";
import {
  actorLabel,
  EVENT_LABELS,
  eventDetail,
  HANDOFF_LABELS,
  pillClass,
  relationshipLabel,
} from "./_components/labels";
import { LocalTime } from "./_components/local-time";
import { ProviderSetupForm } from "./_components/setup-form";

export const metadata: Metadata = { title: "Provider console" };

export default async function ProviderConsolePage() {
  // Checked on every request, from the session and the database alone.
  const state = await readProviderConsole();

  if (state.state === "off") notFound();

  if (state.state === "unavailable") {
    return (
      <p className="notice notice-warning" role="alert">
        Dual could not confirm your access just now. Reload the page to try
        again.
      </p>
    );
  }

  if (state.state === "setup") {
    return (
      <div className="space-y-5">
        <section className="panel space-y-2 px-6 py-6 sm:px-8 sm:py-7">
          <p className="text-xs font-semibold uppercase tracking-[0.08em] text-(--tertiary)">
            Provider console
          </p>
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            Set up your provider console
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
            Work for other businesses&apos; workspaces with their explicit,
            revocable approval. Each client keeps its own organization, its own
            templates and its own signing; you prepare, they start and send.
          </p>
        </section>
        <Panel
          description="Clients see this name when they review your connection code and in their access history."
          title="How clients will see you"
        >
          <ProviderSetupForm />
        </Panel>
      </div>
    );
  }

  const { access, actor, context } = state;
  const now = context.now();
  const [relationships, packages, handoffs, activity] = await Promise.all([
    listProviderRelationships(context.database, actor),
    listPackages(context.database, actor),
    listProviderHandoffs(context.database, actor, now),
    listProviderActivity(context.database, actor, 12),
  ]);
  const activePackages = packages.filter((pkg) => pkg.archivedAt === null);
  const waiting = handoffs.filter(
    (handoff) =>
      handoff.display === "waiting" || handoff.display === "follow_up",
  );
  const followUps = handoffs.filter(
    (handoff) => handoff.display === "follow_up",
  );
  const owner = actor.role === "owner";
  const steps = [
    { done: true, label: "Provider profile set up" },
    {
      done: activePackages.length > 0,
      href: "/workspace/provider-console/packages",
      label: "Create a service package",
    },
    {
      done: access.grants.length > 0,
      href: "/workspace/provider-console/clients",
      label: "Connect a client with a one-time code",
    },
    {
      done: packages.some((pkg) => pkg.mappedClients > 0),
      href: "/workspace/provider-console/clients",
      label: "Map a package to one of the client’s own templates",
    },
    {
      done: handoffs.length > 0,
      href: "/workspace/provider-console/packages",
      label: "Prepare a draft for the client’s owner to start",
    },
  ];

  return (
    <ProviderConsoleFrame
      current="overview"
      description="Clients you work for, the drafts waiting for their owners, and what changed. Every client below approved your access themselves and can revoke it at any time."
      network={access.network}
      providerName={access.provider.displayName}
      role={actor.role}
      title="Overview"
    >
      <section
        aria-label="Summary"
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
      >
        <Stat
          href="/workspace/provider-console/clients"
          label="Active clients"
          value={access.grants.length}
        />
        <Stat
          hint="Prepared, not started yet"
          href="/workspace/provider-console/packages"
          label="Drafts waiting"
          value={waiting.length}
        />
        <Stat
          hint="Past the package’s follow-up day"
          href="#follow-ups"
          label="Follow-ups due"
          value={followUps.length}
        />
        <Stat
          href="/workspace/provider-console/packages"
          label="Service packages"
          value={activePackages.length}
        />
      </section>

      {owner && steps.some((step) => !step.done) && (
        <Panel title="Getting started">
          <ol className="space-y-2">
            {steps.map((step) => (
              <li
                className="flex items-center gap-2.5 text-sm"
                key={step.label}
              >
                {step.done ? (
                  <Check
                    aria-hidden="true"
                    className="size-4 text-(--success)"
                  />
                ) : (
                  <Circle
                    aria-hidden="true"
                    className="size-4 text-(--tertiary)"
                  />
                )}
                <span
                  className={
                    step.done
                      ? "text-(--secondary) line-through"
                      : "font-semibold text-(--fg)"
                  }
                >
                  {step.label}
                </span>
                {!step.done && step.href && (
                  <Link
                    className="text-(--accent-ink) underline-offset-2 hover:underline"
                    href={step.href}
                  >
                    Go
                  </Link>
                )}
                <span className="sr-only">
                  {step.done ? "(done)" : "(to do)"}
                </span>
              </li>
            ))}
          </ol>
        </Panel>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel
          actions={
            <Link
              className="btn-quiet"
              href="/workspace/provider-console/clients"
            >
              All clients <ArrowRight aria-hidden="true" className="size-4" />
            </Link>
          }
          title="Clients"
        >
          {relationships.length === 0 ? (
            <p className="text-sm text-(--secondary)">
              {owner
                ? "No clients yet. Make a connection code on the Clients page and give it to the client’s workspace owner."
                : "No client has allowed your provider’s team yet."}
            </p>
          ) : (
            <ul className="divide-y divide-(--border)">
              {relationships.slice(0, 8).map((grant) => {
                const status = relationshipLabel(grant);

                return (
                  <li key={grant.id}>
                    <Link
                      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-3 hover:bg-(--surface)"
                      href={`/workspace/provider-console/clients/${grant.id}`}
                    >
                      <span className="min-w-0 flex-1 text-sm font-bold text-(--fg)">
                        {grant.clientName}
                      </span>
                      <span className={pillClass(status.tone)}>
                        {status.label}
                      </span>
                      {grant.live && (
                        <span className="w-full text-xs text-(--tertiary)">
                          {grant.scopes.length
                            ? grant.scopes
                                .map((scope) => SCOPE_LABELS[scope])
                                .join(" · ")
                            : "Status only"}
                        </span>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel title="Follow-ups">
          <div id="follow-ups" />
          {followUps.length === 0 ? (
            <p className="text-sm text-(--secondary)">
              Nothing is past its follow-up day.
            </p>
          ) : (
            <ul className="space-y-3">
              {followUps.map((handoff) => (
                <li className="well space-y-1 p-3" key={handoff.id}>
                  <p className="text-sm font-bold text-(--fg)">
                    {handoff.title}
                  </p>
                  <p className="text-xs text-(--secondary)">
                    {handoff.clientName} · expires{" "}
                    <LocalTime at={handoff.expiresAt} />
                  </p>
                  <Link
                    className="text-xs font-semibold text-(--accent-ink) underline-offset-2 hover:underline"
                    href={`/workspace/provider-console/clients/${handoff.relationshipId}`}
                  >
                    Open client
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {handoffs.length > 0 && (
            <p className="text-xs text-(--tertiary)">
              Latest: {HANDOFF_LABELS[handoffs[0]!.display].label.toLowerCase()}{" "}
              · {handoffs[0]!.title}
            </p>
          )}
        </Panel>
      </div>

      {owner && (
        <Panel
          description="Provider and client actors are recorded separately."
          title="Recent activity"
        >
          {activity.length === 0 ? (
            <p className="text-sm text-(--secondary)">Nothing yet.</p>
          ) : (
            <ul className="divide-y divide-(--border) text-sm">
              {activity.map((event) => {
                const detail = eventDetail(event.detail);

                return (
                  <li
                    className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2.5"
                    key={event.id}
                  >
                    <span className="font-semibold text-(--fg)">
                      {actorLabel(event.actor)}
                    </span>
                    <span className="text-(--secondary)">
                      {EVENT_LABELS[event.kind]}
                    </span>
                    {event.clientName && (
                      <span className="text-(--secondary)">
                        · {event.clientName}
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
      )}

      {owner && (
        <Panel
          description="The name and contact your clients see."
          title="Provider profile"
        >
          <ProviderSetupForm
            initial={{
              displayName: access.provider.displayName,
              supportContact: access.provider.supportContact,
            }}
            submitLabel="Save profile"
          />
        </Panel>
      )}
    </ProviderConsoleFrame>
  );
}
