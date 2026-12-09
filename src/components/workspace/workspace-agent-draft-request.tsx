"use client";

import { Bot } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useConsoleData } from "@/components/workspace/workspace-ui";
import type { TenantTemplateListItem } from "@/lib/dual-tenant/templates";
import {
  draftPath,
  pickRequests,
  savedChoice,
  type DraftFields,
  type DraftRequest,
  type SavedDraftChoice,
} from "./workspace-agent-draft-request-state";
import {
  requestsPath,
  type DraftGalleryController,
} from "./use-workspace-agent-draft-gallery";

export function readTemplateDraftFields(
  form: FormData,
  template: Pick<TenantTemplateListItem, "conditionalThreshold" | "roleNames">,
) {
  return {
    title: String(form.get("title") ?? ""),
    // One guest per role, in the saved role order.
    guests: template.roleNames.map((_, index) => ({
      name: String(form.get(`guestName-${String(index)}`) ?? ""),
      email: String(form.get(`guestEmail-${String(index)}`) ?? ""),
    })),
    ...(template.conditionalThreshold !== undefined
      ? { routingValue: String(form.get("routingValue") ?? "") }
      : {}),
  };
}

function DraftRequestStatus({
  request,
  listening,
}: {
  request: DraftRequest;
  listening: boolean;
}) {
  const path = draftPath(request);
  return (
    <div className="min-w-0 space-y-1.5">
      <p className="break-words text-sm font-semibold text-(--fg)">
        {request.title}
      </p>
      <p className="break-words text-sm text-(--secondary)">
        {request.status === "fulfilled"
          ? path
            ? `Draft prepared by ${request.grantName}`
            : "Draft unavailable"
          : request.status === "failed"
            ? (request.failureReason ??
              "The agent could not prepare this draft.")
            : listening
              ? `Queued for ${request.grantName}`
              : `Queued for ${request.grantName} to reconnect`}
      </p>
      {path ? (
        <Button asChild size="sm" variant="outline">
          <Link href={path}>Open draft for review</Link>
        </Button>
      ) : null}
    </div>
  );
}

function CurrentDraftRequest({
  controller,
  template,
}: {
  controller: DraftGalleryController;
  template: TenantTemplateListItem;
}) {
  const {
    active,
    activeError,
    canResume,
    request,
    busy,
    retry,
    statusInterrupted,
    retryAvailable,
    stopFollowing,
  } = controller;
  if (!active || active.templateId !== template.id) return null;

  const listening = controller.connectionReady(template.id, active.grantId);
  const finished =
    request?.status === "failed" ||
    (request?.status === "fulfilled" && !draftPath(request));
  return (
    <div className="well min-w-0 space-y-3 p-4">
      <div role="status">
        {request ? (
          <DraftRequestStatus listening={listening} request={request} />
        ) : (
          <p className="text-sm font-semibold">
            {busy
              ? "Requesting a private draft…"
              : canResume
                ? "Open the request details to retry with the original title and recipients."
                : "Checking whether SignuDoc saved this request…"}
          </p>
        )}
        {activeError ? (
          <p className="mt-1 text-sm text-(--danger)">{activeError}</p>
        ) : null}
        {statusInterrupted && !finished ? (
          <p className="mt-1 text-sm text-(--secondary)">
            Checking resumes when SignuDoc reconnects.
          </p>
        ) : null}
      </div>
      {retryAvailable || finished ? (
        <div className="flex flex-wrap gap-2">
          {retryAvailable ? (
            <Button
              disabled={!listening}
              onClick={retry}
              size="sm"
              type="button"
              variant="outline"
            >
              Retry the same request
            </Button>
          ) : null}
          {finished ? (
            <Button
              onClick={stopFollowing}
              size="sm"
              type="button"
              variant="ghost"
            >
              Dismiss
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DraftRequestHistory({
  controller,
  template,
}: {
  controller: DraftGalleryController;
  template: TenantTemplateListItem;
}) {
  const { state } = useConsoleData(
    "agent-draft-requests",
    pickRequests,
    `${requestsPath}?templateId=${encodeURIComponent(template.id)}`,
  );
  const known = controller.gallery.data;
  const recent =
    known?.requests.filter((request) => request.templateId === template.id) ??
    [];
  const complete =
    state.status === "ready" && state.data.workspaceId === known?.workspaceId
      ? state.data.requests
      : [];
  const requests = new Map(
    [...complete, ...recent].map((request) => [request.requestId, request]),
  );
  if (controller.active?.templateId === template.id)
    requests.delete(controller.active.requestId);
  if (!requests.size) return null;

  return (
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-semibold">
        Earlier requests
      </summary>
      {[...requests.values()]
        .toSorted((left, right) => right.createdAt - left.createdAt)
        .map((request) => (
          <div className="well min-w-0 p-4" key={request.requestId}>
            <DraftRequestStatus
              listening={controller.connectionReady(
                template.id,
                request.grantId,
              )}
              request={request}
            />
          </div>
        ))}
    </details>
  );
}

function DraftConnectionHelp({
  status,
}: {
  status: DraftGalleryController["gallery"]["status"];
}) {
  if (status === "offline") return "Waiting for SignuDoc to reconnect.";
  if (status === "checking") return "Checking agent connections…";
  if (status === "unavailable")
    return "Agent draft requests are temporarily unavailable.";
  return "Waiting for your agent to connect for automatic pickup.";
}

function DraftRequestPanel({
  choice,
  controller,
  renderFields,
  template,
}: {
  choice?: SavedDraftChoice;
  controller: DraftGalleryController;
  renderFields: (initial?: DraftFields) => ReactNode;
  template: TenantTemplateListItem;
}) {
  const connectionId = useId();
  const noteId = useId();
  const { gallery, active, request, error } = controller;
  const resuming =
    controller.canResume && active?.templateId === template.id ? active : null;
  const grants = gallery.data?.grants ?? [];
  const [selectedGrant, setSelectedGrant] = useState(
    choice?.grantId ?? (grants.length === 1 ? grants[0]?.id : ""),
  );
  const grantId =
    resuming?.grantId ??
    (grants.some((grant) => grant.id === selectedGrant)
      ? selectedGrant
      : grants.length === 1
        ? grants[0]?.id
        : "");
  const ready = Boolean(
    grantId && controller.connectionReady(template.id, grantId),
  );
  const waitingForDraft =
    active?.templateId === template.id &&
    request?.status !== "failed" &&
    !resuming;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || !grantId || waitingForDraft) return;
    const form = new FormData(event.currentTarget);
    controller.start({
      ...readTemplateDraftFields(form, template),
      grantId,
      note: String(form.get("note") ?? ""),
      templateId: template.id,
      ...(choice ? { expectedTemplateSha256: choice.templateSha256 } : {}),
    });
  }

  return (
    <div className="space-y-4">
      <CurrentDraftRequest controller={controller} template={template} />
      {error?.target.templateId === template.id ? (
        <p role="alert" className="text-sm text-(--danger)">
          {error.message}
        </p>
      ) : null}
      {grants.length > 0 && !waitingForDraft ? (
        <form className="space-y-4" onSubmit={submit}>
          <div className="space-y-1.5">
            <label
              className="block text-sm font-semibold"
              htmlFor={connectionId}
            >
              Agent connection
            </label>
            <select
              className="field-input"
              disabled={Boolean(resuming)}
              id={connectionId}
              name="grantId"
              onChange={(event) => setSelectedGrant(event.target.value)}
              required
              value={grantId}
            >
              <option disabled value="">
                Choose a connection
              </option>
              {grants.map((grant) => (
                <option key={grant.id} value={grant.id}>
                  {grant.name}
                  {controller.connectionReady(template.id, grant.id)
                    ? " · Listening"
                    : " · Offline"}
                </option>
              ))}
            </select>
          </div>
          {renderFields(choice)}
          <div className="space-y-1.5">
            <label className="block text-sm font-semibold" htmlFor={noteId}>
              Note for your agent (optional)
            </label>
            <textarea
              className="field-input min-h-20 resize-y"
              id={noteId}
              maxLength={500}
              name="note"
              rows={2}
            />
          </div>
          {grantId && !ready ? (
            <p className="text-sm text-(--secondary)" role="status">
              <DraftConnectionHelp status={gallery.status} />
            </p>
          ) : null}
          <Button disabled={!ready || controller.busy} type="submit">
            {resuming ? "Retry the same request" : "Request draft"}
          </Button>
        </form>
      ) : null}
      {!grants.length && !waitingForDraft ? (
        <p className="text-sm text-(--secondary)" role="status">
          {gallery.status === "ready" ? (
            <>
              Connect an agent with permission to prepare agreements in{" "}
              <Link
                className="font-semibold text-(--accent-ink) underline"
                href="/workspace/agent-access"
              >
                Agent access
              </Link>
              .
            </>
          ) : (
            <DraftConnectionHelp status={gallery.status} />
          )}
        </p>
      ) : null}
      <DraftRequestHistory controller={controller} template={template} />
      <DialogClose asChild>
        <Button type="button" variant="ghost">
          Close
        </Button>
      </DialogClose>
    </div>
  );
}

export function WorkspaceAgentDraftRequest({
  children,
  controller,
  template,
}: {
  children: (initial?: DraftFields) => ReactNode;
  controller: DraftGalleryController;
  template: TenantTemplateListItem;
}) {
  const [open, setOpen] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fieldsId = useId();
  const { gallery, active, error, request } = controller;
  const choice = savedChoice(gallery.data, template);
  const connection = gallery.data?.grants.find(
    (grant) => grant.id === choice?.grantId,
  );
  const listening = Boolean(
    choice && controller.connectionReady(template.id, choice.grantId),
  );
  const following = active?.templateId === template.id;
  const waiting = following && request?.status !== "failed";
  const detailLabel = choice
    ? "Edit draft details"
    : "Ask my agent to prepare a draft";

  function useSavedChoice() {
    if (!choice || !listening || waiting) return;
    controller.start({
      title: choice.title,
      guests: choice.guests,
      ...(choice.routingValue == null
        ? {}
        : { routingValue: choice.routingValue }),
      expectedTemplateSha256: choice.templateSha256,
      grantId: choice.grantId,
      note: "",
      templateId: template.id,
      ...(choice.sourceEnvelopeId
        ? { sourceEnvelopeId: choice.sourceEnvelopeId }
        : {}),
    });
  }

  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <div className="min-w-0 space-y-3">
        {choice && connection ? (
          <div className="well flex min-w-0 flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1.5" id={fieldsId}>
              <p className="break-words text-sm font-bold text-(--fg)">
                {choice.title}
              </p>
              <ul className="space-y-1 text-sm text-(--secondary)">
                {choice.guests.map((guest, index) => (
                  <li className="break-all sm:break-words" key={index}>
                    <span className="font-semibold">
                      {template.roleNames[index]}
                    </span>
                    {" · "}
                    {guest.name} {" · "}
                    {guest.email}
                  </li>
                ))}
              </ul>
              {choice.routingValue != null ? (
                <p className="text-sm text-(--secondary)">
                  Agreement value {choice.routingValue}
                </p>
              ) : null}
              <p className="break-words text-sm text-(--secondary)">
                {listening ? (
                  `${connection.name} is ready to prepare a private draft for review.`
                ) : (
                  <DraftConnectionHelp status={gallery.status} />
                )}
              </p>
              {choice.sourceEnvelopeId ? (
                <Link
                  className="text-sm font-semibold text-(--accent-ink) underline"
                  href={`/workspace/agreements/${encodeURIComponent(choice.sourceEnvelopeId)}`}
                >
                  View reviewed import draft
                </Link>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                aria-describedby={fieldsId}
                className="h-auto min-h-9 whitespace-normal text-left"
                disabled={!listening || waiting || controller.busy}
                onClick={useSavedChoice}
                type="button"
              >
                <Bot aria-hidden="true" />
                Ask my agent to prepare a draft
              </Button>
              <DialogTrigger asChild>
                <Button type="button" variant="outline">
                  {detailLabel}
                  <span className="sr-only"> for {template.name}</span>
                </Button>
              </DialogTrigger>
            </div>
          </div>
        ) : (
          <DialogTrigger asChild>
            <Button
              className="whitespace-normal text-left"
              type="button"
              variant="outline"
            >
              <Bot aria-hidden="true" />
              {detailLabel}
              <span className="sr-only"> from {template.name}</span>
            </Button>
          </DialogTrigger>
        )}
        {following && !open ? (
          <CurrentDraftRequest controller={controller} template={template} />
        ) : null}
        {error?.target.templateId === template.id && !open ? (
          <p className="text-sm text-(--danger)" role="alert">
            {error.message}
          </p>
        ) : null}
      </div>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto sm:max-w-2xl"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          headingRef.current?.focus();
        }}
        showCloseButton={false}
      >
        <DialogHeader className="min-w-0">
          <DialogTitle ref={headingRef} tabIndex={-1}>
            {detailLabel}
          </DialogTitle>
          <DialogDescription>
            Prepare a private draft of{" "}
            <strong className="break-words">{template.name}</strong> for your
            review before recording it on Dual or inviting anyone.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <DraftRequestPanel
            choice={choice}
            controller={controller}
            renderFields={children}
            template={template}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function WorkspaceAgentDraftSource({
  envelopeId,
}: {
  envelopeId: string;
}) {
  const { state } = useConsoleData(
    "agent-draft-source",
    pickRequests,
    `${requestsPath}?envelopeId=${encodeURIComponent(envelopeId)}`,
  );
  const request =
    state.status === "ready"
      ? state.data.requests.find(
          (item) =>
            item.status === "fulfilled" && item.envelopeId === envelopeId,
        )
      : null;

  if (!request) return null;
  return (
    <section
      aria-label="Agent draft preparation"
      className="well space-y-2 p-5"
    >
      <p className="pill pill-accent">Awaiting review</p>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-(--secondary)">Prepared by</dt>
          <dd className="break-words font-semibold">{request.grantName}</dd>
        </div>
        <div>
          <dt className="text-(--secondary)">Source template</dt>
          <dd className="break-words font-semibold">{request.templateName}</dd>
        </div>
        {request.sourceEnvelopeId ? (
          <div>
            <dt className="text-(--secondary)">Draft details copied from</dt>
            <dd>
              <Link
                className="font-semibold text-(--accent-ink) underline"
                href={`/workspace/agreements/${encodeURIComponent(request.sourceEnvelopeId)}`}
              >
                Reviewed import draft
              </Link>
            </dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}
