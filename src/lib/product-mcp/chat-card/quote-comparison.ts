import { z } from "zod";
import { conflict } from "../../agent-outcomes/records.ts";
import {
  quoteTerms,
  type BuyerDocument,
} from "../../document-usage/contracts.ts";
import { hash } from "../../document-usage/evidence.ts";
import { readQuoteFile } from "../../document-usage/store.ts";
import type { WorkspaceAuthorize } from "../types.ts";
import { readAttachedPdf, type QuoteAttachmentInput } from "./attachment.ts";
import {
  buyerPurchaseCardData,
  dateLabel,
  purchaseCardLinks,
  quoteSelectionReference,
  totalLabel,
} from "./purchase.ts";
import { readAttachedQuoteTerms } from "./quote-attachment-terms.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const cardKind = z.enum(["quote-comparison", "quote-review-draft"]);
const comparisonCardSchema = z.strictObject({
  app: z.literal("agents"),
  kind: cardKind,
  workspace: z.string(),
  title: z.string(),
  status: z.enum(["Compared", "Unsent draft"]),
  subtitle: z.string(),
  compareReference: z.string(),
  facts: z.array(
    z.strictObject({
      label: z.string(),
      value: z.string(),
      previous: z.string().optional(),
    }),
  ),
  notice: z.string(),
  links: z.array(z.strictObject({ label: z.string(), url: z.url() })),
  draft: z.strictObject({ subject: z.string(), body: z.string() }),
  comparison: z.strictObject({
    purchaseNumber: z.string(),
    quoteReference: z.string(),
    requiredDeliveryDate: z.iso.date(),
    deliveryShiftDays: z.number().int(),
    daysAfterDeadline: z.number().int().nonnegative(),
    latestSavedVersion: z.number().int().positive(),
    saved: z.strictObject({
      version: z.number().int().positive(),
      sha256: digest,
      terms: quoteTerms,
    }),
    reviewed: z.strictObject({
      version: z.number().int().positive(),
      sha256: digest,
      terms: quoteTerms,
    }),
    attachment: z.strictObject({
      filename: z.string(),
      sha256: digest,
      terms: quoteTerms,
      matchesSavedVersion: z.number().int().positive().nullable(),
    }),
  }),
});

// MCP clients validate structured content on errors as well as successes.
export const quoteComparisonOutput = z
  .strictObject({
    card: comparisonCardSchema.optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  })
  .refine(({ card, code, message }) =>
    card ? !code && !message : Boolean(code && message),
  );

function daysBetween(later: string, earlier: string) {
  return (Date.parse(later) - Date.parse(earlier)) / 86_400_000;
}

const days = (count: number) => `${count} day${count === 1 ? "" : "s"}`;

export async function compareQuotePdf(
  document: BuyerDocument,
  pdf: Awaited<ReturnType<typeof readAttachedPdf>>,
) {
  const reviewed = document.versions.find(
    (version) => version.version === document.reviewedVersion,
  );
  const saved = document.versions.at(-1);
  const savedTerms = quoteTerms.safeParse(saved?.terms);
  const reviewedTerms = quoteTerms.safeParse(reviewed?.terms);
  if (
    !saved ||
    !reviewed ||
    !savedTerms.success ||
    !reviewedTerms.success ||
    !z.iso.date().safeParse(document.requiredDeliveryDate).success
  ) {
    throw conflict("The saved quote and signed review could not be confirmed.");
  }
  const sha256 = hash(pdf.bytes);
  const matched = document.versions.find(
    (version) => version.sha256 === sha256,
  );
  const terms = matched
    ? quoteTerms.parse(matched.terms)
    : await readAttachedQuoteTerms(pdf.bytes, document.reference);
  return {
    purchaseNumber: document.request.number,
    quoteReference: document.reference,
    requiredDeliveryDate: document.requiredDeliveryDate,
    deliveryShiftDays: daysBetween(
      terms.deliveryDate,
      savedTerms.data.deliveryDate,
    ),
    daysAfterDeadline: Math.max(
      0,
      daysBetween(terms.deliveryDate, document.requiredDeliveryDate),
    ),
    latestSavedVersion: saved.version,
    saved: {
      version: saved.version,
      sha256: saved.sha256,
      terms: savedTerms.data,
    },
    reviewed: {
      version: reviewed.version,
      sha256: reviewed.sha256,
      terms: reviewedTerms.data,
    },
    attachment: {
      filename: pdf.filename,
      sha256,
      terms,
      matchesSavedVersion: matched?.version ?? null,
    },
  };
}

export async function quoteComparisonCard(
  authorize: WorkspaceAuthorize,
  input: QuoteAttachmentInput,
  origin: string,
  kind: z.infer<typeof cardKind>,
) {
  const { context, workspace, purchase } = await buyerPurchaseCardData(
    authorize,
    input.reference,
  );
  if (purchase.documents.length !== 1) {
    throw conflict(
      purchase.documents.length
        ? "Enter the exact linked quote reference to choose which saved quote to compare."
        : "There is no saved supplier quote linked to this draft purchase request.",
    );
  }
  const [document] = purchase.documents;
  const reviewedVersion = document.versions.find(
    (version) => version.version === document.reviewedVersion,
  );
  const latestVersion = document.versions.at(-1);
  if (!reviewedVersion || !latestVersion) {
    throw conflict("The saved quote and signed review could not be confirmed.");
  }
  const verifyRetainedVersion = async (version: typeof reviewedVersion) => {
    const retained = await readQuoteFile(
      context.database,
      workspace,
      document.id,
      version.version,
    );
    if (retained.sha256 !== version.sha256) {
      throw conflict(
        "A saved quote version differs from its recorded fingerprint.",
      );
    }
  };
  await verifyRetainedVersion(reviewedVersion);
  if (latestVersion.version !== reviewedVersion.version)
    await verifyRetainedVersion(latestVersion);

  // Do not fetch or parse a user attachment until the connected buyer can
  // access the exact request, the quote and the signed review behind it.
  const pdf = await readAttachedPdf(input);
  const comparison = await compareQuotePdf(document, pdf);
  const { attachment, saved, reviewed, daysAfterDeadline, deliveryShiftDays } =
    comparison;
  const attached = attachment.terms;
  const previous = saved.terms;
  const meetsDeadline = daysAfterDeadline === 0;
  const oldDate = dateLabel(previous.deliveryDate);
  const newDate = dateLabel(attached.deliveryDate);
  const deadline = dateLabel(comparison.requiredDeliveryDate);
  const shift =
    deliveryShiftDays === 0
      ? "Unchanged"
      : `${days(Math.abs(deliveryShiftDays))} ${deliveryShiftDays > 0 ? "later" : "earlier"}`;
  const deadlineResult = meetsDeadline
    ? "Meets deadline"
    : `${days(daysAfterDeadline)} after deadline`;
  const matched = attachment.matchesSavedVersion;
  if (
    matched !== null &&
    matched !== latestVersion.version &&
    matched !== reviewedVersion.version
  ) {
    const pastVersion = document.versions.find(
      ({ version }) => version === matched,
    );
    if (!pastVersion)
      throw conflict(
        "The matching saved quote version could not be confirmed.",
      );
    await verifyRetainedVersion(pastVersion);
  }
  const provenance =
    matched === null
      ? "Buyer-supplied PDF. No saved quote version matches these bytes. Supplier submission is unconfirmed."
      : matched === reviewed.version
        ? `Buyer-supplied PDF. Exact byte match to the saved quote version ${matched} covered by the signed review.`
        : `Buyer-supplied PDF. Exact byte match to supplier-submitted version ${matched}.`;
  const signedReview =
    matched === reviewed.version
      ? `Covers saved quote version ${reviewed.version} and matches this attachment.`
      : `Covers saved quote version ${reviewed.version}. This attachment is outside the signed review.`;
  const gst = (value: boolean) => (value ? "Included" : "Excluded");
  const sameTotal =
    attached.amountMinor === previous.amountMinor &&
    attached.includesGst === previous.includesGst &&
    attached.includesFreight === previous.includesFreight;
  const draft = {
    subject: `Desk re-review request for ${purchase.number} and quote ${document.reference}`,
    body: [
      `Please review the attached PDF for quote ${document.reference} on draft purchase request ${purchase.number}.`,
      `${provenance} The PDF SHA-256 is ${attachment.sha256}.`,
      `The quoted delivery date is ${newDate} (${shift.toLowerCase()} compared with ${oldDate} in saved quote version ${saved.version}). The buyer's required date is ${deadline} (${deadlineResult.toLowerCase()}).`,
      `The stated delivered total is ${totalLabel(attached)}. Saved quote version ${saved.version} recorded ${totalLabel(previous)}.`,
      `The signed desk review ${signedReview.charAt(0).toLowerCase() + signedReview.slice(1)}`,
      matched === reviewed.version
        ? "Please confirm whether any further review is needed. Keep the purchase request in draft."
        : "Please confirm the supplier's delivery commitment and any conditions, then record a fresh review decision. Keep the purchase request in draft pending that decision.",
    ].join("\n\n"),
  };
  return {
    app: "agents" as const,
    kind,
    workspace: workspace.organizationName,
    title:
      kind === "quote-review-draft"
        ? "Desk re-review request"
        : "Compare supplier quote",
    status:
      kind === "quote-review-draft"
        ? ("Unsent draft" as const)
        : ("Compared" as const),
    subtitle: `${document.reference} · ${purchase.number}`,
    compareReference: quoteSelectionReference(
      input.reference,
      purchase.number,
      document.reference,
    ),
    facts: [
      { label: "Attached PDF", value: attachment.filename },
      { label: "Source", value: provenance },
      { label: "Attachment SHA-256", value: attachment.sha256 },
      {
        label: "Saved quote",
        value: `Compared with latest saved version ${saved.version}`,
      },
      {
        label: "Quoted delivery",
        value: `${newDate} · ${shift}`,
        previous: oldDate,
      },
      { label: "Buyer deadline", value: `${deadline} · ${deadlineResult}` },
      {
        label: "Delivered total",
        value: `${totalLabel(attached)}${sameTotal ? " · Unchanged" : ""}`,
        previous: totalLabel(previous),
      },
      {
        label: "GST",
        value: gst(attached.includesGst),
        previous: gst(previous.includesGst),
      },
      {
        label: "Freight",
        value: gst(attached.includesFreight),
        previous: gst(previous.includesFreight),
      },
      { label: "Signed desk review", value: signedReview },
    ],
    notice:
      kind === "quote-review-draft"
        ? "Draft prepared in this chat. The purchase request is still a draft."
        : "The purchase request is still a draft.",
    links: purchaseCardLinks(origin, purchase.id, document),
    draft,
    comparison,
  } satisfies z.infer<typeof comparisonCardSchema>;
}
