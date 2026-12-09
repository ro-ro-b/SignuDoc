import assert from "node:assert/strict";
import { test } from "node:test";

import { labelledQuoteTotal } from "../dual-contracts/quote-version.ts";
import { buildQuotePdf } from "../dual-tenant/quote-pdf.ts";
import {
  archivedQuoteIdentity,
  hasQuoteScope,
  includesPrintedQuoteReference,
  readQuoteSourcePages,
  standardPrintedQuoteReference,
} from "./source.ts";

test("job scope preserves the work and total of a workspace-generated quote", async () => {
  const quote = await buildQuotePdf({
    reference: "KE-2260",
    seller: "Kestrel Electrical",
    customer: "Beech Shop",
    items: [
      { description: "Replace and test four light fittings", amount: "1250" },
    ],
  });
  const pages = await readQuoteSourcePages(quote.pdf, "KE-2260");
  assert.ok(pages);
  assert.equal(pages[0].page, 1);
  assert.match(pages[0].text, /Replace and test four light fittings/);
  assert.equal(hasQuoteScope(pages), true);
  assert.equal(
    labelledQuoteTotal(pages[0].text.split("\n"), false),
    "A$1,250.00",
  );
  assert.equal(await readQuoteSourcePages(quote.pdf, "KE-9999"), null);
  assert.equal(
    hasQuoteScope([{ page: 1, text: "Quote KE-2260\nTotal A$1,250.00" }]),
    false,
  );
});

test("archive quote identity needs its verified document reference", () => {
  const pages = [
    { page: 1, text: "Quote QS-1048\nScope: Design work\nTotal A$1250" },
  ];
  assert.deepEqual(archivedQuoteIdentity("Quote QS-1048", pages), {
    recorded: true,
    quoteReference: "QS-1048",
  });
  assert.deepEqual(archivedQuoteIdentity("Quote QT-1025", pages), {
    recorded: false,
    quoteReference: null,
  });
  assert.deepEqual(archivedQuoteIdentity("Quote QS-1048", null), {
    recorded: false,
    quoteReference: null,
  });
  assert.deepEqual(
    archivedQuoteIdentity("Service certificate", [
      { page: 1, text: "Certificate of service completion" },
    ]),
    { recorded: true, quoteReference: null },
  );
});

test("a signed source can name its quote across a line break without matching other numbers", () => {
  const pages = [
    { page: 1, text: "Service update\nReference QS –\n1048\nNew amount" },
  ];
  assert.equal(includesPrintedQuoteReference(pages, "QS-1048"), true);
  assert.equal(includesPrintedQuoteReference(pages, "QS-104"), false);
  assert.equal(includesPrintedQuoteReference(pages, "QS-10480"), false);
  assert.equal(
    includesPrintedQuoteReference(
      [{ page: 1, text: "Reference: A.3(10)" }],
      "A.3(10)",
    ),
    true,
  );
  assert.equal(
    includesPrintedQuoteReference(
      [{ page: 1, text: "Reference: AQ310" }],
      "A.3(10)",
    ),
    false,
  );
});

test("retained and live quote identities share normalized all-page matching", () => {
  const wrapped = [
    { page: 1, text: "Service update\nReference QS –" },
    { page: 2, text: "1048\nNew amount" },
  ];
  assert.equal(includesPrintedQuoteReference(wrapped, "QS-1048"), true);
  assert.equal(standardPrintedQuoteReference("qs – 1048"), "QS-1048");
  assert.deepEqual(archivedQuoteIdentity("Service update", wrapped), {
    recorded: true,
    quoteReference: "QS-1048",
  });

  const multiple = [
    { page: 1, text: "Quote QT-1025" },
    { page: 2, text: "Work update covers QS —\n1048" },
  ];
  assert.equal(includesPrintedQuoteReference(multiple, "QS-1048"), true);
  assert.equal(includesPrintedQuoteReference(multiple, "QT-1025"), true);
  assert.deepEqual(archivedQuoteIdentity("Quote QT-1025", multiple), {
    recorded: false,
    quoteReference: null,
  });
  assert.equal(standardPrintedQuoteReference("OTHER-1025"), null);
});
