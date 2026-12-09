"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";
import { DualText } from "@/components/layout/dual-wordmark";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/components/workspace/workspace-ui";
import {
  closureDeadlinePreview,
  isClosureDeadlinePreviewCurrent,
  SANDBOX_CLOSURE_REHEARSAL,
  type ClosureSigningPeriod,
} from "@/lib/envelope-deadline";

const SIGNING_PERIODS = [1, 3, 7, 14, 30, 60];
const DEFAULT_SIGNING_DAYS = 14;

export type WorkspaceSigningTerms = {
  confirm: true;
  expiresInDays?: number;
  closureWindow?: typeof SANDBOX_CLOSURE_REHEARSAL;
  closureDeadline?: number;
};

export function WorkspaceSendReview({
  agreementTitle,
  allowClosure,
  allowRehearsal,
  approvalRequired,
  busy,
  disabled,
  initialClosure = false,
  firstGuests,
  feeConsentText,
  kickoff,
  mainnet,
  onConfirm,
  savedDeadline,
  submitLabel,
  busyLabel,
}: {
  agreementTitle?: string;
  allowClosure: boolean;
  allowRehearsal: boolean;
  approvalRequired?: boolean;
  busy: boolean;
  disabled: boolean;
  initialClosure?: boolean;
  firstGuests: readonly { name: string; email: string }[];
  feeConsentText?: ReactNode;
  kickoff: boolean;
  mainnet: boolean;
  onConfirm: (terms: WorkspaceSigningTerms) => void;
  savedDeadline?: number;
  submitLabel: string;
  busyLabel: string;
}) {
  const daysId = useId();
  const [period, setPeriod] = useState<ClosureSigningPeriod>(DEFAULT_SIGNING_DAYS);
  const [createClosure, setCreateClosure] = useState(initialClosure);
  const [deadline, setDeadline] = useState(() =>
    closureDeadlinePreview(Math.floor(Date.now() / 1000), DEFAULT_SIGNING_DAYS),
  );
  const [updatedDeadline, setUpdatedDeadline] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [feeConfirmed, setFeeConfirmed] = useState(false);
  const useClosure = allowClosure && (createClosure || savedDeadline !== undefined);
  const canSubmit = !disabled && !busy && confirmed && firstGuests.length > 0 &&
    (!feeConsentText || feeConfirmed);

  function resetConfirmation() {
    setConfirmed(false);
    setFeeConfirmed(false);
  }

  function reviewNewDeadline(nextPeriod: ClosureSigningPeriod) {
    setPeriod(nextPeriod);
    setDeadline(closureDeadlinePreview(Math.floor(Date.now() / 1000), nextPeriod));
    setUpdatedDeadline(false);
    resetConfirmation();
  }

  function refreshDeadlinePreview() {
    reviewNewDeadline(period);
    setUpdatedDeadline(true);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    if (useClosure && savedDeadline === undefined && !isClosureDeadlinePreviewCurrent(
      deadline, Math.floor(Date.now() / 1000), period,
    )) {
      refreshDeadlinePreview();
      return;
    }
    resetConfirmation();
    onConfirm({
      confirm: true,
      ...(period === SANDBOX_CLOSURE_REHEARSAL
        ? { closureWindow: period }
        : { expiresInDays: period }),
      ...(useClosure ? { closureDeadline: savedDeadline ?? deadline } : {}),
    });
  }

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="space-y-2 text-sm">
        <p className="text-(--secondary)">
          {kickoff ? (
            <DualText>{approvalRequired
              ? "SignuDoc will invite the first eligible guests once Dual confirms the agreement and every required approval."
              : "SignuDoc will invite the first eligible guests once Dual confirms the agreement."}</DualText>
          ) : (
            "The agreement has already been recorded. Review these details to send its first invitations."
          )}
        </p>
        <div>
          <p className="font-semibold">{firstGuests.length === 1 ? "First invitation" : "First invitations"}</p>
          <ul className="mt-1 space-y-1" aria-label="First recipients to invite">
            {firstGuests.map((guest) => (
              <li className="wrap-anywhere" key={guest.email}>
                {guest.name} <span className="text-(--secondary)">· {guest.email}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <fieldset disabled={disabled || busy} className="space-y-4">
        {savedDeadline === undefined && (
          <div className="space-y-1.5">
            <label className="block text-[0.8125rem] font-semibold text-(--secondary)" htmlFor={daysId}>
              Signing period
            </label>
            <select
              className="field-input"
              id={daysId}
              onChange={(event) => reviewNewDeadline(event.target.value === SANDBOX_CLOSURE_REHEARSAL
                ? SANDBOX_CLOSURE_REHEARSAL
                : Number(event.target.value))}
              value={period}
            >
              {allowRehearsal && useClosure && (
                <option value={SANDBOX_CLOSURE_REHEARSAL}>5 minutes (Sandbox test)</option>
              )}
              {SIGNING_PERIODS.map((option) => (
                <option key={option} value={option}>{option} {option === 1 ? "day" : "days"}</option>
              ))}
            </select>
          </div>
        )}
        {allowClosure && (
          <div className="space-y-2">
            <label className="flex items-start gap-3 text-sm">
              <input
                type="checkbox"
                checked={useClosure}
                disabled={savedDeadline !== undefined}
                onChange={(event) => {
                  setCreateClosure(event.target.checked);
                  reviewNewDeadline(period === SANDBOX_CLOSURE_REHEARSAL ? DEFAULT_SIGNING_DAYS : period);
                }}
              />
              <span>
                <DualText>Create an additional closure policy on Dual.</DualText>
                {savedDeadline === undefined && " The policy publishes one fingerprint. Its deadline and closure details stay in the workspace."}
                {useClosure && ` Signing ends at ${formatDateTime((savedDeadline ?? deadline) * 1000)} or when a verified guest declines.`}
              </span>
            </label>
            {useClosure && savedDeadline === undefined && (
              <button className="btn-quiet" onClick={refreshDeadlinePreview} type="button">
                Refresh deadline
              </button>
            )}
            {useClosure && kickoff && mainnet && (
              <p className="text-sm font-medium text-(--secondary)">
                After the agreement is confirmed, return to authorize the separate Mainnet closure fee before invitations go out.
              </p>
            )}
            {useClosure && savedDeadline === undefined && updatedDeadline && (
              <p className="text-sm font-medium text-(--secondary)" role="status">
                Review the refreshed signing deadline and confirm before continuing.
              </p>
            )}
          </div>
        )}
        <label className="flex items-start gap-3 text-sm leading-6">
          <input
            checked={confirmed}
            className="mt-1 size-4 shrink-0"
            onChange={(event) => {
              setConfirmed(event.target.checked);
              if (event.target.checked) setUpdatedDeadline(false);
              else setFeeConfirmed(false);
            }}
            type="checkbox"
          />
          <span>
            {agreementTitle ? <>I confirm that <strong>{agreementTitle}</strong> may be signed electronically</> : "This document may be signed electronically"}.{" "}
            <a
              className="font-semibold underline-offset-4 hover:underline"
              href="/electronic-signatures"
              rel="noopener"
              target="_blank"
            >
              Electronic signing rules
            </a>
          </span>
        </label>
        {feeConsentText && (
          <label className="flex items-start gap-3 text-sm leading-6">
            <input
              checked={feeConfirmed}
              className="mt-1 size-4 shrink-0"
              disabled={!confirmed}
              onChange={(event) => setFeeConfirmed(event.target.checked)}
              type="checkbox"
            />
            <span>{feeConsentText}</span>
          </label>
        )}
      </fieldset>
      <Button disabled={!canSubmit} type="submit">
        {busy ? busyLabel : submitLabel}
      </Button>
    </form>
  );
}
