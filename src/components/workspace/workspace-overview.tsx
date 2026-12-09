"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import {
  Check,
  CircleDashed,
  CircleHelp,
  ExternalLink,
  FileSignature,
} from "lucide-react";

import { WorkspaceFaucetSummary } from "@/components/workspace/workspace-faucet-summary";
import { buttonVariants } from "@/components/ui/button";
import {
  ActionRow,
  ActionStatusPill,
} from "@/components/workspace/workspace-lists";
import {
  Amount,
  BaseUnits,
  CopyValue,
  EmptyState,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  ReadAt,
  RefreshButton,
  SectionMessage,
  useWorkspaceOverview,
} from "@/components/workspace/workspace-ui";
import type { SetupItem } from "@/lib/dual-workspace/console";
import { TEST_CURRENCY } from "@/lib/dual-workspace/protocol";
import { cn } from "@/lib/cn";

// The console's first page: which organization this is, what it holds,
// what is set up, and what happened lately. Each part is read live and
// says plainly when it could not be.

export function WorkspaceOverview({ showAgentJobs = false }: { showAgentJobs?: boolean }) {
  const { refresh, state } = useWorkspaceOverview();

  if (state.status === "loading") {
    return <OverviewSkeleton />;
  }

  if (state.status === "error") {
    return <LoadError message={state.message} onRetry={refresh} />;
  }

  const data = state.data;
  const organization = data.organization;
  const name =
    organization.state === "ok" ? organization.data.name : data.workspace.name;

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-6 px-6 py-6 sm:px-8 sm:py-7 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-3">
          {organization.state === "ok" && organization.data.role ? (
            <span className="pill pill-accent">
              {organization.data.role === "owner"
                ? "You own this organization"
                : `Your role: ${organization.data.role}`}
            </span>
          ) : null}
          <h1 className="break-words text-[clamp(1.75rem,3.4vw,2.375rem)] font-extrabold leading-[1.1] tracking-[-0.035em] text-(--fg)">
            {name}
          </h1>
          <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="font-semibold text-(--secondary)">
              Organization ID
            </dt>
            <dd className="min-w-0">
              <CopyValue
                full
                label="organization ID"
                value={data.workspace.organizationId}
              />
            </dd>
            <dt className="font-semibold text-(--secondary)"><DualText>Domain on Dual</DualText></dt>
            <dd className="min-w-0 break-all font-semibold text-(--fg)">
              {organization.state === "ok" && organization.data.fqdn
                ? organization.data.fqdn
                : data.workspace.fqdn}
            </dd>
            {organization.state === "ok" && organization.data.createdAt ? (
              <>
                <dt className="font-semibold text-(--secondary)">Created</dt>
                <dd className="font-semibold text-(--fg)">
                  {formatDateTime(organization.data.createdAt)}
                </dd>
              </>
            ) : null}
          </dl>
          {organization.state !== "ok" ? (
            <SectionMessage section={organization} />
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {showAgentJobs && <Link className={buttonVariants({ variant: "default" })} href="/workspace/agent-jobs">Request a quote</Link>}
          <RefreshButton busy={state.refreshing} onRefresh={refresh} />
          <a
            className="btn-quiet"
            href={data.consoleUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            Advanced view
            <ExternalLink aria-hidden="true" className="size-3.5" />
            <span className="sr-only"><DualText>(opens Dual Console in a new tab)</DualText></span>
          </a>
        </div>
      </section>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <section
          aria-labelledby="balance-heading"
          className="panel space-y-5 p-6 sm:p-8"
        >
          <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <h2
              className="text-lg font-extrabold tracking-[-0.02em]"
              id="balance-heading"
            >
              {dualLabel(data.network.name)} balance
            </h2>
            <ReadAt at={data.readAt} />
          </div>
          {data.balance.state === "ok" ? (
            <div className="space-y-3">
              <Amount amount={data.balance.data} size="lg" />
              <BaseUnits amount={data.balance.data} />
            </div>
          ) : (
            <SectionMessage section={data.balance} />
          )}
          {data.network.name === "Dual Mainnet" ? (
            <Link className="btn-quiet" href="/workspace/mainnet">Review Mainnet funding and fees</Link>
          ) : <WorkspaceFaucetSummary data={data} />}
        </section>

        <section
          aria-labelledby="setup-heading"
          className="panel space-y-4 p-6 sm:p-8"
        >
          <h2
            className="text-lg font-extrabold tracking-[-0.02em]"
            id="setup-heading"
          >
            Setup
          </h2>
          <ul className="space-y-1">
            {data.setup.map((item) => (
              <SetupRow item={item} key={item.id} />
            ))}
          </ul>
        </section>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <section
          aria-labelledby="activity-heading"
          className="panel space-y-4 p-6 sm:p-8"
        >
          <div className="flex items-center justify-between gap-4">
            <h2
              className="text-lg font-extrabold tracking-[-0.02em]"
              id="activity-heading"
            >
              Recent activity
            </h2>
            <Link
              className="text-sm font-bold text-(--accent-ink) underline-offset-4 hover:underline"
              href="/workspace/activity"
            >
              All activity
            </Link>
          </div>
          {data.recentActions.state !== "ok" ? (
            <SectionMessage section={data.recentActions} />
          ) : data.recentActions.data.length === 0 ? (
            <EmptyState
              body="Actions appear here once your organization mints, transfers or updates objects. Your activity includes the network fee for each action."
              title="No actions yet"
            />
          ) : (
            <ul className="divide-y divide-(--border)">
              {data.recentActions.data.map((action) => (
                <ActionRow action={action} compact key={action.id} />
              ))}
            </ul>
          )}
        </section>

        <section
          aria-labelledby="permissions-heading"
          className="panel space-y-4 p-6 sm:p-8"
        >
          <h2
            className="text-lg font-extrabold tracking-[-0.02em]"
            id="permissions-heading"
          >
            What your role allows
          </h2>
          {data.permissions.state !== "ok" ? (
            <SectionMessage section={data.permissions} />
          ) : (
            <>
              <p className="text-sm text-(--secondary)"><DualText>
                Dual says your role here is</DualText>{" "}
                <strong className="font-bold text-(--fg)">
                  {data.permissions.data.role}
                </strong>
                .
              </p>
              <ul className="space-y-2.5 text-sm">
                <Permission
                  allowed={data.permissions.data.readBalance}
                  label="See the balance"
                />
                {data.network.name !== "Dual Mainnet" && <Permission
                  allowed={data.permissions.data.updateOrganization}
                  label={`Claim ${TEST_CURRENCY} from the faucet`}
                />}
                <Permission
                  allowed={data.permissions.data.readActions}
                  label="See activity"
                />
                <Permission
                  allowed={data.permissions.data.readObjects}
                  label="See objects"
                />
                <Permission
                  allowed={data.permissions.data.readTemplates}
                  label="See templates"
                />
              </ul>
            </>
          )}
          <p className="text-[0.8125rem] leading-5 text-(--tertiary)"><DualText>
            This console reads your organization. Designing templates and
            minting objects happen in Dual Console.
          </DualText></p>
        </section>
      </div>

      <section className="well flex flex-col gap-3 px-6 py-5 sm:flex-row sm:items-center sm:gap-4 sm:px-8">
        <span
          aria-hidden="true"
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-(--paper) text-(--secondary)"
        >
          <FileSignature className="size-5" />
        </span>
        <p className="text-sm leading-6 text-(--secondary)">
          <strong className="font-bold text-(--fg)">
            Send documents from your workspace.
          </strong>{" "}
          On{" "}
          <Link
            className="font-semibold underline-offset-4 hover:underline"
            href="/workspace/agreements"
          >
            Prepare &amp; send
          </Link>
          , send one PDF to between one and ten guests, who sign in turn.
          Your organization pays the network fees on {dualLabel(data.network.name)}.
        </p>
      </section>
    </div>
  );
}

function SetupRow({ item }: { item: SetupItem }) {
  const Icon =
    item.done === true
      ? Check
      : item.done === false
        ? CircleDashed
        : CircleHelp;

  return (
    <li className="flex items-start gap-3 rounded-xl px-1 py-2">
      <span
        aria-hidden="true"
        className={cn(
          "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full",
          item.done === true && "bg-(--success-soft) text-(--success)",
          item.done === false && "bg-(--surface-strong) text-(--secondary)",
          item.done === null && "bg-(--warning-soft) text-(--warning)",
        )}
      >
        <Icon className="size-3.5" strokeWidth={2.5} />
      </span>
      <span
        className={cn(
          "text-sm leading-6",
          item.done === true
            ? "font-semibold text-(--fg)"
            : "text-(--secondary)",
        )}
      >
        {dualLabel(item.label)}
        <span className="sr-only">
          {item.done === true
            ? " (done)"
            : item.done === false
              ? " (not yet)"
              : " (could not be checked)"}
        </span>
      </span>
    </li>
  );
}

function Permission({ allowed, label }: { allowed: boolean; label: string }) {
  return (
    <li className="flex items-center justify-between gap-3">
      <span className="text-(--fg)">{label}</span>
      <ActionStatusPill tone={allowed ? "success" : "neutral"}>
        {allowed ? "Allowed" : "Not allowed"}
      </ActionStatusPill>
    </li>
  );
}

function OverviewSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading your workspace"
      className="space-y-5"
    >
      <section className="panel space-y-4 px-6 py-7 sm:px-8">
        <div className="h-6 w-24 animate-pulse rounded-full bg-[#eeeff4]" />
        <div className="h-9 w-64 max-w-full animate-pulse rounded-full bg-[#eeeff4]" />
        <PanelSkeleton rows={2} />
      </section>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <section className="panel space-y-5 p-6 sm:p-8">
          <div className="h-12 w-56 max-w-full animate-pulse rounded-2xl bg-[#eeeff4]" />
          <PanelSkeleton rows={2} />
        </section>
        <section className="panel p-6 sm:p-8">
          <PanelSkeleton rows={5} />
        </section>
      </div>
    </div>
  );
}
