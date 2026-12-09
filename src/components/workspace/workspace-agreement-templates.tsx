"use client";

import { dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { ArrowLeft, FileSignature, Trash2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  readTemplateDraftFields,
  WorkspaceAgentDraftRequest,
} from "@/components/workspace/workspace-agent-draft-request";
import type { DraftFields } from "./workspace-agent-draft-request-state";
import { useWorkspaceAgentDraftGallery } from "./use-workspace-agent-draft-gallery";
import {
  EmptyState,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  postWorkspace,
  RefreshButton,
  useIsWorkspaceOwner,
} from "@/components/workspace/workspace-ui";
import { cn } from "@/lib/cn";
import type { TenantTemplateListItem } from "@/lib/dual-tenant/templates";

// The workspace's agreement templates: each one an agreement's PDF and
// fields, kept for its roles in role order instead of its guests, and how
// its guests are invited: in that order (ordered), or all at once to sign
// in any order (parallel). Using one names a new guest for each role and
// makes an ordinary draft; nothing reaches Dual and no one is invited until
// Record on Dual, then Send, on that draft.

type LoadState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { items: TenantTemplateListItem[]; refreshing: boolean; status: "ready" };

const SIGNED_OUT = "/workspace/start?mode=sign-in&ended=1";

/** Who decides at each step of a template's approval route, in order. */
function routeReviewers(
  route: NonNullable<TenantTemplateListItem["approvalRoute"]>,
): string {
  return route
    .map((step, index) =>
      `${String(index + 1)}. ${step.kind === "owner" ? "Workspace owner" : step.label}`,
    )
    .join(" → ");
}

function countLabel(count: number, singular: string): string {
  return `${String(count)} ${count === 1 ? singular : `${singular}s`}`;
}

/** A template made before routing was kept reads as ordered. */
function isParallel(template: Pick<TenantTemplateListItem, "routing">): boolean {
  return template.routing === "parallel";
}

/** Where the guest in the role at `index` signs, in words. */
function signsWhen(
  roles: readonly string[],
  index: number,
  parallel: boolean,
): string {
  if (roles.length === 1) {
    return "the only signer";
  }

  if (parallel) {
    return "signs in any order";
  }

  return index === 0 ? "signs first" : `signs after ${roles[index - 1]!}`;
}

/** The guest for one role: the role's place in the order, a name and an email address. */
function GuestFields({
  agent,
  index,
  initial,
  parallel,
  roles,
  showSigningOrder = true,
  group,
}: {
  agent: boolean;
  group?: string;
  index: number;
  initial?: DraftFields["guests"][number];
  parallel: boolean;
  roles: readonly string[];
  showSigningOrder?: boolean;
}) {
  const nameId = useId();
  const emailId = useId();
  const role = roles[index]!;

  return (
    <fieldset className="well space-y-4 p-5">
      <legend className="px-1 text-sm font-bold text-(--fg)">
        {index + 1}. {role}
        {showSigningOrder ? ` (${group ? `group ${group}` : signsWhen(roles, index, parallel)})` : ""}
      </legend>
      <div className="space-y-1.5">
        <label
          className="block text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={nameId}
        >
          Name<span className="sr-only">, {role}</span>
        </label>
        <input
          autoComplete="off"
          className="field-input"
          defaultValue={initial?.name}
          id={nameId}
          maxLength={agent ? 120 : undefined}
          name={`guestName-${String(index)}`}
          required
          type="text"
        />
      </div>
      <div className="space-y-1.5">
        <label
          className="block text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={emailId}
        >
          Email<span className="sr-only">, {role}</span>
        </label>
        <input
          autoComplete="off"
          className="field-input"
          defaultValue={initial?.email}
          id={emailId}
          maxLength={agent ? 320 : undefined}
          name={`guestEmail-${String(index)}`}
          required
          type="email"
        />
      </div>
    </fieldset>
  );
}

function TemplateDraftFields({
  agent = false,
  initial,
  template,
}: {
  agent?: boolean;
  initial?: DraftFields;
  template: TenantTemplateListItem;
}) {
  const titleId = useId();
  const valueId = useId();
  const [value, setValue] = useState(String(initial?.routingValue ?? ""));
  const threshold = template.conditionalThreshold;
  const hasConditionalRoute = threshold !== undefined;
  const valueIsValid = /^(0|[1-9][0-9]{0,8})$/.test(value);
  const parallel = threshold === undefined
    ? isParallel(template)
    : valueIsValid && Number(value) < threshold;

  return (
    <>
      <div className="space-y-1.5">
        <label
          className="block text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={titleId}
        >
          Title
        </label>
        <input
          className="field-input"
          defaultValue={initial?.title ?? template.name}
          id={titleId}
          maxLength={agent ? 160 : undefined}
          name="title"
          required
          type="text"
        />
      </div>

      {hasConditionalRoute ? (
        <div className="space-y-1.5">
          <label className="block text-[0.8125rem] font-semibold text-(--secondary)" htmlFor={valueId}>
            Agreement value
          </label>
          <input
            aria-describedby={`${valueId}-hint`}
            className="field-input sm:max-w-64"
            id={valueId}
            inputMode="numeric"
            min={0}
            max={999999999}
            name="routingValue"
            onChange={(event) => setValue(event.target.value)}
            required
            step={1}
            type="number"
            value={value}
          />
          <p className="text-xs leading-5 text-(--secondary)" id={`${valueId}-hint`}>
            Use whole units. Below {threshold.toLocaleString()}, guests are invited together. At {threshold.toLocaleString()} or above, they sign in order.
          </p>
          {valueIsValid ? (
            <p className="text-sm font-semibold" role="status">
              {parallel ? "Guests will be invited together." : "Guests will be invited one at a time."}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-6 sm:grid-cols-2">
        {template.roleNames.map((role, index) => (
          <GuestFields
            agent={agent}
            index={index}
            initial={initial?.guests[index]}
            group={template.routing.startsWith("mixed:") ? template.routing.slice(6).split(",")[index] : undefined}
            key={`${String(index)}-${role}`}
            parallel={parallel}
            roles={template.roleNames}
            showSigningOrder={!hasConditionalRoute || valueIsValid}
          />
        ))}
      </div>
    </>
  );
}

function UseTemplate({
  onCancel,
  template,
}: {
  onCancel: () => void;
  template: TenantTemplateListItem;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasConditionalRoute = template.conditionalThreshold !== undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy) {
      return;
    }

    const form = new FormData(event.currentTarget);

    setBusy(true);
    setError(null);

    const result = await postWorkspace<{ redirectPath?: string }>(
      `/api/workspace/agreement-templates/${template.id}`,
      { action: "use", ...readTemplateDraftFields(form, template) },
    );

    if (result.status === 401) {
      router.replace(SIGNED_OUT);
      return;
    }

    if (!result.ok || !result.data?.redirectPath) {
      setBusy(false);
      setError(
        result.data?.error ?? "The draft could not be created. Try again.",
      );
      return;
    }

    router.push(result.data.redirectPath);
  }

  return (
    <form
      className="panel space-y-6 p-6 sm:p-8"
      onSubmit={(event) => void submit(event)}
    >
      <div className="space-y-1.5">
        <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
          New agreement from &ldquo;{template.name}&rdquo;
        </h2>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          {dualLabel(hasConditionalRoute ? "The agreement value determines when guests are invited. The selected signing plan is recorded before sending." : template.routing.startsWith("mixed:") ? `Signing groups ${template.routing.slice(6)}. Each group is invited together after the preceding signatures are confirmed. You can edit the draft before recording it.` : isParallel(template)
            ? "Send invites every guest together to sign in any order. Each guest gets the fields for their role. You can edit the draft before recording it."
            : "Each guest receives the fields for their role and signs in the order shown. You can edit the draft before recording it.")}
        </p>
        {template.approvalRequired ? (
          <p className="break-words text-sm font-semibold text-(--fg)">
            {dualLabel(template.approvalRoute
              ? `Every reviewer must approve on Dual, in order, before invitations: ${routeReviewers(template.approvalRoute)}.`
              : template.approvalApprover
                ? `${template.approvalApprover.label} must approve on Dual before invitations.`
                : "This agreement needs owner approval on Dual before invitations.")}
          </p>
        ) : null}
      </div>

      <TemplateDraftFields template={template} />

      {error ? (
        <p
          className="rounded-2xl bg-(--danger-soft) px-4 py-3 text-sm font-semibold text-(--danger)"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy} type="submit">
          {busy ? "Creating…" : "Create the draft"}
        </Button>
        <button
          className="btn-quiet"
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

export function WorkspaceAgreementTemplates() {
  const router = useRouter();
  const owner = useIsWorkspaceOwner();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reads, setReads] = useState(0);
  const [using, setUsing] = useState<TenantTemplateListItem | null>(null);
  const [pendingDelete, setPendingDelete] =
    useState<TenantTemplateListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const draftGallery = useWorkspaceAgentDraftGallery(
    owner && state.status === "ready" && state.items.length > 0,
    using === null && pendingDelete === null,
  );

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/workspace/agreement-templates", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
          templates?: TenantTemplateListItem[];
        } | null;

        if (response.status === 401) {
          router.replace(SIGNED_OUT);
          return;
        }

        if (response.status === 409 && payload?.code === "wrong_step") {
          router.replace("/workspace/start");
          return;
        }

        if (!response.ok || !Array.isArray(payload?.templates)) {
          setState({
            message:
              payload?.error ?? "Your agreement templates could not be read.",
            status: "error",
          });
          return;
        }

        setState({
          items: payload.templates,
          refreshing: false,
          status: "ready",
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({
            message: "The connection dropped. Try again.",
            status: "error",
          });
        }
      });

    return () => controller.abort();
  }, [reads, router]);

  const refresh = useCallback(() => {
    setState((current) =>
      current.status === "ready"
        ? { ...current, refreshing: true }
        : { status: "loading" },
    );
    setReads((count) => count + 1);
  }, []);

  async function confirmDelete() {
    if (!pendingDelete || deleting) {
      return;
    }

    setDeleting(true);
    setDeleteError(null);

    const result = await postWorkspace(
      `/api/workspace/agreement-templates/${pendingDelete.id}`,
      { action: "delete" },
    );

    setDeleting(false);

    if (result.status === 401) {
      router.replace(SIGNED_OUT);
      return;
    }

    // Already gone is as good as deleted.
    if (!result.ok && result.status !== 404) {
      setDeleteError(
        result.data?.error ?? "The template could not be deleted. Try again.",
      );
      return;
    }

    if (using?.id === pendingDelete.id) {
      setUsing(null);
    }

    setPendingDelete(null);
    refresh();
  }

  return (
    <div className="space-y-5">
      <Link
        className="inline-flex items-center gap-1.5 text-sm font-semibold text-(--secondary) hover:text-(--fg)"
        href="/workspace/agreements"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        Prepare &amp; send
      </Link>

      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            Agreement templates
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
            Reuse a PDF, its fields, and its signing order. Choose a template
            and name a guest for each role to start a draft. Templates can
            invite guests in order, all together, or in signing groups.
          </p>
          <Link className="text-sm font-semibold text-(--accent-ink) underline underline-offset-4" href="/workspace/agreements/library">Browse pre-built agreements</Link>
          <Link className="ml-4 text-sm font-semibold text-(--accent-ink) underline underline-offset-4" href="/workspace/agreements/import">Import from DocuSign</Link>
        </div>
        <RefreshButton
          busy={
            state.status === "loading" ||
            (state.status === "ready" && state.refreshing)
          }
          onRefresh={refresh}
        />
      </section>

      {owner ? (
        <Link className="btn-quiet" href="/workspace/bulk-send">
          Send a batch from a template
        </Link>
      ) : null}

      {owner && using ? (
        <UseTemplate
          key={using.id}
          onCancel={() => setUsing(null)}
          template={using}
        />
      ) : null}

      {state.status === "loading" ? (
        <section aria-busy="true" className="panel p-6 sm:p-8">
          <PanelSkeleton rows={3} />
        </section>
      ) : state.status === "error" ? (
        <LoadError message={state.message} onRetry={refresh} />
      ) : state.items.length === 0 ? (
        <EmptyState
          body="Open one of your agreements, a draft or a signed one, and choose Save as template. Next time you only name the guests."
          title="No agreement templates yet"
        />
      ) : (
        <section className="panel p-6 sm:p-8">
          <ul className="divide-y divide-(--border)">
            {state.items.map((template) => (
              <li
                className="grid gap-3 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                key={template.id}
              >
                <div className="min-w-0 space-y-1.5">
                  <p className="truncate text-[0.9375rem] font-bold text-(--fg)">
                    {template.name}
                  </p>
                  <p className="text-xs text-(--tertiary)">
                    {template.roleNames.length > 0
                      ? `${countLabel(template.roleNames.length, "signer")} · `
                      : null}
                    {countLabel(template.pageCount, "page")} ·{" "}
                    {countLabel(template.fieldCount, "field")} · Saved{" "}
                    {formatDateTime(template.createdAt)}
                  </p>
                  {template.documentNames && (
                    <details className="text-sm text-(--secondary)">
                      <summary className="cursor-pointer font-semibold">
                        {template.documentNames.length} documents and a branded cover
                      </summary>
                      <ol className="mt-2 list-decimal space-y-1 pl-5">
                        {template.documentNames.map((name, index) => (
                          <li className="break-all" key={index}>{name}</li>
                        ))}
                      </ol>
                    </details>
                  )}
                  {template.roleNames.length > 1 ? (
                    <p className="flex flex-wrap items-center gap-2 text-xs text-(--secondary)">
                      <span
                        className={cn(
                          "pill",
                          isParallel(template) ? "pill-accent" : "pill-neutral",
                        )}
                      >
                        {template.conditionalThreshold !== undefined ? "Conditional" : template.routing.startsWith("mixed:") ? "Signing groups" : isParallel(template) ? "Parallel" : "Ordered"}
                      </span>
                      {template.conditionalThreshold !== undefined ? `Signing order depends on the value threshold of ${template.conditionalThreshold.toLocaleString()}` : template.routing.startsWith("mixed:") ? `Groups: ${template.routing.slice(6)}` : isParallel(template)
                        ? "All guests invited together, signing in any order"
                        : "Guests invited in turn, in role order"}
                    </p>
                  ) : null}
                  {template.approvalUnavailable ? (
                    <p className="text-xs font-semibold text-(--danger)">
                      This template&apos;s approver could not be read.
                    </p>
                  ) : template.approvalRequired ? (
                    <p className="break-words text-xs font-semibold text-(--fg)">
                      {template.approvalRoute
                        ? `Approval route: ${routeReviewers(template.approvalRoute)}`
                        : template.approvalApprover
                          ? `Approval by ${template.approvalApprover.label}`
                          : "Owner approval required"}
                    </p>
                  ) : null}
                  {template.roleNames.length > 0 ? (
                    <ol
                      aria-label={
                        template.conditionalThreshold !== undefined
                          ? `Roles in ${template.name}`
                          : isParallel(template)
                          ? `Roles in ${template.name}; their guests sign in any order`
                          : `Roles in ${template.name}, in signing order`
                      }
                      className="flex flex-wrap gap-2"
                    >
                      {template.roleNames.map((role, index) => (
                        <li
                          className="pill pill-neutral"
                          key={`${String(index)}-${role}`}
                        >
                          {index + 1}. {role}
                        </li>
                      ))}
                    </ol>
                  ) : (
                    // Its stored roles cannot be read: it is never shown as
                    // two roles it may not have, and cannot be used.
                    <p className="text-xs font-semibold text-(--danger)">
                      This template&apos;s roles cannot be read, so it cannot
                      be used. Delete it, then save the agreement as a
                      template again.
                    </p>
                  )}
                </div>
                {owner ? (
                  <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                    <button
                      aria-label={`Delete the template ${template.name}`}
                      className="btn-quiet btn-quiet-danger"
                      onClick={() => {
                        setDeleteError(null);
                        setPendingDelete(template);
                      }}
                      type="button"
                    >
                      <Trash2Icon aria-hidden="true" className="size-4" />
                      Delete
                    </button>
                    {template.roleNames.length > 0 && !template.approvalUnavailable ? (
                      <Button onClick={() => setUsing(template)}>
                        <FileSignature aria-hidden="true" />
                        Use
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {owner && template.roleNames.length > 0 && !template.approvalUnavailable ? (
                  <div className="min-w-0 sm:col-span-2">
                    <WorkspaceAgentDraftRequest controller={draftGallery} template={template}>
                      {(initial) => <TemplateDraftFields agent initial={initial} template={template} />}
                    </WorkspaceAgentDraftRequest>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      )}

      {owner && pendingDelete ? (
        <Dialog
          onOpenChange={(open) => {
            if (!open && !deleting) {
              setPendingDelete(null);
            }
          }}
          open
        >
          <DialogContent className="max-w-md sm:p-8" showCloseButton={false}>
            <div className="space-y-4">
              <DialogHeader className="space-y-3">
                <DialogTitle>Delete this agreement template?</DialogTitle>
                <DialogDescription asChild>
                  <div className="space-y-2 text-sm leading-6 text-(--secondary)">
                    <p>
                      &ldquo;{pendingDelete.name}&rdquo; and its copy of the
                      PDF will be removed for good.
                    </p>
                    <p>
                      Agreements already made from it keep their own copy and
                      are not affected.
                    </p>
                  </div>
                </DialogDescription>
              </DialogHeader>

              {deleteError ? (
                <p
                  className="rounded-2xl bg-(--danger-soft) px-4 py-3 text-sm font-semibold text-(--danger)"
                  role="alert"
                >
                  {deleteError}
                </p>
              ) : null}

              <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
                <button
                  className="btn-quiet"
                  disabled={deleting}
                  onClick={() => setPendingDelete(null)}
                  type="button"
                >
                  Keep it
                </button>
                <Button
                  disabled={deleting}
                  onClick={() => void confirmDelete()}
                  variant="destructive"
                >
                  {deleting ? "Deleting…" : "Delete template"}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
