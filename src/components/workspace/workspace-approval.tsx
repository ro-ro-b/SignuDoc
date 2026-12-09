"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { ArrowDown, ArrowUp, ExternalLink, Plus, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useMainnetSigning } from "./workspace-ui";
import { cn } from "@/lib/cn";
import type { TenantAgreementView } from "@/lib/dual-tenant/view";

type Approval = NonNullable<TenantAgreementView["approval"]>;
type RouteStep = NonNullable<Approval["route"]>["steps"][number];
type Decision = "approve" | "reject";

const STATUS_COPY: Record<Approval["state"], string> = {
  "awaiting-issuance": "Review begins after Dual confirms the agreement record.",
  "awaiting-decision":
    "Review the recorded document. Signing invitations unlock after Dual confirms approval.",
  pending: "Waiting for Dual to confirm the decision.",
  approved: "Dual confirmed approval.",
  rejected: "Dual confirmed rejection. This agreement is closed for sending.",
  unavailable: "Dual could not confirm this decision. Check again in a moment.",
};

/** The fewest and most reviewers an approval route has (agreement.ts). */
const ROUTE_MIN = 2;
const ROUTE_MAX = 5;
const OWNER_VALUE = "owner";
const memberValue = (walletId: string) => `member:${walletId}`;

type ApproverOption = { label: string; walletId: string };
type ApproverList =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "ready"; options: ApproverOption[] };

/** The workspace's joined members who can approve, read afresh; retry reads again. */
function useApproverRoster() {
  const router = useRouter();
  const [list, setList] = useState<ApproverList>({ state: "loading" });
  const [reads, setReads] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      try {
        const response = await fetch("/api/workspace/approval-members", {
          cache: "no-store",
          signal: controller.signal,
        });

        if (response.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
          return;
        }

        const data: { approvers?: ApproverOption[] } | null = await response.json();
        if (!controller.signal.aborted) {
          setList(response.ok && Array.isArray(data?.approvers)
            ? { state: "ready", options: data.approvers }
            : { state: "failed" });
        }
      } catch {
        if (!controller.signal.aborted) setList({ state: "failed" });
      }
    }

    void load();
    return () => controller.abort();
  }, [reads, router]);

  return {
    list,
    retry: () => {
      setList({ state: "loading" });
      setReads((count) => count + 1);
    },
  };
}

function RosterStatus({
  disabled,
  id,
  list,
  retry,
}: {
  disabled: boolean;
  id: string;
  list: ApproverList;
  retry: () => void;
}) {
  return (
    <p className="text-xs leading-5 text-(--secondary)" id={id} role="status">
      {list.state === "loading" ? "Loading workspace members…" : null}
      {list.state === "ready" && list.options.length === 0 ? (
        <>
          No joined members are available. <Link className="underline underline-offset-2" href="/workspace/team">View team</Link>
        </>
      ) : null}
      {list.state === "failed" ? (
        <>
          Couldn&apos;t load members.{" "}
          <button
            className="font-semibold underline underline-offset-2"
            disabled={disabled}
            onClick={retry}
            type="button"
          >
            Try again
          </button>
        </>
      ) : null}
    </p>
  );
}

function ApproverSelect({ disabled }: { disabled: boolean }) {
  const id = useId();
  const { list, retry } = useApproverRoster();

  return (
    <div className="min-w-0 space-y-1.5">
      <label className="block text-sm font-semibold" htmlFor={id}>Approver</label>
      <select
        aria-describedby={`${id}-status`}
        className="field-input"
        disabled={disabled}
        id={id}
        name="approverWalletId"
      >
        <option value="">Workspace owner (you)</option>
        {list.state === "ready" ? list.options.map((option) => (
          <option key={option.walletId} value={option.walletId}>{option.label}</option>
        )) : null}
      </select>
      <RosterStatus disabled={disabled} id={`${id}-status`} list={list} retry={retry} />
    </div>
  );
}

/**
 * The reviewers of an approval route, in the order they decide: each a
 * select named approvalRouteStep ("owner" or "member:<walletId>"), read in
 * document order when the form is saved. The server checks everything again.
 */
function RouteEditor({ disabled }: { disabled: boolean }) {
  const id = useId();
  const { list, retry } = useApproverRoster();
  const [steps, setSteps] = useState<string[]>([OWNER_VALUE, ""]);
  const chosen = steps.filter(Boolean);
  const repeated = new Set(chosen).size !== chosen.length;
  const options = list.state === "ready" ? list.options : [];

  const move = (from: number, to: number) =>
    setSteps((current) => {
      const next = [...current];
      [next[from], next[to]] = [next[to]!, next[from]!];
      return next;
    });

  return (
    <fieldset className="min-w-0 space-y-2" disabled={disabled}>
      <legend className="text-sm font-semibold">Reviewers, in order</legend>
      <p className="text-xs leading-5 text-(--secondary)" id={`${id}-hint`}>
        {ROUTE_MIN}–{ROUTE_MAX}<DualText> different reviewers decide one after another on
        Dual. Any rejection ends the review.
      </DualText></p>
      <ol className="space-y-2">
        {steps.map((value, index) => (
          <li className="flex items-center gap-2" key={index}>
            <span
              aria-hidden="true"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-(--border) text-xs font-bold text-(--secondary)"
            >
              {index + 1}
            </span>
            <label className="sr-only" htmlFor={`${id}-step-${String(index)}`}>
              Reviewer {index + 1}
            </label>
            <select
              aria-describedby={`${id}-hint`}
              className="field-input min-w-0 flex-1"
              id={`${id}-step-${String(index)}`}
              name="approvalRouteStep"
              onChange={(event) => {
                const next = event.currentTarget.value;
                setSteps((current) =>
                  current.map((step, at) => (at === index ? next : step)),
                );
              }}
              required
              value={value}
            >
              <option disabled value="">Choose a reviewer</option>
              <option value={OWNER_VALUE}>Workspace owner (you)</option>
              {options.map((option) => (
                <option key={option.walletId} value={memberValue(option.walletId)}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              aria-label={`Move reviewer ${String(index + 1)} up`}
              className="btn-quiet px-2"
              disabled={index === 0}
              onClick={() => move(index, index - 1)}
              type="button"
            >
              <ArrowUp aria-hidden="true" className="size-4" />
            </button>
            <button
              aria-label={`Move reviewer ${String(index + 1)} down`}
              className="btn-quiet px-2"
              disabled={index === steps.length - 1}
              onClick={() => move(index, index + 1)}
              type="button"
            >
              <ArrowDown aria-hidden="true" className="size-4" />
            </button>
            <button
              aria-label={`Remove reviewer ${String(index + 1)}`}
              className="btn-quiet px-2"
              disabled={steps.length <= ROUTE_MIN}
              onClick={() =>
                setSteps((current) => current.filter((_, at) => at !== index))
              }
              type="button"
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          </li>
        ))}
      </ol>
      {steps.length < ROUTE_MAX ? (
        <button
          className="btn-quiet"
          onClick={() => setSteps((current) => [...current, ""])}
          type="button"
        >
          <Plus aria-hidden="true" className="size-4" />
          Add reviewer
        </button>
      ) : null}
      {repeated ? (
        <p className="text-xs font-semibold text-(--danger)" role="alert">
          Each reviewer can appear only once.
        </p>
      ) : null}
      <RosterStatus disabled={disabled} id={`${id}-status`} list={list} retry={retry} />
    </fieldset>
  );
}

export function TemplateApprovalFields({ disabled }: { disabled: boolean }) {
  const id = useId();
  const [required, setRequired] = useState(false);
  const [mode, setMode] = useState<"single" | "route">("single");

  return (
    <div className="space-y-4 rounded-2xl border border-(--border) p-4">
      <div className="flex items-start gap-3">
        <input
          aria-describedby={`${id}-hint`}
          checked={required}
          className="mt-1 size-4 accent-(--accent)"
          disabled={disabled}
          id={id}
          name="approvalRequired"
          onChange={(event) => setRequired(event.currentTarget.checked)}
          type="checkbox"
        />
        <div className="space-y-1">
          <label className="text-sm font-semibold" htmlFor={id}>Require approval before sending</label>
          <p className="text-xs leading-5 text-(--secondary)" id={`${id}-hint`}><DualText>
            Signing invitations unlock when Dual confirms approval.
          </DualText></p>
        </div>
      </div>
      {required ? (
        <>
          <fieldset className="flex flex-wrap gap-x-5 gap-y-2" disabled={disabled}>
            <legend className="sr-only">Who approves</legend>
            {(
              [
                ["single", "One approver"],
                ["route", "Ordered review route"],
              ] as const
            ).map(([value, label]) => (
              <label className="flex items-center gap-2 text-sm font-semibold" key={value}>
                <input
                  checked={mode === value}
                  className="size-4 accent-(--accent)"
                  name="approvalMode"
                  onChange={() => setMode(value)}
                  type="radio"
                  value={value}
                />
                {dualLabel(label)}
              </label>
            ))}
          </fieldset>
          {mode === "route" ? (
            <RouteEditor disabled={disabled} />
          ) : (
            <ApproverSelect disabled={disabled} />
          )}
        </>
      ) : null}
    </div>
  );
}

/**
 * The route a Save as template form names, from its approvalRouteStep
 * selects in order, or null when the form names no route.
 */
export function approvalRouteFromForm(
  form: FormData,
): Array<{ kind: "owner" } | { kind: "member"; walletId: string }> | null {
  if (!form.has("approvalRequired") || form.get("approvalMode") !== "route") {
    return null;
  }

  return form.getAll("approvalRouteStep").map((value) => {
    const text = String(value);

    return text === OWNER_VALUE
      ? { kind: "owner" as const }
      : { kind: "member" as const, walletId: text.replace(/^member:/, "") };
  });
}

function DecisionButton({
  approveDescription,
  decision,
  disabled,
  onDecision,
}: {
  approveDescription?: string;
  decision: Decision;
  disabled: boolean;
  onDecision: (decision: Decision) => void;
}) {
  const approves = decision === "approve";
  const label = approves ? "Approve agreement" : "Reject agreement";

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          disabled={disabled}
          type="button"
          variant={approves ? "default" : "outline"}
        >
          {dualLabel(label)}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dualLabel(label)}?</DialogTitle>
          <DialogDescription>
            {dualLabel(approves
              ? (approveDescription ??
                "Dual will record your approval of this agreement. The first signing invitations depend on that confirmation.")
              : "Dual will record your rejection of this agreement and close it for sending.")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <DialogClose asChild>
            <Button
              disabled={disabled}
              onClick={() => onDecision(decision)}
              type="button"
              variant={approves ? "default" : "destructive"}
            >
              {dualLabel(approves ? "Approve on Dual" : "Reject on Dual")}
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const STEP_STATE: Record<RouteStep["state"], { label: string; tone: string }> = {
  waiting: { label: "Waiting", tone: "neutral" },
  "awaiting-decision": { label: "Reviewing now", tone: "accent" },
  pending: { label: "Confirming", tone: "warning" },
  approved: { label: "Approved", tone: "success" },
  rejected: { label: "Rejected", tone: "danger" },
  closed: { label: "Closed", tone: "neutral" },
  unavailable: { label: "Unavailable", tone: "danger" },
};

const reviewerOf = (step: RouteStep) =>
  step.approver.kind === "owner" ? "Workspace owner" : step.approver.label;

function routeStatus(approval: Approval, route: NonNullable<Approval["route"]>, canDecide: boolean) {
  const total = route.steps.length;
  const current = route.steps.find((step) => step.step === route.current);
  const ended = route.steps.find((step) => step.state === "rejected");

  switch (approval.state) {
    case "awaiting-issuance":
      return `${STATUS_COPY["awaiting-issuance"]} ${String(total)} reviewers decide in order.`;
    case "awaiting-decision":
      return current
        ? canDecide
          ? `Your turn: step ${String(current.step)} of ${String(total)}. Signing invitations unlock after every reviewer approves on Dual.`
          : `Step ${String(current.step)} of ${String(total)}: waiting for ${reviewerOf(current)} to review.`
        : STATUS_COPY["awaiting-decision"];
    case "pending":
      return current
        ? `Waiting for Dual to confirm the decision at step ${String(current.step)} of ${String(total)}.`
        : STATUS_COPY.pending;
    case "approved":
      return `Dual confirmed approval at all ${String(total)} steps.`;
    case "rejected":
      return ended
        ? `Rejected at step ${String(ended.step)} on Dual. This agreement is closed for sending.`
        : STATUS_COPY.rejected;
    default:
      return STATUS_COPY.unavailable;
  }
}

function DualDecisionLink({ objectId, label }: { label: string; objectId: string }) {
  const mainnet = useMainnetSigning();
  return (
    <a
      className="btn-quiet"
      href={`https://${mainnet ? "api" : "api-sandbox"}.dual.network/public/objects/${encodeURIComponent(objectId)}`}
      rel="noreferrer"
      target="_blank"
    >
      <ExternalLink aria-hidden="true" className="size-4" />
      {dualLabel(label)}
    </a>
  );
}

export function WorkspaceApproval({
  approval,
  busy,
  canDecide,
  onCheck,
  onDecision,
}: {
  approval: Approval;
  busy: boolean;
  canDecide: boolean;
  onCheck?: () => void;
  onDecision: (decision: Decision) => void;
}) {
  const route = approval.route;
  const title = route
    ? "Approval route"
    : approval.approver ? "Agreement approval" : "Owner approval";
  const waitingForApprover =
    !!approval.approver && approval.state === "awaiting-decision" && !canDecide;
  const decided =
    approval.state === "approved" || approval.state === "rejected";
  const nextReviewer = route?.steps.find(
    (step) => route.current !== null && step.step === route.current + 1,
  );
  return (
    <section className="well space-y-3 p-5" aria-label={title}>
      <div className="space-y-1" role="status">
        <h2 className="text-[0.9375rem] font-bold text-(--fg)">{dualLabel(title)}</h2>
        {!route && approval.approver ? (
          <p className="break-words text-sm font-medium text-(--fg)">
            Approver · {approval.approver.label}
          </p>
        ) : null}
        <p className="text-sm leading-6 text-(--secondary)">
          {route
            ? routeStatus(approval, route, canDecide)
            : waitingForApprover
              ? "Waiting for the assigned member to review this agreement."
              : STATUS_COPY[approval.state]}
        </p>
      </div>
      {route ? (
        <ol aria-label="Reviewers, in order" className="space-y-2">
          {route.steps.map((step) => {
            const shown = STEP_STATE[step.state];

            return (
              <li
                aria-current={step.state === "awaiting-decision" ? "step" : undefined}
                className={cn(
                  "flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border px-3 py-2",
                  step.state === "awaiting-decision"
                    ? "border-(--accent) bg-(--accent-softer)"
                    : "border-(--border)",
                )}
                key={step.step}
              >
                <span
                  aria-hidden="true"
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-(--border) text-xs font-bold text-(--secondary)"
                >
                  {step.step}
                </span>
                <span className="min-w-0 flex-1 break-words text-sm font-medium text-(--fg)">
                  <span className="sr-only">Step {step.step}: </span>
                  {reviewerOf(step)}
                  {step.yours ? " (you)" : ""}
                </span>
                <span className={cn("pill shrink-0", `pill-${shown.tone}`)}>{dualLabel(shown.label)}</span>
                {step.objectId &&
                (step.state === "approved" || step.state === "rejected") ? (
                  <DualDecisionLink label="Dual decision" objectId={step.objectId} />
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      {canDecide && approval.state === "awaiting-decision" ? (
        <div className="flex flex-wrap gap-2">
          <DecisionButton
            approveDescription={
              route
                ? nextReviewer
                  ? `Dual will record your approval at step ${String(route.current)}. ${reviewerOf(nextReviewer)} reviews next.`
                  : "Dual will record your approval as the last step. The first signing invitations depend on that confirmation."
                : undefined
            }
            decision="approve"
            disabled={busy}
            onDecision={onDecision}
          />
          <DecisionButton
            decision="reject"
            disabled={busy}
            onDecision={onDecision}
          />
        </div>
      ) : null}
      {onCheck && approval.state === "pending" ? (
        <Button disabled={busy} onClick={onCheck} type="button" variant="outline">
          Check approval
        </Button>
      ) : null}
      {!route && decided && approval.objectId ? (
        <DualDecisionLink label="View Dual decision" objectId={approval.objectId} />
      ) : null}
    </section>
  );
}
