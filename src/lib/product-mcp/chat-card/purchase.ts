import { receiverPage } from "../../agent-outcomes/contracts.ts";
import { conflict } from "../../agent-outcomes/records.ts";
import { requireUsageContext } from "../../document-usage/access.ts";
import {
  quoteTerms,
  type BuyerDocument,
  type QuoteTerms,
} from "../../document-usage/contracts.ts";
import { buyerPurchaseByReference } from "../../document-usage/store.ts";
import { currentSignuDocApp } from "../../signudoc-app.ts";
import { signuDocAppLinks } from "../../signudoc-app-links.ts";
import type { WorkspaceAuthorize } from "../types.ts";

const deliveryDate = new Intl.DateTimeFormat("en-AU", {
  dateStyle: "long",
  timeZone: "UTC",
});
const deliveredAmount = new Intl.NumberFormat("en-GB", {
  style: "currency",
  currency: "AUD",
});
export function dateLabel(iso: string) {
  return deliveryDate.format(new Date(`${iso}T00:00:00Z`));
}
export function totalLabel(terms: QuoteTerms) {
  const gst = terms.includesGst ? "GST included" : "GST excluded";
  const freight = terms.includesFreight
    ? "freight included"
    : "freight excluded";
  return `${deliveredAmount.format(terms.amountMinor / 100)} · ${gst}, ${freight}`;
}

export async function buyerPurchaseCardData(
  authorize: WorkspaceAuthorize,
  reference: string,
) {
  const {
    context,
    presence: { workspace },
  } = await authorize("workspace:read");
  requireUsageContext(context, workspace.id, workspace.id);
  const purchase = await buyerPurchaseByReference(
    context.database,
    workspace,
    reference,
  );
  return { context, workspace, purchase };
}

export function purchaseCardLinks(
  origin: string,
  requestId: string,
  document?: BuyerDocument,
) {
  const agentsOrigin =
    currentSignuDocApp() === "agents" ? origin : signuDocAppLinks().agents;
  const links: { label: string; url: string }[] = [];
  if (agentsOrigin) {
    const desk = new URL(receiverPage, agentsOrigin);
    desk.searchParams.set("request", requestId);
    links.push({ label: "Open purchase request", url: desk.href });
  }
  if (agentsOrigin && document) {
    links.push(
      {
        label: "Open accepted comparison",
        url: new URL(
          `/agent-jobs/${encodeURIComponent(document.comparison.jobId)}`,
          agentsOrigin,
        ).href,
      },
      {
        label: "Open signed desk review",
        url: new URL(
          `/agent-jobs/${encodeURIComponent(document.review.jobId)}`,
          agentsOrigin,
        ).href,
      },
    );
  }
  return links;
}

export function quoteSelectionReference(
  reference: string,
  purchaseNumber: string,
  quoteReference: string,
) {
  return /^PUR-\d{1,19}$/i.test(reference) ? purchaseNumber : quoteReference;
}

export async function purchaseCard(
  authorize: WorkspaceAuthorize,
  reference: string,
  origin: string,
) {
  const { workspace, purchase } = await buyerPurchaseCardData(
    authorize,
    reference,
  );

  const card = {
    app: "agents" as const,
    workspace: workspace.organizationName,
    title: `Purchase request ${purchase.number}`,
    status: "Draft",
    links: purchaseCardLinks(
      origin,
      purchase.id,
      purchase.documents.length === 1 ? purchase.documents[0] : undefined,
    ),
  };
  if (!purchase.documents.length) {
    return {
      ...card,
      facts: [],
      notice:
        "No supplier quote is linked to this draft. Delivery and total changes are unconfirmed.",
    };
  }
  if (purchase.documents.length > 1) {
    return {
      ...card,
      facts: [
        {
          label: "Linked supplier quotes",
          value: String(purchase.documents.length),
        },
      ],
      notice:
        "Open the purchase request or use a specific quote reference to compare its versions.",
    };
  }

  const [document] = purchase.documents;
  const reviewed = document.versions.find(
    (version) => version.version === document.reviewedVersion,
  );
  const current = document.versions.at(-1);
  const originalTerms = quoteTerms.safeParse(reviewed?.terms);
  const currentTerms = quoteTerms.safeParse(current?.terms);
  if (!reviewed || !current || !originalTerms.success || !currentTerms.success)
    throw conflict("The linked quote versions could not be confirmed.");

  const revised = current.version !== reviewed.version;
  const original = originalTerms.data;
  const latest = currentTerms.data;
  const deliveryChanged = latest.deliveryDate !== original.deliveryDate;
  const late = latest.deliveryDate > document.requiredDeliveryDate;
  const totalUnchanged =
    latest.amountMinor === original.amountMinor &&
    latest.currency === original.currency &&
    latest.includesGst === original.includesGst &&
    latest.includesFreight === original.includesFreight;
  return {
    ...card,
    compareReference: quoteSelectionReference(
      reference,
      purchase.number,
      document.reference,
    ),
    subtitle: `${document.reference} · ${document.supplierName}`,
    facts: [
      {
        label: "Supplier quote",
        value: `Version ${current.version}`,
        ...(revised && { previous: `Version ${reviewed.version}` }),
      },
      {
        label: "Guaranteed delivery",
        value: dateLabel(latest.deliveryDate),
        ...(deliveryChanged && { previous: dateLabel(original.deliveryDate) }),
      },
      {
        label: "Buyer deadline",
        value: `${dateLabel(document.requiredDeliveryDate)} · ${late ? "Delivery falls after deadline" : "Delivery meets deadline"}`,
      },
      {
        label: "Delivered total",
        value: `${totalLabel(latest)}${revised && totalUnchanged ? " · Unchanged" : ""}`,
        ...(revised && !totalUnchanged && { previous: totalLabel(original) }),
      },
      {
        label: "Signed desk review",
        value: `Covers original quote version ${reviewed.version}`,
      },
    ],
    notice: revised
      ? `Quote version ${current.version} needs a fresh review.`
      : "The original quote is the only saved version.",
  };
}
