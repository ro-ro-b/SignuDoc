"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";

import {
  Amount,
  CopyValue,
  EmptyState,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  ReadAt,
  RefreshButton,
  SectionMessage,
  useConsoleData,
} from "@/components/workspace/workspace-ui";
import type {
  ActionView,
  ListData,
  ObjectView,
  TemplateView,
} from "@/lib/dual-workspace/console";
import { cn } from "@/lib/cn";

// Activity, objects and templates: what Dual Sandbox holds for this
// organization, newest first, read live with the person's own permissions.

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

export function ActionStatusPill({
  children,
  tone,
}: {
  children: ReactNode;
  tone: Tone;
}) {
  return <span className={cn("pill", `pill-${tone}`)}>{children}</span>;
}

const STATUS: Record<string, { label: string; tone: Tone }> = {
  completed: { label: "Settled", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  pending: { label: "Waiting to settle", tone: "warning" },
};

export function ActionRow({
  action,
  compact = false,
}: {
  action: ActionView;
  compact?: boolean;
}) {
  const status = STATUS[action.status] ?? {
    label: action.status,
    tone: "neutral" as const,
  };

  return (
    <li className="flex flex-col gap-2 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[0.9375rem] font-bold capitalize text-(--fg)">
            {action.name.replaceAll("_", " ")}
          </span>
          <ActionStatusPill tone={status.tone}>{dualLabel(status.label)}</ActionStatusPill>
        </div>
        <p className="text-[0.8125rem] text-(--tertiary)">
          {formatDateTime(action.createdAt)}
          {action.affectedObjects > 0
            ? `, ${String(action.affectedObjects)} object${action.affectedObjects === 1 ? "" : "s"}`
            : ""}
        </p>
        {!compact ? <CopyValue label="action ID" value={action.id} /> : null}
      </div>
      {action.fee ? (
        <div className="shrink-0 sm:text-right">
          <span className="sr-only">Fee: </span>
          <Amount
            amount={action.fee}
            rounding={compact ? "up" : "nearest"}
            fixedDecimals={!compact}
            size="sm"
          />
        </div>
      ) : null}
    </li>
  );
}

function ObjectRow({ object }: { object: ObjectView }) {
  return (
    <li className="flex flex-col gap-2 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0 space-y-1">
        <p className="text-[0.9375rem] font-bold text-(--fg)">
          {object.name ?? "Untitled object"}
        </p>
        {object.description ? (
          <p className="line-clamp-2 text-sm leading-6 text-(--secondary)">
            {object.description}
          </p>
        ) : null}
        <p className="text-[0.8125rem] text-(--tertiary)">
          Changed {formatDateTime(object.modifiedAt ?? object.createdAt)}
        </p>
      </div>
      <dl className="grid shrink-0 gap-1 text-[0.8125rem] sm:min-w-[15rem]">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-(--secondary)">Object</dt>
          <dd className="min-w-0">
            <CopyValue label="object ID" value={object.id} />
          </dd>
        </div>
        {object.templateId ? (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-(--secondary)">Template</dt>
            <dd className="min-w-0">
              <CopyValue label="template ID" value={object.templateId} />
            </dd>
          </div>
        ) : null}
        {object.owner ? (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-(--secondary)">Owner</dt>
            <dd className="min-w-0">
              <CopyValue label="owner address" value={object.owner} />
            </dd>
          </div>
        ) : null}
      </dl>
    </li>
  );
}

function TemplateRow({ template }: { template: TemplateView }) {
  return (
    <li className="flex flex-col gap-2 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0 space-y-1">
        <p className="text-[0.9375rem] font-bold text-(--fg)">
          {template.name}
        </p>
        <p className="text-[0.8125rem] text-(--tertiary)">
          {template.actions === 0
            ? "No actions defined"
            : `${String(template.actions)} action${template.actions === 1 ? "" : "s"}`}
          , created {formatDateTime(template.createdAt)}
        </p>
      </div>
      <CopyValue label="template ID" value={template.id} />
    </li>
  );
}

type Kind = "activity" | "objects" | "templates";

const COPY: Record<
  Kind,
  { description: string; emptyBody: string; emptyTitle: string; title: string }
> = {
  activity: {
    description:
      "Your organization’s network actions and fees, newest first.",
    emptyBody:
      "Actions appear here once your organization mints, transfers or updates objects.",
    emptyTitle: "No actions yet",
    title: "Activity",
  },
  objects: {
    description:
      "The objects your organization has issued on this network, newest first.",
    emptyBody:
      "Mint your first object from a template in Dual Console. It appears here once Dual records it.",
    emptyTitle: "No objects yet",
    title: "Objects",
  },
  templates: {
    description:
      "The kinds of object your organization has designed. Each one is a blueprint for what you issue.",
    emptyBody:
      "Design a template in Dual Console: what each object carries, how it looks, and who may act on it.",
    emptyTitle: "No templates yet",
    title: "Templates",
  },
};

function pickList(
  payload: unknown,
): ListData<ActionView | ObjectView | TemplateView> | null {
  return typeof payload === "object" &&
    payload !== null &&
    "list" in payload &&
    typeof payload.list === "object" &&
    payload.list !== null
    ? (payload.list as ListData<ActionView | ObjectView | TemplateView>)
    : null;
}

export function WorkspaceList({ kind }: { kind: Kind }) {
  const { refresh, state } = useConsoleData(kind, pickList);
  const copy = COPY[kind];

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            {copy.title}
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
            {dualLabel(copy.description)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <RefreshButton
            busy={
              state.status === "loading" ||
              (state.status === "ready" && state.refreshing)
            }
            onRefresh={refresh}
          />
          {state.status === "ready" ? (
            <a
              className="btn-quiet"
              href={state.data.consoleUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              Advanced view
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span className="sr-only"><DualText>(opens Dual Console in a new tab)</DualText></span>
            </a>
          ) : null}
        </div>
      </section>

      {state.status === "loading" ? (
        <section aria-busy="true" className="panel p-6 sm:p-8">
          <PanelSkeleton rows={6} />
        </section>
      ) : state.status === "error" ? (
        <LoadError message={state.message} onRetry={refresh} />
      ) : (
        <section className="panel space-y-4 p-6 sm:p-8">
          <ReadAt at={state.data.readAt} />
          {state.data.items.state !== "ok" ? (
            <SectionMessage section={state.data.items} />
          ) : state.data.items.data.length === 0 ? (
            <EmptyState body={copy.emptyBody} title={copy.emptyTitle} />
          ) : (
            <ul className="divide-y divide-(--border)">
              {kind === "activity"
                ? (state.data.items.data as ActionView[]).map((action) => (
                    <ActionRow action={action} key={action.id} />
                  ))
                : kind === "objects"
                  ? (state.data.items.data as ObjectView[]).map((object) => (
                      <ObjectRow key={object.id} object={object} />
                    ))
                  : (state.data.items.data as TemplateView[]).map(
                      (template) => (
                        <TemplateRow key={template.id} template={template} />
                      ),
                    )}
            </ul>
          )}
          {state.data.items.state === "ok" &&
          state.data.items.data.length >= 25 ? (
            <p className="text-[0.8125rem] text-(--tertiary)"><DualText>
              Showing the newest 25. Dual Console lists them all.
            </DualText></p>
          ) : null}
        </section>
      )}
    </div>
  );
}
