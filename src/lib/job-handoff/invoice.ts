import { CSV_BYTE_ORDER_MARK, csvLine } from "../csv.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { renderTermsPdf } from "../negotiations/pdf.ts";
import { requireCurrentInvoice, type JobBooking } from "./booking.ts";
import type { ApprovedJobQuoteEvidence } from "./evidence.ts";
import type { DbExecutor } from "../db/connection.ts";

type InternalInvoice = {
  billTo: string | null;
  provider: string | null;
  booking: JobBooking & { invoiceId: string; invoiceRaisedAt: number };
  evidence: ApprovedJobQuoteEvidence;
  currency: string;
  amount: string;
  paymentDue: false | null;
};

function recordedParty(
  lines: string[],
  labels: string,
  allowStandalone: boolean,
): string | null | undefined {
  const inline = new RegExp(`^(?:${labels})\\s*:\\s*(.*)$`, "i");
  const standalone = new RegExp(`^(?:${labels})\\s*$`, "i");
  const matches = new Set<string>();
  let labelled = false;
  for (const [i, line] of lines.entries()) {
    const match = inline.exec(line);
    if (!match && (!allowStandalone || !standalone.test(line))) continue;
    labelled = true;
    const value = match?.[1]?.trim() || (allowStandalone ? lines[i + 1] : "");
    if (
      value &&
      value.length <= 240 &&
      !/^(?:description|total|scope|signature|prepared for)\b/i.test(value)
    )
      matches.add(value);
  }
  if (!labelled) return undefined;
  return matches.size === 1 ? [...matches][0] : null;
}

function billingParties(evidence: ApprovedJobQuoteEvidence) {
  // An explicit field in the newest version takes priority, including a
  // field that is ambiguous and needs a human to resolve it.
  const newestFirst = evidence.scope
    .toReversed()
    .map(({ pages }) => pages.flatMap(({ text }) => text.split("\n")));
  const billTo = newestFirst
    .map((lines) => recordedParty(lines, "bill to|billed to", true))
    .find((value) => value !== undefined);
  const provider = newestFirst
    .map((lines) => recordedParty(lines, "provider|supplier|seller", false))
    .find((value) => value !== undefined);

  const cover = evidence.scope[0]?.pages[0]?.text.split("\n") ?? [];
  const heading = cover.findIndex((line) => /^prepared for\s*:?$/i.test(line));
  const customer = recordedParty(cover, "prepared for", true);
  const referencePosition = cover.findIndex(
    (line) => line.toUpperCase() === evidence.quoteId,
  );
  let printSeller: string | null = null;
  // Recognise the workspace quote template's provider heading.
  if (
    customer &&
    referencePosition > 0 &&
    referencePosition < heading &&
    cover[heading - 1] === "Quote" &&
    cover.some((line) => line === "Description Amount (AUD)")
  ) {
    printSeller = cover.slice(0, referencePosition).join(" ");
  } else if (
    customer &&
    heading > 0 &&
    cover[heading - 1] === "Service quote" &&
    cover[0]?.toUpperCase().endsWith(` ${evidence.quoteId}`)
  ) {
    printSeller = cover[0].slice(0, -evidence.quoteId.length).trim() || null;
  }
  return {
    billTo: billTo === undefined ? (customer ?? null) : billTo,
    provider: provider === undefined ? printSeller : provider,
  };
}

export async function readCurrentInternalInvoice(
  tx: DbExecutor,
  evidence: ApprovedJobQuoteEvidence,
  booking: JobBooking | null,
): Promise<InternalInvoice> {
  if (!booking?.invoiceId || booking.invoiceRaisedAt === null) {
    throw new TenantError(
      "not_ready",
      "Raise the invoice for the current approved booking before downloading it.",
      409,
    );
  }
  return {
    booking: {
      ...booking,
      invoiceId: booking.invoiceId,
      invoiceRaisedAt: booking.invoiceRaisedAt,
    },
    evidence,
    ...billingParties(evidence),
    ...(await requireCurrentInvoice(tx, booking, evidence)),
  };
}

const utcDateTime = (at: number) => new Date(at).toISOString();

export function renderInternalInvoicePdf({
  billTo,
  provider,
  booking,
  evidence,
  paymentDue,
}: InternalInvoice) {
  const { receipt } = evidence;
  return renderTermsPdf({
    title: `Internal invoice · ${evidence.quoteId}`,
    footer: `Internal invoice · ${evidence.quoteId} · ${receipt.businessRef}`,
    clauses: [
      {
        title: booking.invoiceTest
          ? "Sandbox test invoice · No payment due"
          : "Internal billing record",
        text: `Bill to: ${billTo ?? "Confirm billing party"}\nProvider: ${provider ?? "Confirm provider"}\nInvoice ID: ${booking.invoiceId}\nRaised: ${utcDateTime(booking.invoiceRaisedAt)}${paymentDue === null ? "\nPayment terms: Refer to the signed agreement." : ""}`,
      },
      {
        title: `Approved quote basis · ${evidence.total}`,
        text: [
          `Quote: ${evidence.quoteId} · ${evidence.revision}`,
          `Approval reference: ${receipt.businessRef}`,
          `Approval checked: ${utcDateTime(receipt.checkedAt)}`,
          `Invoice approved basis checked: ${utcDateTime(booking.invoiceCheckedAt!)}`,
          `Dual organization: ${receipt.organizationId}`,
          `Dual template: ${receipt.templateId}`,
          `Dual object: ${receipt.objectId}`,
          `Completing action: ${receipt.actionId}`,
          `Source PDF SHA-256: ${receipt.sourceSha256}`,
          `Signed PDF SHA-256: ${receipt.finalSha256}`,
        ].join("\n"),
      },
      {
        title: "Booking",
        text: [
          `Visit: ${booking.date}${booking.time ? ` at ${booking.time} local time` : ""}`,
          `Site: ${booking.site}`,
          `Crew or assignee: ${booking.assignee}`,
          `Booked: ${utcDateTime(booking.bookedAt)}`,
        ].join("\n"),
      },
      ...evidence.scope.map(({ revision, businessRef, pages }) => ({
        title: `Approved source · ${revision} · ${businessRef}`,
        text: pages
          .map(({ page, text }) => `Page ${page}\n${text}`)
          .join("\n\n"),
      })),
    ],
  });
}

export function renderInternalInvoiceCsv({
  billTo,
  provider,
  booking,
  evidence,
  currency,
  amount,
  paymentDue,
}: InternalInvoice) {
  const { receipt } = evidence;
  const scope = evidence.scope
    .flatMap(({ businessRef, pages }) =>
      pages.map(({ page, text }) => `${businessRef} p.${page}\n${text}`),
    )
    .join("\n\n");
  return (
    CSV_BYTE_ORDER_MARK +
    csvLine([
      "status",
      "invoice_id",
      "payment_due",
      "quote_reference",
      "revision",
      "bill_to",
      "provider",
      "currency",
      "approved_quote_amount",
      "visit_date",
      "visit_time_local",
      "site",
      "assignee",
      "invoice_raised_at_utc",
      "approval_checked_at_utc",
      "approval_reference",
      "dual_object_id",
      "dual_completion_action_id",
      "quote_source_sha256",
      "signed_pdf_sha256",
      "approved_source_scope",
    ]) +
    csvLine([
      booking.invoiceTest ? "SANDBOX_TEST_NO_PAYMENT_DUE" : "INTERNAL_RAISED",
      booking.invoiceId,
      paymentDue === null ? "" : "NO",
      evidence.quoteId,
      evidence.revision,
      billTo,
      provider,
      currency,
      amount,
      booking.date,
      booking.time,
      booking.site,
      booking.assignee,
      utcDateTime(booking.invoiceRaisedAt),
      utcDateTime(receipt.checkedAt),
      receipt.businessRef,
      receipt.objectId,
      receipt.actionId,
      receipt.sourceSha256,
      receipt.finalSha256,
      scope,
    ])
  );
}
