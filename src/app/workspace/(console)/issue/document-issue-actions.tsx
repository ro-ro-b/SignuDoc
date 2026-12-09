import {
  Check,
  Circle,
  CircleDot,
  Copy,
  Download,
  FilePlus2,
  RefreshCw,
} from "lucide-react";
import { useCallback, useId, useRef, useState } from "react";

import { PostQuantumSigningNote } from "@/components/products/post-quantum-signing-note";
import { Button } from "@/components/ui/button";

import type { IssuedDocument, PendingDocument } from "./document-input";
import { VerificationLinkButton } from "./verification-link-button";

export type DocumentIssueActivity =
  "reviewing-fees" | "issuing" | "auto-check" | "manual-check" | null;

const actionClass =
  "min-h-12 min-w-0 gap-1.5 px-1.5 py-1.5 text-center text-xs leading-tight whitespace-normal [overflow-wrap:anywhere] sm:px-3 sm:text-sm";

function VerificationReference({ reference }: { reference: string }) {
  const [copyState, setCopyState] = useState<"ready" | "copied" | "manual">(
    "ready",
  );
  const referenceText = useRef<HTMLElement>(null);

  function selectReference() {
    const text = referenceText.current;
    if (!text) return;
    text.focus({ preventScroll: true });
    window.getSelection()?.selectAllChildren(text);
  }

  async function copy(button: HTMLButtonElement) {
    if (copyState === "manual") {
      selectReference();
      return;
    }
    try {
      await navigator.clipboard.writeText(reference);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
      if (document.activeElement === button) selectReference();
    }
  }

  const copyLabel =
    copyState === "copied"
      ? "Copied"
      : copyState === "manual"
        ? "Select"
        : "Copy";
  const CopyIcon = copyState === "copied" ? Check : Copy;

  return (
    <div>
      <dl className="text-sm">
        <dt className="text-(--secondary)">Verification reference</dt>
        <dd className="flex items-center gap-2">
          <code
            ref={referenceText}
            tabIndex={-1}
            className="min-w-0 flex-1 font-mono font-semibold break-all select-all"
          >
            {reference}
          </code>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`${copyLabel} verification reference`}
            className="min-h-11 w-20 shrink-0 gap-1 px-1 text-xs"
            onClick={(event) => void copy(event.currentTarget)}
          >
            <CopyIcon aria-hidden="true" className="size-3.5" />
            {copyLabel}
          </Button>
        </dd>
      </dl>
      <p
        role="status"
        className={
          copyState === "manual" ? "text-xs text-(--secondary)" : "sr-only"
        }
      >
        {copyState === "copied" && "Verification reference copied."}
        {copyState === "manual" && "Select the reference to copy it manually."}
      </p>
    </div>
  );
}

export function DocumentIssueActions({
  activity,
  issued,
  legacyPdfOnly,
  mainnet = false,
  pending,
  postQuantumCopy,
  recovering,
  resumedExisting,
  ready,
  willRecheck,
  onCheck,
  onStartAnother,
}: {
  activity: DocumentIssueActivity;
  issued: IssuedDocument | null;
  legacyPdfOnly: boolean;
  mainnet?: boolean;
  pending: PendingDocument | null;
  postQuantumCopy?: string;
  recovering: boolean;
  resumedExisting: boolean;
  ready: boolean;
  willRecheck: boolean;
  onCheck: () => void;
  onStartAnother: () => void;
}) {
  const currentStepDescription = useId();
  const moveFocusToReceipt = useRef(false);
  // Transfer focus to the receipt action if the retiring button still has it.
  const primaryButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      moveFocusToReceipt.current = document.activeElement === button;
    };
  }, []);
  const receiptAction = useCallback((control: HTMLElement | null) => {
    if (!control) return;
    if (moveFocusToReceipt.current) control.focus({ preventScroll: true });
    moveFocusToReceipt.current = false;
  }, []);

  const busy = activity !== null;
  const network = mainnet ? "Dual Mainnet" : "Dual Sandbox";
  const issueSteps = ["Prepare the file", "Sign the issuance receipt", `Confirm the record on ${network}`];
  const showStartAnother = !!(pending || issued);
  const checking = pending !== null && !recovering && activity !== "issuing";
  const reference = issued?.reference ?? pending?.reference;
  const showProgress = !!(pending || issued || activity === "issuing");
  const currentStep = issued
    ? issueSteps.length
    : reference
      ? 2
      : pending && !recovering
        ? 1
        : 0;
  const checkInProgress =
    activity === "auto-check" || activity === "manual-check";
  const primaryLabel = checking
    ? "Check again"
    : mainnet
      ? "Review Mainnet fee"
      : recovering
      ? "Retry issuance"
      : "Issue file";

  let status = ready ? "Ready to issue" : "Review the file to issue it";
  if (recovering)
    status = ready
      ? "Ready to retry"
      : legacyPdfOnly
        ? "Review the original PDF"
        : "Review the original file";
  if (checking)
    status = resumedExisting
      ? "Existing issuance pending"
      : willRecheck
        ? "Awaiting confirmation"
        : "Issuance still pending";
  if (activity === "issuing") status = "Issuing file…";
  if (activity === "reviewing-fees") status = "Checking Mainnet fees…";
  if (activity === "auto-check") status = "Checking automatically…";
  if (activity === "manual-check") status = "Checking manually…";
  if (issued)
    status = resumedExisting
      ? "Existing issuance confirmed"
      : "File issued";

  let stepStatus = ready ? "Ready" : "Waiting";
  if (recovering && !ready)
    stepStatus = legacyPdfOnly ? "PDF needed" : "Original needed";
  if (checking) stepStatus = willRecheck ? "Auto-checks on" : "Check manually";
  if (busy) stepStatus = "In progress";

  return (
    <div className="space-y-3 rounded-lg border border-(--border) bg-(--paper) p-3 sm:p-4">
      <header className="flex items-center justify-between gap-2">
        {/* Reserve the same wrapping space throughout submission and polling. */}
        <div className="grid min-w-0 [&>*]:col-start-1 [&>*]:row-start-1">
          <span aria-hidden="true" className="invisible font-bold">
            Review the original file
          </span>
          <p className="font-bold" role="status">
            {status}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!showStartAnother}
          aria-disabled={busy || undefined}
          aria-hidden={!showStartAnother || undefined}
          aria-label="Issue another file"
          className="min-h-11 shrink-0 gap-1.5 px-2 text-xs text-(--accent-ink) aria-disabled:opacity-60 aria-hidden:invisible sm:px-3 sm:text-sm"
          onClick={onStartAnother}
        >
          <FilePlus2 aria-hidden="true" className="size-4" />
          <span>
            Issue another<span className="hidden sm:inline"> file</span>
          </span>
        </Button>
      </header>
      {reference && <VerificationReference key={reference} reference={reference} />}
      <PostQuantumSigningNote copy={postQuantumCopy} />
      {showProgress && (
        <ol
          aria-label="Issuance progress"
          role="list"
          className="divide-y divide-(--border) rounded-md border border-(--border) bg-(--surface) px-2.5"
        >
          {issueSteps.map((label, index) => {
            const complete = index < currentStep;
            const current = index === currentStep;
            const StepIcon = complete ? Check : current ? CircleDot : Circle;

            return (
              <li
                key={label}
                aria-current={current ? "step" : undefined}
                className="flex min-h-8 items-center justify-between gap-2 py-1 text-xs"
              >
                <span className="flex min-w-0 items-center gap-1.5 font-medium">
                  <StepIcon
                    aria-hidden="true"
                    className={`size-3.5 shrink-0 ${complete ? "text-(--success)" : current ? "text-(--accent-ink)" : "text-(--secondary)"}`}
                  />
                  {label}
                </span>
                <span
                  id={current ? currentStepDescription : undefined}
                  className={`shrink-0 ${current ? "font-semibold text-(--accent-ink)" : "text-(--secondary)"}`}
                >
                  {complete ? "Complete" : current ? stepStatus : "Waiting"}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {issued && (
        <p className="text-sm text-(--secondary)">
          {network} confirmed the signed receipt’s fingerprint. Share the
          {issued.issuerHeld ? " original file " : " issued PDF "}and
          verification link so recipients can check the file and issuer evidence.
        </p>
      )}
      <div
        className={`grid items-stretch gap-1.5 sm:gap-2 ${issued?.downloadUrl ? "grid-cols-2" : "grid-cols-1"}`}
      >
        {issued ? (
          issued.downloadUrl && (
            <Button asChild className={actionClass}>
              <a ref={receiptAction} href={issued.downloadUrl} download>
                <Download
                  aria-hidden="true"
                  className="hidden size-4 sm:block"
                />
                Download PDF
              </a>
            </Button>
          )
        ) : (
          <Button
            ref={primaryButton}
            type={checking ? "button" : "submit"}
            aria-describedby={checking ? currentStepDescription : undefined}
            aria-disabled={busy || undefined}
            className={`${actionClass} aria-disabled:opacity-60`}
            disabled={!busy && !checking && !ready}
            onClick={checking && !busy ? onCheck : undefined}
          >
            {checking && (
              <RefreshCw
                aria-hidden="true"
                className={`size-4 ${checkInProgress ? "motion-safe:animate-spin" : ""}`}
              />
            )}
            {primaryLabel}
          </Button>
        )}
        {issued && (
          <VerificationLinkButton
            key={issued.reference}
            buttonRef={issued.issuerHeld ? receiptAction : undefined}
            className={actionClass}
            compact
            reference={issued.reference}
            mainnet={mainnet}
          />
        )}
      </div>
    </div>
  );
}
