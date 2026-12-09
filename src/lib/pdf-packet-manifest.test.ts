import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildPdfPacketAuditMetadata,
  cleanPacketText,
  describePdfPacketEvidence,
  describePdfPacketForTimeline,
  PdfPacketManifestError,
  readPdfPacketAuditMetadata,
  resolvePdfPacketManifest,
  type PdfPacketManifestInput,
} from "./pdf-packet-manifest.ts";
import { MAX_PACKET_DOCUMENTS } from "./types/domain.ts";

const SHA = "a".repeat(64);

function manifest(
  documents: PdfPacketManifestInput["documents"],
): PdfPacketManifestInput {
  return { documents, version: 1 };
}

const agreementAndAppendix = manifest([
  {
    filename: "msa-2026.pdf",
    name: "Agreement",
    pages: "1-3",
    sha256: SHA,
    sourcePageCount: 3,
  },
  {
    filename: "appendix.pdf",
    name: "Appendix A",
    pages: "2, 1",
    sha256: null,
    sourcePageCount: 4,
  },
]);

test("the server works out where each document sits from the pages chosen", () => {
  const packet = resolvePdfPacketManifest(agreementAndAppendix, 5);

  assert.deepEqual(
    packet.documents.map((document) => ({
      first: document.firstPage,
      last: document.lastPage,
      name: document.name,
      pages: document.pages,
    })),
    [
      { first: 1, last: 3, name: "Agreement", pages: "1-3" },
      { first: 4, last: 5, name: "Appendix A", pages: "2-1" },
    ],
  );
});

test("a description that does not add up to the PDF received is refused", () => {
  for (const [input, pageCount] of [
    [agreementAndAppendix, 6],
    [agreementAndAppendix, 4],
    [manifest([{ ...agreementAndAppendix.documents[0]!, pages: "1-4" }]), 4],
    [manifest([]), 1],
    [{ documents: agreementAndAppendix.documents, version: 2 }, 5],
    [
      manifest(
        Array.from({ length: MAX_PACKET_DOCUMENTS + 1 }, () => ({
          ...agreementAndAppendix.documents[0]!,
          pages: "1",
        })),
      ),
      MAX_PACKET_DOCUMENTS + 1,
    ],
    ["not json", 1],
    [null, 1],
  ] as const) {
    assert.throws(
      () => resolvePdfPacketManifest(input, pageCount),
      PdfPacketManifestError,
    );
  }
});

test("names from the browser lose control and direction characters", () => {
  assert.equal(cleanPacketText(" Appendix\u0000 A\u202e \n"), "Appendix A");

  const packet = resolvePdfPacketManifest(
    manifest([
      {
        filename: "evil\u202efdp.exe",
        name: "\u2066Rates\u2069",
        pages: "1",
        sha256: null,
        sourcePageCount: 1,
      },
    ]),
    1,
  );

  assert.equal(packet.documents[0]?.name, "Rates");
  assert.equal(packet.documents[0]?.filename, "evil fdp.exe");

  // A name that is nothing but such characters is no name at all.
  assert.throws(
    () =>
      resolvePdfPacketManifest(
        manifest([
          {
            filename: "a.pdf",
            name: "\u202e\u0000",
            pages: "1",
            sha256: null,
            sourcePageCount: 1,
          },
        ]),
        1,
      ),
    PdfPacketManifestError,
  );
});

test("what is recorded reads back for the timeline and the certificate", () => {
  const recorded = buildPdfPacketAuditMetadata(
    resolvePdfPacketManifest(agreementAndAppendix, 5),
  );
  // Stored as JSON in the audit trail.
  const packet = readPdfPacketAuditMetadata(
    JSON.parse(JSON.stringify({ packet: recorded })) as Record<string, unknown>,
  );

  assert.ok(packet);
  assert.equal(
    describePdfPacketForTimeline(packet),
    "Envelope created from 2 PDFs combined into one document: Agreement (pages 1–3), Appendix A (pages 4–5)",
  );
  assert.deepEqual(describePdfPacketEvidence(packet), [
    "combined in the sender's browser from 2 PDFs into the one source PDF above (5 pages); every signer saw every page",
    `1. Agreement: pages 1–3, from msa-2026.pdf (all 3 pages; file SHA-256 ${SHA} as reported by the browser)`,
    "2. Appendix A: pages 4–5, from appendix.pdf (pages 2-1 of 4)",
  ]);
});

test("an event without a packet, or with a damaged one, shows nothing extra", () => {
  assert.equal(readPdfPacketAuditMetadata(null), null);
  assert.equal(readPdfPacketAuditMetadata({}), null);
  assert.equal(readPdfPacketAuditMetadata({ packet: "x" }), null);
  assert.equal(
    readPdfPacketAuditMetadata({ packet: { documents: [{}], pageCount: 2 } }),
    null,
  );
  assert.equal(
    readPdfPacketAuditMetadata({ packet: { documents: [], pageCount: 2 } }),
    null,
  );
});
