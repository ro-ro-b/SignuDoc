import { useState } from "react";

import { formatBaseUnits, formatDecimalAmount, formatRoundedAmount, isBaseUnits } from "@/lib/dual-workspace/amount";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { documentApi, documentLabels, type PendingDocument } from "./document-input";

export type DocumentFeeReview = {
  digest: string;
  issuer: string;
  networkFeeRate: { usdPerAction: string; baseUnitsPerAction: string };
  organizationBalance: { baseUnits: string };
};

export async function reviewMainnetDocumentFees(
  request: PendingDocument & { fileSha256: string },
  signal: AbortSignal,
): Promise<DocumentFeeReview> {
  const { requestId, documentType, privateTitle, fileSha256 } = request;
  const response = await fetch(documentApi, {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "review_fees", requestId, documentType, fileSha256, privateTitle }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  const result = await response.json().catch(() => null);
  const review = result?.mainnetReview;
  if (
    !response.ok || result?.status !== "review_required" ||
    review?.operation !== "document_issuance" ||
    review.requestId !== requestId || review.documentType !== documentType ||
    review.fileSha256 !== fileSha256 ||
    typeof review.digest !== "string" || !/^[a-f0-9]{64}$/.test(review.digest) ||
    typeof review.issuer !== "string" || !review.issuer ||
    review.limits?.templates !== 1 || review.limits?.mints !== 1 ||
    typeof review.networkFeeRate?.usdPerAction !== "string" ||
    !/^\d{1,16}(?:\.\d{1,18})?$/.test(review.networkFeeRate.usdPerAction) ||
    !isBaseUnits(review.networkFeeRate.baseUnitsPerAction) ||
    !isBaseUnits(review.organizationBalance?.baseUnits)
  ) {
    throw new Error(typeof result?.error === "string" ? result.error : "SignuDoc couldn’t review the Mainnet fee for this file.");
  }
  return review;
}

export function DocumentFeeReviewDialog({
  review,
  request,
  filename,
  onClose,
  onAuthorize,
}: {
  review: DocumentFeeReview;
  request: PendingDocument;
  filename: string;
  onClose: () => void;
  onAuthorize: () => void;
}) {
  const [consent, setConsent] = useState(false);
  const { usdPerAction, baseUnitsPerAction } = review.networkFeeRate;
  const usd = formatDecimalAmount(usdPerAction);
  const fee = usd === "0.00" ? "less than US$0.01" : `about US$${usd}`;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Review Mainnet issuance fee</DialogTitle>
          <DialogDescription>
            This records one signed receipt on Dual Mainnet using real funds from {review.issuer}’s balance.
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 break-all text-sm">
          <dt className="font-semibold">File</dt><dd>{filename}</dd>
          <dt className="font-semibold">Purpose</dt><dd>{documentLabels[request.documentType]}</dd>
          <dt className="font-semibold">Fingerprint</dt><dd className="font-mono text-xs">{request.fileSha256}</dd>
        </dl>
        <p className="text-sm text-(--secondary)">
          SignuDoc can create one template if needed and mint one receipt.
          The published network rate is {fee} ({formatRoundedAmount(baseUnitsPerAction)} Dual) per action.
          The exact issuance fee is recorded after completion. The organisation has {formatRoundedAmount(review.organizationBalance.baseUnits)} Dual available.
        </p>
        <details className="text-sm">
          <summary className="cursor-pointer">Exact values from Dual</summary>
          <p className="mt-2 break-all">Network rate: US${usdPerAction} ({formatBaseUnits(baseUnitsPerAction)} Dual) per action.</p>
          <p className="break-all">Balance: {formatBaseUnits(review.organizationBalance.baseUnits)} Dual.</p>
        </details>
        <label className="flex items-start gap-2 text-sm">
          <input className="mt-1" type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
          I authorize the Mainnet fees for this file and purpose.
        </label>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="button" disabled={!consent} onClick={onAuthorize}>Authorize fee and issue</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
