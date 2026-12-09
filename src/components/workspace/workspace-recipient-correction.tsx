import Link from "next/link";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import type { TenantAgreementView } from "@/lib/dual-tenant/view";

export function WorkspaceRecipientCorrection({
  correction,
  guests,
  busy,
  onCorrect,
  onResume,
}: {
  correction: TenantAgreementView["correction"];
  guests: TenantAgreementView["guests"];
  busy: boolean;
  onCorrect: (position: number, email: string) => void;
  onResume: () => void;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const pending = guests.filter(
    (guest) => guest.signedAt === null && guest.status !== "signed",
  );
  const [position, setPosition] = useState(pending[0]?.position);
  const [address, setAddress] = useState("");
  const recipient =
    pending.find((guest) => guest.position === position) ?? pending[0];
  const email = address.trim();
  const changed =
    recipient && email && email.toLowerCase() !== recipient.email.toLowerCase();

  if (!correction) return null;

  if (correction.state === "pending") {
    return (
      <section aria-label="Recipient correction" className="well space-y-3 p-5">
        <p className="text-sm text-(--secondary)" role="status">
          Signing links are closed while the recipient correction is pending.
        </p>
        {correction.canCorrect && (
          <Button
            disabled={busy}
            onClick={onResume}
            type="button"
            variant="outline"
          >
            Resume correction
          </Button>
        )}
      </section>
    );
  }

  const reissued = correction.state === "reissued";
  const related = reissued ? correction.replacement : correction.original;
  const relationship =
    reissued || correction.state === "replacement" ? (
      <section aria-label="Recipient correction" className="well space-y-2 p-5">
        <p className="text-sm text-(--secondary)" role="status">
          {reissued
            ? "This agreement was withdrawn for a recipient correction."
            : "This agreement replaces one withdrawn for a recipient correction."}
        </p>
        {reissued && guests.some((guest) => guest.signedAt !== null) && (
          <a
            className="btn-quiet"
            href={`/api/workspace/agreements/${correction.original.envelopeId}/download?file=original-signatures`}
          >
            Download original signature evidence
          </a>
        )}
        {related && (
          <Link
            className="btn-quiet"
            href={`/workspace/agreements/${encodeURIComponent(related.envelopeId)}`}
          >
            {reissued
              ? "Open replacement agreement"
              : "Open original agreement"}
            {related.businessRef ? ` · ${related.businessRef}` : ""}
          </Link>
        )}
      </section>
    ) : null;

  if (!correction.canCorrect || !recipient) return relationship;

  if (!editing) {
    return (
      <>
        {relationship}
        <Button
          disabled={busy}
          onClick={() => setEditing(true)}
          type="button"
          variant="outline"
        >
          Correct recipient
        </Button>
      </>
    );
  }

  return (
    <>
      {relationship}
      <form
        aria-label="Correct recipient"
        className="well space-y-4 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && changed) onCorrect(recipient.position, email);
        }}
      >
        <h2 className="text-[0.9375rem] font-bold text-(--fg)">
          Correct recipient
        </h2>
        <fieldset className="grid gap-4 sm:grid-cols-2" disabled={busy}>
          <label
            className="space-y-1.5 text-sm font-semibold"
            htmlFor={`${id}-guest`}
          >
            <span className="block">Recipient</span>
            <select
              className="field-input"
              id={`${id}-guest`}
              onChange={(event) => {
                setPosition(Number(event.target.value));
                setAddress("");
              }}
              value={recipient.position}
            >
              {pending.map((guest) => (
                <option key={guest.position} value={guest.position}>
                  {guest.position}. {guest.name} · {guest.email}
                </option>
              ))}
            </select>
          </label>
          <label
            className="space-y-1.5 text-sm font-semibold"
            htmlFor={`${id}-email`}
          >
            <span className="block">New email address</span>
            <input
              autoComplete="off"
              className="field-input"
              id={`${id}-email`}
              onChange={(event) => setAddress(event.target.value)}
              required
              type="email"
              value={address}
            />
          </label>
        </fieldset>
        <dl className="grid gap-2 break-words text-sm text-(--fg) sm:grid-cols-2">
          <div>
            <dt className="text-(--secondary)">Current email</dt>
            <dd className="font-semibold">{recipient.email}</dd>
          </div>
          {email && (
            <div>
              <dt className="text-(--secondary)">New email</dt>
              <dd className="font-semibold">{email}</dd>
            </div>
          )}
        </dl>
        {email && !changed && (
          <p className="text-sm text-(--danger)" role="alert">
            Enter a different email address.
          </p>
        )}
        <p className="text-sm leading-6 text-(--secondary)">
          Confirming withdraws this agreement and closes every original signing
          link. Review the replacement draft, complete any required approvals,
          then send it separately.{" "}
          {pending.length < guests.length &&
            "Earlier signatures remain attached to the original version. Only the remaining recipients sign the replacement."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy || !changed}
            type="submit"
            variant="destructive"
          >
            Withdraw and prepare replacement
          </Button>
          <button
            className="btn-quiet"
            disabled={busy}
            onClick={() => {
              setAddress("");
              setEditing(false);
            }}
            type="button"
          >
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}
