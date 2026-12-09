"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Layers } from "lucide-react";
import { Button } from "@/components/ui/button";
import { WorkspaceBulkCsv } from "@/components/workspace/workspace-bulk-csv";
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
import {
  PanelSkeleton,
  RefreshButton,
  postWorkspace,
  useMainnetSigning,
  useIsWorkspaceOwner,
} from "@/components/workspace/workspace-ui";
import {
  bulkPlanProblem,
  bulkNextAction,
  canAdvanceBulk,
  canCancelBulk,
  bulkReopenPath,
  readBulkBatch,
  safeBulkAttempt,
  safeBulkId,
  type BulkBatchView,
  type BulkPlan,
} from "@/lib/dual-tenant/bulk-send-ui";
import type { MainnetBulkReview } from "@/lib/dual-tenant/bulk-send";
import type { TenantTemplateListItem } from "@/lib/dual-tenant/templates";

const SIGNED_OUT = "/workspace/start?mode=sign-in&ended=1";
const labelClass = "block space-y-1.5 text-sm font-semibold text-(--secondary)";
const stateLabel: Record<string, string> = {
  pending: "Pending",
  ready: "Ready",
  held: "Held",
  dispatched: "Dispatched",
  cancel_pending: "Cancellation pending",
  cancelled: "Cancelled",
  planned: "Pending",
  draft_intent: "Draft outcome unresolved",
  draft_ready: "Draft ready",
  record_pending: "Awaiting Dual record",
  issued: "Recorded on Dual",
  send_intent: "Invitation outcome unresolved",
};
type CsvFill = { file: string; rows: number; cleared: boolean };

function routingLabel(template: TenantTemplateListItem): string {
  if (template.routing.startsWith("mixed:"))
    return `Signing groups: ${template.routing.slice(6)}`;
  return template.routing === "parallel"
    ? "All roles invited together"
    : "Roles invited in order";
}

export function WorkspaceBulkSend({
  initialBatchId,
  initialAttempt,
}: {
  initialBatchId: string | null;
  initialAttempt: string | null;
}) {
  const router = useRouter();
  const owner = useIsWorkspaceOwner();
  const mainnet = useMainnetSigning();
  const networkName = mainnet ? "Dual Mainnet" : "Dual Sandbox";
  const [templates, setTemplates] = useState<TenantTemplateListItem[] | null>(
    null,
  );
  const [templateId, setTemplateId] = useState("");
  const [count, setCount] = useState(2);
  const [plan, setPlan] = useState<BulkPlan | null>(null);
  const [draft, setDraft] = useState<BulkPlan | null>(null);
  // The CSV that last filled the fields; each fill remounts them.
  const [csv, setCsv] = useState<CsvFill | null>(null);
  const [fills, setFills] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const [attempt, setAttempt] = useState<string | null>(
    safeBulkAttempt(initialAttempt) ? initialAttempt : null,
  );
  const [batch, setBatch] = useState<BulkBatchView | null>(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [reads, setReads] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [uncertainAdvance, setUncertainAdvance] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [feeReview, setFeeReview] = useState<MainnetBulkReview | null>(null);
  const [feeConfirmed, setFeeConfirmed] = useState(false);
  const mutation = useRef(false);
  const readVersion = useRef(0);
  const batchId =
    batch?.batchId ?? (safeBulkId(initialBatchId) ? initialBatchId : null);
  const template = templates?.find((item) => item.id === templateId);
  const nextAction = batch ? bulkNextAction(batch, mainnet) : "authorize";

  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    const version = ++readVersion.current;
    const path = batchId
      ? `/api/workspace/bulk-send/${encodeURIComponent(batchId)}`
      : "/api/workspace/agreement-templates";
    fetch(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const data = (await response.json().catch(() => null)) as {
          templates?: TenantTemplateListItem[];
          batch?: unknown;
          error?: string;
        } | null;
        if (controller.signal.aborted || version !== readVersion.current)
          return;
        if (response.status === 401) {
          router.replace(SIGNED_OUT);
          return;
        }
        if (!response.ok) {
          setError(
            data?.error ?? "This workspace could not be read. Try refreshing.",
          );
          return;
        }
        if (batchId) {
          const found = readBulkBatch(data?.batch);
          if (!found || found.batchId !== batchId) {
            setError(
              "The batch could not be confirmed. Refresh before taking another action.",
            );
            return;
          }
          setBatch(found);
          setUncertainAdvance(false);
        } else if (Array.isArray(data?.templates))
          setTemplates(
            data.templates.filter(
              (item) =>
                item.roleNames.length > 0 && item.roleNames.length <= 10,
            ),
          );
        else {
          setError("The agreement templates could not be read.");
          return;
        }
        setError(null);
      })
      .catch(() => {
        if (!controller.signal.aborted && version === readVersion.current)
          setError(
            "The connection dropped. Refresh to read the current status.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted && version === readVersion.current)
          setReading(false);
      });
    return () => controller.abort();
  }, [batchId, owner, reads, router]);

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!owner || busy || (attempt && plan) || !template) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const next: BulkPlan = {
      templateId: template.id,
      expiresInDays: Number(text("days")),
      rows: Array.from({ length: count }, (_, row) => ({
        title: text(`title-${row}`),
        guests: template.roleNames.map((_, role) => ({
          name: text(`name-${row}-${role}`),
          email: text(`email-${row}-${role}`),
        })),
      })),
    };
    const problem = bulkPlanProblem(next, template.roleNames.length);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setDraft(next);
    setPlan(next);
    setConfirmed(false);
  }

  async function createBatch() {
    if (
      !owner ||
      !plan ||
      !template ||
      !confirmed ||
      reading ||
      mutation.current
    )
      return;
    mutation.current = true;
    readVersion.current += 1;
    setBusy(true);
    setError(null);
    const key = attempt ?? crypto.randomUUID();
    setAttempt(key);
    // Persist only the replay key before submitting; recipients stay in memory.
    window.history.replaceState(null, "", bulkReopenPath("attempt", key));
    const result = await postWorkspace<{ batch?: unknown }>(
      "/api/workspace/bulk-send",
      { ...plan, confirm: true, idempotencyKey: key },
    );
    mutation.current = false;
    setBusy(false);
    if (result.status === 401) {
      router.replace(SIGNED_OUT);
      return;
    }
    const found = result.ok ? readBulkBatch(result.data?.batch) : null;
    if (!found) {
      if (result.status === 400 && attempt === null) {
        setAttempt(null);
        setPlan(null);
        setConfirmed(false);
        window.history.replaceState(null, "", "/workspace/bulk-send");
      }
      setError(
        result.data?.error ??
          "We could not confirm whether the batch was created. Keep this page open and retry the same batch; it will use the same submission.",
      );
      return;
    }
    setBatch(found);
    setPlan(null);
    router.replace(bulkReopenPath("batch", found.batchId));
  }

  async function runBatchAction(
    action: "authorize" | "send" | "cancel" | "prepare",
    approvedDigest?: string,
  ) {
    if (
      !owner ||
      !batch ||
      busy ||
      reading ||
      mutation.current ||
      uncertainAdvance
    )
      return;
    if (action === "cancel") {
      if (batch.state !== "cancel_pending" && !canCancelBulk(batch)) return;
      setCancelOpen(false);
    } else if (!canAdvanceBulk(batch)) {
      return;
    }
    mutation.current = true;
    readVersion.current += 1;
    setBusy(true);
    setError(null);
    if (mainnet && action !== "prepare" && !approvedDigest) {
      const result = await postWorkspace<{ feeReview?: MainnetBulkReview }>(
        `/api/workspace/bulk-send/${encodeURIComponent(batch.batchId)}`,
        { action: "review_fees", operation: action },
      );
      mutation.current = false;
      setBusy(false);
      if (result.status === 401) {
        router.replace(SIGNED_OUT);
        return;
      }
      const review = result.data?.feeReview;
      if (
        !result.ok ||
        !review ||
        review.batchId !== batch.batchId ||
        review.action !== action
      ) {
        setError(
          result.data?.error ??
            "The current fee review could not be read. Nothing was authorized.",
        );
        return;
      }
      setFeeConfirmed(false);
      setFeeReview(review);
      return;
    }
    // Use the captured digest and action from the visible review, never mutable
    // form values or a newly fetched approval hidden behind this click.
    const result = await postWorkspace<{ batch?: unknown }>(
      `/api/workspace/bulk-send/${encodeURIComponent(batch.batchId)}`,
      {
        action,
        ...(action === "cancel" || approvedDigest ? { confirm: true } : {}),
        ...(approvedDigest ? { mainnetReviewSha256: approvedDigest } : {}),
      },
    );
    setFeeReview(null);
    setFeeConfirmed(false);
    mutation.current = false;
    setBusy(false);
    if (result.status === 401) {
      router.replace(SIGNED_OUT);
      return;
    }
    const found = result.ok ? readBulkBatch(result.data?.batch) : null;
    if (!found || found.batchId !== batch.batchId) {
      setUncertainAdvance(true);
      setError(
        result.data?.error ??
          "The result is uncertain. Refresh the batch before continuing; do not start another batch.",
      );
      return;
    }
    setBatch(found);
  }

  function refresh() {
    if (busy || feeReview) return;
    setReading(true);
    setReads((value) => value + 1);
  }

  if (!owner)
    return (
      <section className="panel p-6">
        <h1 className="text-xl font-bold">
          Bulk send is available to the workspace owner
        </h1>
        <Link href="/workspace/agreements" className="btn-quiet mt-4">
          Back to Prepare &amp; send
        </Link>
      </section>
    );

  return (
    <div className="space-y-5">
      <Link
        href="/workspace/agreements/templates"
        className="inline-flex items-center gap-2 text-sm font-semibold text-(--secondary)"
      >
        <ArrowLeft aria-hidden="true" className="size-4" /> Agreement templates
      </Link>
      <section className="panel flex flex-wrap items-start justify-between gap-4 p-6 sm:p-8">
        <div className="max-w-2xl space-y-2">
          <h1 className="text-3xl font-extrabold tracking-tight">
            Send a batch of agreements
          </h1>
          <p className="text-sm leading-6 text-(--secondary)">
            Use one template for 2–10 agreements, each with its own guests and
            signing record. Review the recipients, then send one agreement at a
            time.
          </p>
          <span className="pill pill-neutral">{networkName}</span>
        </div>
        <RefreshButton busy={busy || reading} onRefresh={refresh} />
      </section>
      {error ? (
        <p className="notice notice-danger" role="alert">
          {error}
        </p>
      ) : null}
      {mainnet ? (
        <p className="notice notice-warning" role="status">
          <DualText>
            Saving the batch and preparing each draft are local steps. Review
            the batch&apos;s real Mainnet fees, then review each agreement
            before recording and sending it. Only one row advances per
            confirmation.
          </DualText>
        </p>
      ) : null}
      <Dialog
        open={feeReview !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setFeeReview(null);
            setFeeConfirmed(false);
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{feeReview?.label}</DialogTitle>
            <DialogDescription><DualText>
              Review this exact operation before spending real Dual Mainnet
              funds.
            </DualText></DialogDescription>
          </DialogHeader>
          {feeReview ? (
            <div className="space-y-4 text-sm">
              <p>
                <strong>{feeReview.organizationName}</strong><DualText> · Dual Mainnet
              </DualText></p>
              <p>
                {feeReview.expiresInDays} days to sign. This operation permits
                up to {feeReview.maximumBatchActions} batch record actions
                {feeReview.agreement
                  ? ` plus ${feeReview.agreement.plannedActions.total} agreement lifecycle actions (recording, signatures and completion)`
                  : ""}
                . Network fees are paid from this organization&apos;s real
                balance; this is an action allowance, not a currency price
                quote.
              </p>
              {feeReview.agreement ? (
                <div className="well space-y-2 p-3">
                  <p className="font-semibold">{feeReview.agreement.title}</p>
                  <a
                    className="underline"
                    target="_blank"
                    rel="noreferrer"
                    href={`/api/workspace/agreements/${encodeURIComponent(feeReview.agreement.id)}/document`}
                  >
                    Review {feeReview.agreement.document.filename}
                  </a>
                  <p className="break-all text-xs">
                    Document SHA-256: {feeReview.agreement.document.sha256}
                  </p>
                  <p>
                    Routing: {feeReview.agreement.routing} ·{" "}
                    {feeReview.agreement.fieldCount} fields
                  </p>
                  <p>
                    Signing method:{" "}
                    {feeReview.agreement.signatureProvider ??
                      "Electronic signature"}
                  </p>
                  <ul>
                    {feeReview.agreement.recipients.map((guest) => (
                      <li key={guest.position}>
                        {guest.name} — {guest.email} · group {guest.group}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <ol className="space-y-2">
                  {feeReview.rows.map((row) => (
                    <li className="well p-3" key={row.position}>
                      <strong>
                        {row.position}. {row.title}
                      </strong>
                      <ul>
                        {row.guests.map((guest, i) => (
                          <li key={i}>
                            {guest.name} — {guest.email}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ol>
              )}
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={feeConfirmed}
                  disabled={busy}
                  onChange={(event) => setFeeConfirmed(event.target.checked)}
                />
                <span>
                  I approve this displayed operation and its real Mainnet
                  network fees
                  {feeReview.action === "send"
                    ? ", including sending real invitation emails to this agreement's active signing group"
                    : ""}
                  .
                </span>
              </label>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setFeeReview(null);
                setFeeConfirmed(false);
              }}
            >
              Back
            </Button>
            <Button
              disabled={!feeReview || !feeConfirmed || busy}
              onClick={() => {
                if (feeReview && feeConfirmed)
                  void runBatchAction(feeReview.action, feeReview.digest);
              }}
            >
              {busy
                ? "Checking the approved operation…"
                : "Confirm this Mainnet operation"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {batchId && !batch ? (
        <PanelSkeleton />
      ) : batch ? (
        <section className="panel space-y-5 p-6 sm:p-8" aria-live="polite">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-xl font-bold">Batch progress</h2>
            <span
              className={`pill ${batch.state === "held" ? "pill-neutral" : "pill-accent"}`}
            >
              {dualLabel(stateLabel[batch.state])}
            </span>
          </div>
          <p className="text-sm text-(--secondary)">
            This page can be reopened from its current address. Refresh reads
            the status without sending invitations.
          </p>
          <p
            className={
              batch.nativeReadback === "verified"
                ? "notice notice-success"
                : "notice notice-warning"
            }
          >
            {dualLabel(
              batch.nativeReadback === "verified"
                ? `Batch record confirmed on ${networkName}.`
                : batch.nativeReadback === "blocked"
                  ? "Current Dual confirmation is unavailable. No confirmed record is claimed."
                  : `Refresh to verify the current batch record on ${networkName}.`,
            )}
          </p>
          {batch.native ? (
            <details className="well p-4 text-sm">
              <summary className="cursor-pointer font-semibold">
                Batch record evidence
              </summary>
              <dl className="mt-3 grid gap-2 break-all">
                <div>
                  <dt className="text-(--secondary)">
                    <DualText>Dual object</DualText>
                  </dt>
                  <dd>{batch.native.objectId}</dd>
                </div>
                <div>
                  <dt className="text-(--secondary)">Latest action</dt>
                  <dd>{batch.native.actionId}</dd>
                </div>
                <div>
                  <dt className="text-(--secondary)">Recorded stage</dt>
                  <dd>
                    {batch.native.snapshot.stage} · revision{" "}
                    {batch.native.snapshot.revision}
                  </dd>
                </div>
                <div>
                  <dt className="text-(--secondary)">State hash</dt>
                  <dd>{batch.native.stateHash}</dd>
                </div>
              </dl>
            </details>
          ) : null}
          {batch.reason ? (
            <p className="notice notice-warning">{batch.reason}</p>
          ) : null}
          <ol className="divide-y divide-(--border)">
            {batch.rows.map((row) => (
              <li
                key={row.position}
                className="flex flex-wrap items-start justify-between gap-3 py-4"
              >
                <div className="space-y-1">
                  <p className="font-semibold">Agreement {row.position}</p>
                  {row.businessRef ? (
                    <p className="text-xs text-(--secondary)">
                      {row.businessRef}
                    </p>
                  ) : null}
                  {row.reason ? (
                    <p className="max-w-2xl text-sm text-(--secondary)">
                      {row.reason}
                    </p>
                  ) : null}
                  {row.envelopeId ? (
                    <Link
                      href={`/workspace/agreements/${encodeURIComponent(row.envelopeId)}`}
                      className="text-sm font-semibold underline underline-offset-4"
                    >
                      Open agreement
                    </Link>
                  ) : null}
                </div>
                <span className="pill pill-neutral">
                  {batch.state === "cancelled"
                    ? "Cancelled"
                    : (stateLabel[row.state] ?? row.state)}
                </span>
              </li>
            ))}
          </ol>
          {batch.state === "cancelled" ? (
            <p className="text-sm text-(--secondary)">
              This batch was cancelled before sending. The record keeps its
              original authorization and the cancellation receipt.
            </p>
          ) : batch.state === "cancel_pending" ? (
            <div className="space-y-2">
              <p className="text-sm text-(--secondary)">
                <DualText>
                  Sending is paused while Dual confirms the cancellation.
                </DualText>
              </p>
              <Button
                type="button"
                disabled={busy || reading || uncertainAdvance}
                onClick={() => void runBatchAction("cancel")}
              >
                Continue cancellation
              </Button>
            </div>
          ) : batch.state === "held" ? (
            <p className="text-sm text-(--secondary)">
              Sending is held. Review the reason and the affected agreement
              before continuing. Refresh checks the current status.
            </p>
          ) : batch.state === "dispatched" ? (
            <p
              className={
                batch.nativeReadback === "verified"
                  ? "notice notice-success"
                  : "notice notice-warning"
              }
            >
              {dualLabel(
                batch.nativeReadback === "verified"
                  ? "The batch’s invitations are dispatched."
                  : "The stored batch shows dispatched invitations; current Dual confirmation is still needed.",
              )}{" "}
              Open each agreement to follow its signatures and delivery
              evidence.
            </p>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-3">
                <Button
                  disabled={
                    busy ||
                    reading ||
                    uncertainAdvance ||
                    !canAdvanceBulk(batch)
                  }
                  onClick={() => void runBatchAction(nextAction)}
                  type="button"
                >
                  {dualLabel(
                    busy
                      ? "Checking the next step…"
                      : nextAction === "authorize"
                        ? mainnet
                          ? "Review batch record and fees"
                          : "Authorize batch on Dual"
                        : nextAction === "prepare"
                          ? "Prepare next local draft"
                          : mainnet
                            ? "Review next agreement and fees"
                            : "Send next agreement",
                  )}
                </Button>
                {canCancelBulk(batch) ? (
                  <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
                    <DialogTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || reading || uncertainAdvance}
                      >
                        Cancel batch
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Cancel this batch?</DialogTitle>
                        <DialogDescription>
                          <DualText>
                            This records the cancellation on Dual and removes
                            recipient details from the live batch. Invitations
                            stay unsent.
                          </DualText>
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter>
                        <DialogClose asChild>
                          <Button type="button" variant="outline">
                            Keep batch
                          </Button>
                        </DialogClose>
                        <Button
                          type="button"
                          variant="destructive"
                          onClick={() => void runBatchAction("cancel")}
                        >
                          Cancel batch
                        </Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>
                ) : null}
              </div>
              <p className="text-xs leading-5 text-(--tertiary)">
                {nextAction === "authorize"
                  ? `Confirm the batch record on ${networkName} before continuing.`
                  : nextAction === "prepare"
                    ? "Prepare the next draft locally so you can inspect its document and recipients before approving any agreement fees."
                    : `Record the next agreement on ${networkName} and email its active signing group.`}
              </p>
            </div>
          )}
        </section>
      ) : !templates ? (
        <PanelSkeleton />
      ) : templates.length === 0 ? (
        <section className="panel space-y-3 p-6">
          <Layers aria-hidden="true" className="size-6" />
          <h2 className="text-lg font-bold">
            Save an agreement template first
          </h2>
          <p className="text-sm text-(--secondary)">
            Create a draft, place its fields and save it as a template with
            named roles.
          </p>
          <Link href="/workspace/agreements" className="btn-quiet">
            Go to Prepare &amp; send
          </Link>
        </section>
      ) : plan ? (
        <section className="panel space-y-5 p-6 sm:p-8">
          <h2 className="text-xl font-bold">
            Review {plan.rows.length} agreements
          </h2>
          <p className="text-sm text-(--secondary)">
            {template?.name} · {template ? routingLabel(template) : ""} ·{" "}
            {plan.expiresInDays} days to sign
          </p>
          <ol className="space-y-4">
            {plan.rows.map((row, index) => (
              <li key={index} className="well space-y-2 p-4">
                <h3 className="font-bold">
                  {index + 1}. {row.title}
                </h3>
                <ul className="space-y-1 text-sm">
                  {row.guests.map((guest, role) => (
                    <li key={role}>
                      <span className="font-semibold">
                        {template?.roleNames[role]}:
                      </span>{" "}
                      {guest.name} — {guest.email}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
          <label className="flex items-start gap-3 text-sm leading-6">
            <input
              className="mt-1.5"
              type="checkbox"
              checked={confirmed}
              disabled={busy}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>
              I have reviewed these recipients and documents. I authorize this
              batch plan to be saved.{" "}
              {mainnet
                ? "I will separately review the batch and each agreement's real Mainnet fees before recording and sending."
                : "I authorize its Dual Sandbox records using the workspace’s test funds and real invitation emails as I advance each agreement."}
            </span>
          </label>
          {attempt ? (
            <p className="notice notice-warning">
              This submission keeps its original reference. Retry the same
              details to recover an uncertain result; do not create a duplicate
              batch.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Button
              type="button"
              disabled={!confirmed || busy || reading || !template}
              onClick={() => void createBatch()}
            >
              {busy
                ? "Saving batch…"
                : attempt
                  ? "Recover this batch"
                  : "Confirm batch"}
            </Button>
            {!attempt ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setPlan(null);
                  setConfirmed(false);
                }}
              >
                Edit recipients
              </Button>
            ) : null}
          </div>
        </section>
      ) : (
        <form className="panel space-y-6 p-6 sm:p-8" onSubmit={preview}>
          {attempt ? (
            <p className="notice notice-warning">
              A previous submission may already exist. Re-enter its original
              details to recover the same batch.
            </p>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-3">
            <label className={labelClass}>
              <span>Agreement template</span>
              <select
                className="field-input"
                required
                value={templateId}
                onChange={(event) => {
                  setTemplateId(event.target.value);
                  setDraft(null);
                  setCsv((current) =>
                    current && !current.cleared
                      ? { ...current, cleared: true }
                      : null,
                  );
                }}
              >
                <option value="">Choose a template</option>
                {templates.map((item) => (
                  <option
                    disabled={
                      item.approvalRequired ||
                      item.conditionalThreshold !== undefined
                    }
                    key={item.id}
                    value={item.id}
                  >
                    {item.name} ({item.roleNames.length} roles)
                    {item.approvalRequired
                      ? item.approvalRoute || item.approvalApprover
                        ? " · Approval required"
                        : " · Owner approval required"
                      : ""}
                    {item.conditionalThreshold !== undefined
                      ? " · Conditional routing"
                      : ""}
                  </option>
                ))}
              </select>
              {templates.some(
                (item) =>
                  item.approvalRequired ||
                  item.conditionalThreshold !== undefined,
              ) ? (
                <span className="block text-xs font-normal text-(--tertiary)">
                  Agreements with approval or conditional routing are prepared
                  individually.
                </span>
              ) : null}
            </label>
            <label className={labelClass}>
              <span>Agreements</span>
              <select
                className="field-input"
                value={count}
                onChange={(event) => setCount(Number(event.target.value))}
              >
                {Array.from({ length: 9 }, (_, i) => i + 2).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Days to sign</span>
              <input
                className="field-input"
                name="days"
                type="number"
                min={1}
                max={60}
                required
                defaultValue={draft?.expiresInDays ?? 14}
              />
            </label>
          </div>
          {template ? (
            <>
              <p className="text-sm text-(--secondary)">
                {routingLabel(template)}. Assign guests to the roles below in
                the template’s order.
              </p>
              <div className="space-y-2">
                <WorkspaceBulkCsv
                  key={template.id}
                  roleNames={template.roleNames}
                  templateName={template.name}
                  onProblem={(problem) =>
                    setError(`${problem} Nothing was imported.`)
                  }
                  onRows={(rows, file) => {
                    setError(null);
                    // The same expiry default, so the days field is untouched.
                    setDraft((current) => ({
                      templateId: template.id,
                      expiresInDays: current?.expiresInDays ?? 14,
                      rows,
                    }));
                    setCount(rows.length);
                    setFills((value) => value + 1);
                    setCsv({ file, rows: rows.length, cleared: false });
                  }}
                />
                <p className="text-sm text-(--secondary)" role="status">
                  {csv
                    ? csv.cleared
                      ? `The template changed, so the agreements from ${csv.file} were cleared.`
                      : `Filled ${csv.rows} agreements from ${csv.file}. Check them below, then review the batch.`
                    : null}
                </p>
              </div>
              <div className="space-y-5" key={`${template.id}:${fills}`}>
                {Array.from({ length: count }, (_, row) => (
                  <fieldset className="well space-y-4 p-4 sm:p-5" key={row}>
                    <legend className="px-1 font-bold">
                      Agreement {row + 1}
                    </legend>
                    <label className={labelClass}>
                      <span>Agreement title</span>
                      <input
                        className="field-input"
                        name={`title-${row}`}
                        required
                        maxLength={160}
                        defaultValue={
                          draft?.rows[row]?.title ??
                          `${template.name} ${row + 1}`
                        }
                      />
                    </label>
                    {template.roleNames.map((role, index) => (
                      <fieldset
                        key={index}
                        className="grid gap-3 sm:grid-cols-2"
                      >
                        <legend className="mb-2 text-sm font-semibold">
                          {index + 1}. {role}
                        </legend>
                        <label className={labelClass}>
                          <span>Name</span>
                          <input
                            className="field-input"
                            name={`name-${row}-${index}`}
                            required
                            maxLength={120}
                            autoComplete="off"
                            defaultValue={
                              draft?.rows[row]?.guests[index]?.name ?? ""
                            }
                          />
                        </label>
                        <label className={labelClass}>
                          <span>Email</span>
                          <input
                            className="field-input"
                            name={`email-${row}-${index}`}
                            type="email"
                            required
                            autoComplete="off"
                            defaultValue={
                              draft?.rows[row]?.guests[index]?.email ?? ""
                            }
                          />
                        </label>
                      </fieldset>
                    ))}
                  </fieldset>
                ))}
              </div>
            </>
          ) : null}
          <Button disabled={!template} type="submit">
            Review batch
          </Button>
          <p className="text-xs text-(--tertiary)">
            Reviewing does not create records or send email. Recipient details
            are not saved in your browser.
          </p>
        </form>
      )}
    </div>
  );
}
