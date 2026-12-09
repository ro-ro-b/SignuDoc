"use client";

import { DualText } from "@/components/layout/dual-wordmark";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  CounterpartReviewView,
  WorkOrderView,
} from "@/lib/negotiations/work-orders";
import { followSubmittedReceipt } from "./submitted-receipt";

export function CounterpartFeeReview({
  route,
  role,
  review,
  onOrder,
}: {
  route: string;
  role: "owner" | "member";
  review: CounterpartReviewView;
  onOrder: (order: WorkOrderView) => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function submit() {
    const ctrl = new AbortController();
    active.current = ctrl;
    setBusy(true);
    setError("");
    try {
      const initial = await fetch(
        role === "owner" ? route + "/counterpart-review" : route,
        {
          method: role === "owner" ? "POST" : "PATCH",
          headers: { "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify(
            role === "owner"
              ? {
                  requestId: review.requestId,
                  mainnetReviewSha256: review.reviewDigest,
                }
              : {
                  action: "submit-counterpart",
                  requestId: review.requestId,
                  revision: review.revision,
                  digest: review.digest,
                  clauses: review.clauses,
                },
          ),
        },
      );
      const response = await followSubmittedReceipt(
        initial,
        ctrl.signal,
        () => undefined,
      );
      const data = await response.json();
      if (!response.ok)
        throw new Error(data.error ?? "The proposal could not be confirmed.");
      if (data.order) onOrder(data.order);
    } catch (e) {
      if (!ctrl.signal.aborted)
        setError(
          e instanceof Error
            ? e.message
            : "The proposal could not be confirmed.",
        );
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }
  return (
    <section className="well space-y-3 p-4">
      <h2 className="font-semibold">Counterpart proposal · owner fee review</h2>
      <p>
        Proposed version {review.revision + 1} by {review.member.label}<DualText>. These
        private terms have not yet been recorded on Dual.
      </DualText></p>
      {review.clauses.map((clause, index) => (
        <div key={index}>
          <h3 className="font-medium">{clause.title}</h3>
          <p className="whitespace-pre-wrap">{clause.text}</p>
        </div>
      ))}
      <p>{review.summary}</p>
      <details className="break-all text-xs">
        <summary>Exact review scope</summary>
        <p>
          Membership {review.member.memberId} · wallet {review.member.walletId}{" "}
          · address {review.member.address}
        </p>
        <p>Terms digest {review.termsDigest}</p>
        <p>Fee review digest {review.reviewDigest}</p>
      </details>
      {error && <p role="alert">{error}</p>}
      {review.approved ? (
        role === "member" ? (
          <Button disabled={busy} onClick={() => void submit()}>
            Submit owner-reviewed proposal
          </Button>
        ) : (
          <p role="status">
            Fees authorized for these exact terms. The named counterpart can now
            submit this proposal.
          </p>
        )
      ) : role === "owner" ? (
        <Button disabled={busy} onClick={() => void submit()}>
          Authorize these proposal fee operations
        </Button>
      ) : (
        <p role="status">
          Waiting for the workspace owner to review these exact terms and fee
          operations. Refresh after the owner authorizes them.
        </p>
      )}
      <a
        className="inline-block text-sm underline"
        href={route.replace("/api/", "/")}
      >
        Refresh proposal status
      </a>
    </section>
  );
}
