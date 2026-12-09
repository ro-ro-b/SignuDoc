"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { postWorkspace } from "./workspace-ui";
import { WorkspaceQuoteVersions } from "./workspace-quote-versions";
import type { ContractView } from "@/lib/dual-contracts/register";
import { isReplacementQuoteTotal } from "@/lib/dual-contracts/quote-amendment-terms";

export function ContractSuccessor({
  view,
  verified,
}: {
  view: ContractView;
  verified: boolean;
}) {
  const router = useRouter();
  const [kind, setKind] = useState("amendment");
  const [effective, setEffective] = useState("");
  const [ends, setEnds] = useState("");
  const [terms, setTerms] = useState("");
  const [replacesTotal, setReplacesTotal] = useState(false);
  const [revisedTotal, setRevisedTotal] = useState("");
  const [review, setReview] = useState(false);
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { agreement, successorRecipients, versions } = view;
  const previousTotal = view.quoteHistory?.versions.find(
    (v) => v.id === agreement.envelopeId,
  )?.total;
  const canReplaceTotal = kind === "amendment" && Boolean(previousTotal);
  const priceOnly = canReplaceTotal && replacesTotal;
  const validChange = priceOnly
    ? isReplacementQuoteTotal(revisedTotal.trim())
    : Boolean(terms.trim());
  async function create() {
    setBusy(true);
    setError("");
    try {
      const result = await postWorkspace<{ envelopeId: string }>(
        `/api/workspace/contracts/${agreement.envelopeId}`,
        {
          action: "successor",
          confirm: true,
          requestId,
          kind,
          effective,
          ends,
          terms: priceOnly ? "" : terms,
          ...(priceOnly ? { replacementQuoteTotal: revisedTotal.trim() } : {}),
          guests: successorRecipients,
          finalSha256: agreement.finalSha256,
        },
      );
      if (!result.ok || !result.data?.envelopeId)
        throw new Error(
          result.data?.error || "The draft could not be confirmed.",
        );
      router.push(`/workspace/agreements/${result.data.envelopeId}`);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The draft could not be confirmed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="panel space-y-4 p-6 sm:p-8"
      aria-label="Contract history"
    >
      {view.quoteHistory ? (
        <WorkspaceQuoteVersions
          history={view.quoteHistory}
          viewingId={agreement.envelopeId}
          surface="contracts"
        />
      ) : (
        <>
          <h2 className="text-lg font-extrabold">Contract history</h2>
          {versions.map((v) => (
            <p key={v.id}>
              <Link
                className="underline"
                href={
                  v.status === "completed"
                    ? `/workspace/contracts/${v.id}`
                    : `/workspace/agreements/${v.id}`
                }
              >
                {v.direction === "predecessor"
                  ? "Predecessor agreement"
                  : v.kind === "renewal"
                    ? "Renewal"
                    : "Amendment"}
              </Link>{" "}
              · {v.status}
            </p>
          ))}
          {!versions.length && (
            <p className="text-sm text-(--secondary)">
              This agreement has no linked versions.
            </p>
          )}
        </>
      )}
      {successorRecipients && (
        <details>
          <summary className="cursor-pointer font-semibold">
            Prepare an amendment or renewal
          </summary>
          <form
            className="mt-4 grid max-w-2xl gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!verified || busy || !validChange) return;
              if (review) void create();
              else {
                setRequestId(crypto.randomUUID());
                setReview(true);
              }
            }}
          >
            <fieldset className="grid gap-3" disabled={review || busy}>
              <label className="grid gap-1 text-sm font-semibold">
                Relationship
                <select
                  className="field-input"
                  value={kind}
                  onChange={(e) => setKind(e.target.value)}
                >
                  <option value="amendment">Amendment</option>
                  <option value="renewal">Renewal</option>
                </select>
              </label>
              <label className="grid gap-1 text-sm font-semibold">
                Effective date
                <input
                  required
                  className="field-input"
                  type="date"
                  value={effective}
                  onChange={(e) => setEffective(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-sm font-semibold">
                {kind === "renewal"
                  ? "Renewal end date"
                  : "End date (optional)"}
                <input
                  required={kind === "renewal"}
                  className="field-input"
                  type="date"
                  min={effective}
                  value={ends}
                  onChange={(e) => setEnds(e.target.value)}
                />
              </label>
              {canReplaceTotal && (
                <label className="flex items-center gap-2 text-sm font-semibold">
                  <input
                    type="checkbox"
                    checked={replacesTotal}
                    onChange={(e) => setReplacesTotal(e.target.checked)}
                  />
                  Replace the previous quote total
                </label>
              )}
              {priceOnly ? (
                <label className="grid gap-1 text-sm font-semibold">
                  Revised quote total
                  <input
                    required
                    className="field-input"
                    value={revisedTotal}
                    maxLength={40}
                    onChange={(e) => setRevisedTotal(e.target.value)}
                    aria-describedby="replacement-total-help"
                  />
                  <span
                    id="replacement-total-help"
                    className="font-normal text-(--secondary)"
                  >
                    Enter an amount with its currency, such as A$1,850. The
                    previous total is {previousTotal}. All other terms continue.
                  </span>
                </label>
              ) : (
                <label className="grid gap-1 text-sm font-semibold">
                  Changed terms
                  <textarea
                    required
                    maxLength={4000}
                    rows={5}
                    className="field-input min-h-28 resize-y"
                    value={terms}
                    onChange={(e) => setTerms(e.target.value)}
                  />
                </label>
              )}
            </fieldset>
            <p className="text-sm">Signers for the new document</p>
            <ul className="text-sm">
              {successorRecipients.map((p, i) => (
                <li key={i}>
                  {p.name} · {p.email}
                </li>
              ))}
            </ul>
            {review && (
              <p>
                The draft will include the terms and dates above, reference{" "}
                {agreement.businessRef}, and require fresh signatures. Review
                its PDF before recording and sending.
              </p>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap gap-2">
              {review && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setReview(false)}
                >
                  Edit terms
                </Button>
              )}
              <Button
                type="submit"
                disabled={busy || !verified || !validChange}
              >
                {busy
                  ? "Verifying predecessor…"
                  : review
                    ? "Create reviewed draft"
                    : "Review terms and signers"}
              </Button>
            </div>
          </form>
        </details>
      )}
    </section>
  );
}
