import assert from "node:assert/strict";
import { test } from "node:test";

import type { DbExecutor } from "../db/connection.ts";
import {
  labelledQuoteTotal,
  readPdfFirstPageLines,
} from "../dual-contracts/quote-version.ts";
import type { ApprovedJobQuoteEvidence } from "./evidence.ts";
import { signedInvoiceAmount, type JobBooking } from "./booking.ts";
import {
  readCurrentInternalInvoice,
  renderInternalInvoiceCsv,
  renderInternalInvoicePdf,
} from "./invoice.ts";

test("converts only supported invoice totals and preserves minor units exactly", () => {
  assert.deepEqual(signedInvoiceAmount("A$1,850"), {
    currency: "AUD",
    amount: "1850.00",
    amountMinor: "185000",
  });
  assert.deepEqual(signedInvoiceAmount("EUR 1,012.50"), {
    currency: "EUR",
    amount: "1012.50",
    amountMinor: "101250",
  });
  assert.equal(
    signedInvoiceAmount(`USD ${"9".repeat(38)}.01`)?.amountMinor,
    `${"9".repeat(38)}01`,
  );
  assert.equal(signedInvoiceAmount("GBP 0.00")?.amountMinor, "0");

  for (const invalid of [
    "€12,50",
    "€1.234,56",
    "€12,,500",
    "AUD1,850",
    "£,500",
    "CA$1,850.001",
    "$1,850",
    "A$1,850\n",
    `AUD ${"9".repeat(39)}.01`,
  ]) {
    assert.equal(signedInvoiceAmount(invalid), null, invalid);
  }
});

test("an invoice amount comes from one unambiguous approved total", () => {
  const total = labelledQuoteTotal(
    ["Total: A$1,250", "Revised total: A$1,850", "Deposit: A$600"],
    true,
    true,
  );
  assert.equal(total, "A$1,850");
  assert.equal(signedInvoiceAmount(total)?.amountMinor, "185000");
  assert.equal(
    labelledQuoteTotal(["Total: €12,50", "Grand total: €12.50"], false, true),
    null,
  );
  assert.equal(
    labelledQuoteTotal(
      ["Revised total: A$1,850", "New total: A$2,000"],
      true,
      true,
    ),
    null,
  );
});

const receipt = {
  businessRef: "SDT-ILLUSTRATIVE",
  organizationId: "org-test",
  ownerAddress: "owner-test",
  objectId: "object-test",
  templateId: "template-test",
  actionId: "action-test",
  sourceSha256: "a".repeat(64),
  finalSha256: "b".repeat(64),
  checkedAt: 2,
  completionReleasedAt: 1,
  signedPdfPath: "/signed",
  holderReceiptPath: null,
  verificationPath: "/verify",
};
const signedScope = {
  envelopeId: "signed-revision",
  revision: "Revision 2",
  businessRef: receipt.businessRef,
  pages: [
    {
      page: 1,
      text: "Revised total: A$1,850\nQuote note: the previous quote said no payment due.",
    },
  ],
};
const evidence: ApprovedJobQuoteEvidence = {
  status: "current_approved",
  requestedEnvelopeId: signedScope.envelopeId,
  rootEnvelopeId: "original",
  currentEnvelopeId: signedScope.envelopeId,
  reviewEnvelopeId: signedScope.envelopeId,
  quoteId: "QS-TEST",
  revision: signedScope.revision,
  total: "A$1,850",
  scope: [{ ...signedScope, receipt }],
  receipt,
  approvalFingerprint: "approval-test",
};
const booking: JobBooking = {
  id: "1",
  approvalEnvelopeId: signedScope.envelopeId,
  approvalFingerprint: evidence.approvalFingerprint,
  quoteId: evidence.quoteId,
  revision: evidence.revision,
  total: evidence.total,
  receipt,
  date: "2026-11-30",
  time: null,
  site: "Test site",
  assignee: "Test crew",
  bookedAt: 2,
  dispatchedAt: null,
  dispatchCheckedAt: null,
  invoiceRaisedAt: 3,
  invoiceId: "invoice-test",
  invoiceTest: false,
  invoiceCheckedAt: 3,
};

function storedInvoice(overrides: Record<string, unknown> = {}): DbExecutor {
  return {
    query: async () => ({
      rows: [
        {
          id: booking.invoiceId,
          network: "mainnet",
          currency: "AUD",
          amountMinor: "185000",
          signedScope: [signedScope],
          paymentDue: null,
          ...overrides,
        },
      ],
    }),
  } as unknown as DbExecutor;
}

test("Mainnet exports leave payment unassessed even when old records or text imply a status", async () => {
  for (const paymentDue of [null, false, true]) {
    const invoice = await readCurrentInternalInvoice(
      storedInvoice({ paymentDue }),
      evidence,
      booking,
    );
    assert.equal(invoice.paymentDue, null);
    assert.match(
      renderInternalInvoiceCsv(invoice),
      /INTERNAL_RAISED,invoice-test,,QS-TEST/,
    );
  }
  const invoice = await readCurrentInternalInvoice(
    storedInvoice(),
    evidence,
    booking,
  );
  const pdf = await readPdfFirstPageLines(
    await renderInternalInvoicePdf(invoice),
  );
  assert.ok(pdf.includes("Payment terms: Refer to the signed agreement."));
});

test("Sandbox invoices retain no payment due and round-trip the signed amount", async () => {
  const sandboxBooking = { ...booking, invoiceTest: true };
  const invoice = await readCurrentInternalInvoice(
    storedInvoice({ network: "sandbox", paymentDue: false }),
    evidence,
    sandboxBooking,
  );
  assert.equal(invoice.paymentDue, false);
  assert.equal(invoice.amount, "1850.00");
  assert.match(
    renderInternalInvoiceCsv(invoice),
    /SANDBOX_TEST_NO_PAYMENT_DUE,invoice-test,NO,QS-TEST/,
  );
  const pdf = await readPdfFirstPageLines(
    await renderInternalInvoicePdf(invoice),
  );
  assert.ok(
    pdf.some((line) => line.includes("Sandbox test invoice · No payment due")),
  );
  await assert.rejects(
    readCurrentInternalInvoice(
      storedInvoice({ network: "sandbox", paymentDue: null }),
      evidence,
      sandboxBooking,
    ),
    /could not be confirmed/,
  );
});

test("a previously raised invoice with a different amount or scope cannot be exported", async () => {
  for (const overrides of [{ amountMinor: "125000" }, { signedScope: [] }]) {
    await assert.rejects(
      readCurrentInternalInvoice(storedInvoice(overrides), evidence, booking),
      /could not be confirmed/,
    );
  }
});
