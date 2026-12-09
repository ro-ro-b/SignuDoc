"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  AcceptedFile,
  BuyerDocument,
  Candidate,
} from "@/lib/document-usage/contracts";
import {
  amount,
  documentRequest,
  fieldClass,
  FileVersions,
  inclusions,
  quoteDate,
  QuoteForm,
} from "./quote-files";

type View = { documents: BuyerDocument[]; candidates: Candidate[] };

function EvidenceRecord({
  file,
  label,
  children,
}: {
  file: AcceptedFile;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <li className="min-w-0 space-y-1">
      <a
        className="font-semibold underline"
        href={`/agent-jobs/${encodeURIComponent(file.jobId)}`}
      >
        {label} · {file.title}
      </a>
      <p>{children}</p>
      <details className="text-xs text-(--secondary)">
        <summary className="cursor-pointer">Accepted file details</summary>
        <p className="my-1 [overflow-wrap:anywhere]">
          {file.filename} · Delivery version {file.version} · SHA-256{" "}
          <code>{file.sha256}</code>
        </p>
        <p className="break-all">Acceptance {file.acceptanceId}</p>
      </details>
    </li>
  );
}

function DocumentImpact({
  document,
  workspaceId,
}: {
  document: BuyerDocument;
  workspaceId: string;
}) {
  const reviewed = document.versions.find(
    (v) => v.version === document.reviewedVersion,
  );
  const current = document.versions.at(-1);
  if (!reviewed || !current)
    return <p role="alert">The quote versions could not be confirmed.</p>;
  const changed = current.version !== reviewed.version;
  const sameAmount =
    reviewed.terms.currency === current.terms.currency &&
    reviewed.terms.amountMinor === current.terms.amountMinor;
  const sameBasis =
    reviewed.terms.includesGst === current.terms.includesGst &&
    reviewed.terms.includesFreight === current.terms.includesFreight;
  const dateChanged =
    reviewed.terms.deliveryDate !== current.terms.deliveryDate;
  const late = current.terms.deliveryDate > document.requiredDeliveryDate;
  return (
    <article className="space-y-4 rounded-xl border border-(--border) bg-(--paper) p-4">
      <div>
        <h4 className="text-lg font-semibold">{document.reference}</h4>
        <p className="text-sm text-(--secondary)">
          {document.supplierName} · Quote version {current.version}
        </p>
      </div>
      <div
        className={
          late ? "notice notice-warning space-y-2" : "well space-y-2 p-4"
        }
      >
        <h5 className="font-semibold">
          {late
            ? "Delivery falls after the buyer’s deadline"
            : "Delivery meets the buyer’s deadline"}
        </h5>
        <p>
          {dateChanged ? (
            <>
              The guarantee moved from{" "}
              <strong>{quoteDate(reviewed.terms.deliveryDate)}</strong> to{" "}
              <strong>{quoteDate(current.terms.deliveryDate)}</strong>.
            </>
          ) : (
            <>
              Delivery is guaranteed by{" "}
              <strong>{quoteDate(current.terms.deliveryDate)}</strong>.
            </>
          )}{" "}
          The buyer needs delivery by{" "}
          <strong>{quoteDate(document.requiredDeliveryDate)}</strong>.
        </p>
        <p>
          {changed && sameAmount
            ? "The quoted total is unchanged at "
            : "The quoted total is "}
          <strong>{amount(current.terms)}</strong> {inclusions(current.terms)}.
          {changed && (!sameAmount || !sameBasis) && (
            <>
              {" "}
              The reviewed quote was {amount(reviewed.terms)}{" "}
              {inclusions(reviewed.terms)}.
            </>
          )}
        </p>
      </div>
      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <EvidenceRecord file={document.comparison} label="Accepted comparison">
          The comparison used quote version {reviewed.version}.
        </EvidenceRecord>
        <li>
          <strong>Draft purchase request · {document.request.number}</strong>
          <p>
            The request used the original comparison. Its approved draft is
            available below.
          </p>
        </li>
        <EvidenceRecord file={document.review} label="Signed desk review">
          The reviewer checked quote version {reviewed.version}.
          {changed && (
            <>
              {" "}
              The revised file (version {current.version}) needs a fresh review.
            </>
          )}
        </EvidenceRecord>
      </ol>
      <div className="space-y-1 border-t border-(--border) pt-3 text-sm">
        <h5 className="font-semibold">Buyer’s next step</h5>
        <p>
          {changed
            ? late
              ? "Keep the purchase request in draft. Compare another supplier or obtain a delivery commitment that meets the deadline, then have the revised evidence reviewed."
              : "Keep the purchase request in draft while you check the revised quote and arrange a fresh review."
            : "Keep the purchase request in draft until you are ready for procurement review."}
        </p>
        {changed && (
          <a
            className="font-semibold underline"
            href={`/agent-jobs/${encodeURIComponent(document.comparison.jobId)}`}
          >
            Reopen the accepted comparison
          </a>
        )}
      </div>
      <FileVersions
        documentId={document.id}
        versions={document.versions}
        workspaceId={workspaceId}
      />
    </article>
  );
}

export function BuyerDocuments({
  workspaceId,
  requestId,
}: {
  workspaceId: string;
  requestId: string;
}) {
  const [view, setView] = useState<View | null>(null),
    [error, setError] = useState(""),
    [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void documentRequest<View>(
      workspaceId,
      { requestId },
      undefined,
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) setView(result);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [workspaceId, requestId, refresh]);
  const candidates = view?.candidates ?? [];
  return (
    <section className="my-4 space-y-3 rounded-xl bg-(--surface) p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-semibold">Where is this document used?</h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setError("");
            setView(null);
            setRefresh((v) => v + 1);
          }}
        >
          Refresh document use
        </Button>
      </div>
      {error && (
        <p role="alert" className="notice notice-warning">
          {error}
        </p>
      )}
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
      {!view && !error && <p role="status">Checking linked documents…</p>}
      {view?.documents.map((document) => (
        <DocumentImpact
          key={document.id}
          workspaceId={workspaceId}
          document={document}
        />
      ))}
      {view && !view.documents.length && (
        <p className="text-sm">
          {candidates.length
            ? "Link the original quote to see the comparison, draft request and signed review that used it."
            : "No supplier quote is linked to this draft. An accepted comparison and its signed desk review are needed to link a source."}
        </p>
      )}
      {candidates.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-semibold">
            Link an original supplier quote
          </summary>
          <QuoteForm
            revision={false}
            onSave={async (quote, form) => {
              const candidate = candidates[Number(form.get("candidate"))];
              if (!candidate)
                throw new Error(
                  "Choose the accepted comparison and signed review.",
                );
              const { document } = await documentRequest<{
                document: BuyerDocument;
              }>(
                workspaceId,
                {},
                {
                  action: "link",
                  requestId,
                  comparisonJobId: candidate.comparison.jobId,
                  reviewJobId: candidate.review.jobId,
                  supplierWorkspaceId: String(form.get("supplier")).trim(),
                  reference: String(form.get("reference")).trim(),
                  requiredDeliveryDate: String(form.get("deadline")),
                  ...quote,
                },
              );
              setView(null);
              setStatus(
                `Linked ${document.reference}. Checking its saved uses…`,
              );
              setRefresh((v) => v + 1);
            }}
          >
            <label>
              Comparison and signed desk review
              <select
                name="candidate"
                className={fieldClass}
                required
                defaultValue={candidates.length === 1 ? "0" : ""}
              >
                <option value="" disabled>
                  Choose the matching records
                </option>
                {candidates.map((c, index) => (
                  <option
                    key={c.comparison.jobId + c.review.jobId}
                    value={index}
                  >
                    {c.comparison.title} · {c.review.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Supplier workspace ID
              <input name="supplier" required className={fieldClass} />
              <span className="mt-1 block text-(--secondary)">
                Use the ID from the supplier’s Quote revisions page. That
                workspace can see the quote and supply revisions.
              </span>
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                Quote reference
                <input name="reference" required className={fieldClass} />
              </label>
              <label>
                Buyer’s required delivery date
                <input
                  type="date"
                  name="deadline"
                  required
                  className={fieldClass}
                />
              </label>
            </div>
          </QuoteForm>
        </details>
      )}
    </section>
  );
}
