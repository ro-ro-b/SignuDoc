import assert from "node:assert/strict";
import test from "node:test";

import {
  parseDocuSignTemplate,
  reviewDocuSignTemplate,
  type DocuSignTabResolution,
} from "./model.ts";

const pages = [
  { widthPt: 600, heightPt: 800 },
  { widthPt: 400, heightPt: 800 },
];
const rectangle = {
  documentId: "9",
  pageNumber: "1",
  xPosition: "60",
  yPosition: "80",
  width: "120",
  height: "32",
};
const doc = {
  documentId: "9",
  name: "Terms.pdf",
  fileExtension: "pdf",
  pages: "2",
};
const place = {
  action: "place",
  page: 2,
  x: 0.2,
  y: 0.5,
  width: 0.15,
  height: 0.025,
} as const;
const signer = (
  recipientId: string,
  roleName: string,
  routingOrder: number,
  extraTabs = {},
) => ({
  recipientId,
  roleName,
  routingOrder: String(routingOrder),
  tabs: { signHereTabs: [{ ...rectangle, recipientId }], ...extraTabs },
});
const parse = (overrides: Record<string, unknown> = {}) =>
  parseDocuSignTemplate(
    JSON.stringify({
      name: "Supplier terms",
      documents: [doc],
      recipients: { signers: [signer("1", "Buyer", 1)] },
      ...overrides,
    }),
  );

test("preserves roles, mixed routing groups, and fixed PDF positions for nested exports", () => {
  const imported = parseDocuSignTemplate(
    JSON.stringify({
      envelopeTemplate: {
        envelopeTemplateDefinition: {
          name: "Services NDA",
          templateId: "test",
          pageCount: 2,
        },
        envelope: {
          documents: [doc],
          recipients: {
            signers: [
              signer("53", "Manager", 9),
              signer("31", "Buyer", 3),
              signer("32", "Supplier", 3),
            ],
          },
        },
      },
    }),
  );
  assert.equal(imported.name, "Services NDA");
  assert.deepEqual(
    imported.roles.map((role) => role.id),
    ["31", "32", "53"],
  );
  assert.deepEqual(
    imported.roles.map((role) => role.routingOrder),
    [3, 3, 9],
  );
  assert.equal(imported.routing, "mixed:1,1,2");
  const reviewed = reviewDocuSignTemplate(imported, pages);
  assert.equal(reviewed.ready, true);
  assert.deepEqual(reviewed.fields[0], {
    signerId: "53",
    type: "signature",
    label: "Signature",
    page: 1,
    x: 0.1,
    y: 101 / 800,
    width: 0.2,
    height: 0.04,
    required: true,
  });
});

test("handles ordered and parallel flat exports and requires unambiguous order", () => {
  const one = signer("1", "Buyer", 1);
  const two = signer("2", "Seller", 2);
  assert.equal(
    parse({ recipients: { signers: [two, one] } }).routing,
    "ordered",
  );
  assert.equal(
    parse({ recipients: { signers: [{ ...two, routingOrder: "1" }, one] } })
      .routing,
    "parallel",
  );
  assert.throws(
    () =>
      parse({
        recipients: { signers: [{ ...two, routingOrder: undefined }, one] },
      }),
    /signing order/,
  );
  assert.throws(
    () =>
      parse({ recipients: { signers: [two, { ...one, roleName: "seller" }] } }),
    /unique/,
  );
});

test("handles embedded PDF base64 and metadata-only exports without following a URI", () => {
  // Placeholder header is only enough for base64 normalization. The PDF loader checks the actual file.
  const base64 = btoa("%PDF-1.7\n");
  const inline = parse({ documents: [{ ...doc, documentBase64: base64 }] });
  assert.equal(inline.document.base64, base64);
  assert.equal(
    parse({ documents: [{ ...doc, uri: "https://example.invalid/" }] }).document
      .base64,
    undefined,
  );
  assert.throws(
    () => parse({ documents: [{ ...doc, documentBase64: btoa("not a PDF") }] }),
    /embedded PDF/,
  );
  assert.throws(
    () => parse({ documents: [{ ...doc, documentBase64: "AA=A" }] }),
    /embedded PDF/,
  );
  assert.throws(() => parse({ documents: [doc, doc] }), /exactly one PDF/);
});

test("repairs a single manual anchor and explicitly excludes optional text", () => {
  const imported = parse({
    recipients: {
      signers: [
        signer("1", "Buyer", 1, {
          initialHereTabs: [
            {
              documentId: "9",
              tabLabel: "Initial Clause 4",
              anchorString: "[initial]",
              optional: "false",
            },
          ],
          textTabs: [{ ...rectangle, tabLabel: "Comment", required: "false" }],
        }),
      ],
    },
  });
  assert.equal(
    reviewDocuSignTemplate(imported, pages).issues[0]?.code,
    "anchor",
  );
  const resolutions = {
    "tab-2": { ...place, type: "initials" },
    "tab-3": {
      action: "exclude",
      reason: "The optional comment is collected separately.",
    },
  } as const satisfies Record<string, DocuSignTabResolution>;
  const reviewed = reviewDocuSignTemplate(imported, pages, resolutions);
  assert.equal(reviewed.ready, true);
  assert.deepEqual(reviewed.fields[1], {
    signerId: "1",
    type: "initials",
    label: "Initial Clause 4",
    required: true,
    page: 2,
    x: 0.2,
    y: 0.5,
    width: 0.15,
    height: 0.025,
  });
  assert.equal(reviewed.tabs[2]?.excludedReason, resolutions["tab-3"].reason);
  assert.equal(
    reviewDocuSignTemplate(imported, pages, {
      ...resolutions,
      "tab-2": { ...place, type: "text" },
    }).ready,
    false,
  );
  assert.equal(
    reviewDocuSignTemplate(imported, pages, {
      ...resolutions,
      "tab-1": resolutions["tab-3"],
    }).ready,
    false,
  );
});

test("requires placement for missing, scaled, invalid, and off-page positions", () => {
  const imported = parse({
    recipients: {
      signers: [
        signer("1", "Buyer", 1, {
          signHereTabs: [
            { ...rectangle, width: undefined },
            { ...rectangle, scaleValue: "0.8461539" },
            { ...rectangle, pageNumber: "-1" },
            { ...rectangle, xPosition: "590" },
            { ...rectangle, pageNumber: "3" },
          ],
        }),
      ],
    },
  });
  const reviewed = reviewDocuSignTemplate(imported, pages);
  assert.deepEqual(
    reviewed.tabs.map((tab) => tab.issues[0]?.code),
    [
      "missing_position",
      "field_scale",
      "invalid_position",
      "outside_pdf",
      "missing_page",
    ],
  );
  assert.equal(reviewed.ready, false);
  assert.equal(
    reviewDocuSignTemplate(
      imported,
      pages,
      Object.fromEntries(
        imported.tabs.map(({ id }) => [id, { ...place, x: 1 }]),
      ),
    ).ready,
    false,
  );
  assert.equal(
    reviewDocuSignTemplate(
      imported,
      pages,
      Object.fromEntries(imported.tabs.map(({ id }) => [id, place])),
    ).ready,
    true,
  );
  assert.equal(
    reviewDocuSignTemplate(parse(), pages.slice(0, 1)).issues[0]?.code,
    "page_count_mismatch",
  );
  assert.equal(
    reviewDocuSignTemplate(parse(), [{ ...pages[0], rotation: 90 }, pages[1]])
      .issues[0]?.code,
    "unsupported_page_geometry",
  );
});

test("blocks security, delivery, routing, group, and validation rules", () => {
  const imported = parse({
    enforceSignerVisibility: "true",
    workflow: { workflowSteps: [{ action: "pause_before" }] },
    recipients: {
      carbonCopies: [{ roleName: "Observer", routingOrder: "2" }],
      signers: [
        {
          ...signer("1", "Buyer", 1, {
            textTabs: [
              {
                ...rectangle,
                required: "false",
                conditionalParentLabel: "Company",
              },
              { ...rectangle, required: "false", validationPattern: "^.*$" },
            ],
            dateTabs: [{ ...rectangle, required: "true" }],
            checkboxTabs: [
              { ...rectangle, required: "false", group: "choices" },
            ],
          }),
          identityVerification: { workflowId: "testing" },
          accessCode: "example",
        },
      ],
    },
  });
  assert.deepEqual(
    imported.issues.map((issue) => issue.code),
    [
      "unsupported_setting",
      "unsupported_setting",
      "unsupported_recipient",
      "unsupported_setting",
      "unsupported_setting",
    ],
  );
  const reviewed = reviewDocuSignTemplate(imported, pages);
  assert.equal(reviewed.ready, false);
  assert.equal(
    reviewed.tabs
      .slice(1)
      .every(({ canPlace, canExclude }) => !canPlace && !canExclude),
    true,
  );
  assert.doesNotMatch(JSON.stringify(imported), /"workflowId"|"example"/);
});

test("prevents cross-document, cross-role and unknown-field decisions", () => {
  const imported = parse({
    recipients: {
      signers: [
        signer("1", "Buyer", 1, {
          signHereTabs: [
            { ...rectangle, documentId: "8" },
            { ...rectangle, recipientId: "2" },
          ],
        }),
      ],
    },
  });
  const reviewed = reviewDocuSignTemplate(imported, pages, {
    "tab-1": place,
    "tab-2": place,
    "tab-outside": place,
  });
  assert.equal(reviewed.ready, false);
  assert.equal(reviewed.fields.length, 0);
  assert.equal(reviewed.issues[0]?.code, "unknown_tab");
  assert.ok(reviewed.issues.some(({ code }) => code === "wrong_owner"));
});

test("does not infer unsupported features from false and empty vendor defaults", () => {
  // Shape observed in the official DocuSign eSignature sample template library.
  const imported = parse({
    allowMarkup: "false",
    disableResponsiveDocument: "true",
    envelopeIdStamping: "true",
    signingLocation: "Online",
    notification: { reminders: { reminderEnabled: "true" } },
    recipients: {
      recipientCount: "1",
      carbonCopies: [],
      signers: [
        {
          ...signer("1", "Buyer", 1, {
            signHereTabs: [
              {
                ...rectangle,
                width: undefined,
                height: undefined,
                optional: "false",
                scaleValue: "1",
                tabType: "signhere",
                stampType: "signature",
                templateLocked: "false",
                templateRequired: "false",
              },
            ],
          }),
          name: "Private name",
          email: "private@example.invalid",
          accessCode: "",
          requireIdLookup: "false",
          signInEachLocation: "false",
        },
      ],
    },
  });
  assert.equal(imported.issues.length, 0);
  assert.deepEqual(
    imported.tabs.map(({ issue }) => issue?.code),
    ["missing_position"],
  );
  assert.equal(imported.notices.length, 2);
  assert.doesNotMatch(
    JSON.stringify(imported),
    /Private name|private@example.invalid/,
  );
  assert.equal(
    reviewDocuSignTemplate(imported, pages, { "tab-1": place }).ready,
    true,
  );
});
