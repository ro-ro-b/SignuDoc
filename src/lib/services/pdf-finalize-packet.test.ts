import assert from "node:assert/strict";
import test from "node:test";

import { PDFDocument } from "pdf-lib";

import {
  buildPdfPacketAuditMetadata,
  resolvePdfPacketManifest,
} from "../pdf-packet-manifest.ts";
import type { AuditEventRecord, EnvelopeRecord } from "../schemas/envelope.ts";
import type { SignerRecord } from "../schemas/signer.ts";
import { renderEnvelopeCertificatePdf } from "./pdf-finalize.ts";

// An envelope made from several PDFs combined in the sender's browser: the
// certificate says so under the "created" event, for every reader of it.

async function extractText(pdfBytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const parts: string[] = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();

    parts.push(
      content.items.map((item: { str?: string }) => item.str ?? "").join(" "),
    );
  }

  await document.destroy();

  return parts.join("\n").replace(/\s+/g, " ");
}

const saveUnsealed = (pdfDocument: PDFDocument) => pdfDocument.save();
const now = 1_800_000_000;
const SHA = "b".repeat(64);

const envelope: EnvelopeRecord = {
  completedAt: now,
  createdAt: now - 500,
  declinedAt: null,
  evidenceKey: null,
  id: "envelope-packet",
  pageCount: 5,
  sentAt: now - 400,
  signedPdfKey: null,
  sourcePdfFilename: "Agreement + Appendix Ł.pdf",
  sourcePdfHash: "c".repeat(64),
  sourcePdfKey: "source.pdf",
  sourcePdfSizeBytes: 1234,
  status: "completed",
  title: "Services agreement",
  updatedAt: now,
  userId: "user-1",
  voidedAt: null,
};
const signers: SignerRecord[] = [
  {
    createdAt: now - 500,
    email: "riley@example.com",
    id: "signer-1",
    name: "Riley Recipient",
    signedAt: now - 100,
    signOrder: 1,
    status: "signed",
    updatedAt: now - 100,
  },
];

function createdEvent(metadata: Record<string, unknown> | null) {
  return {
    actorEmail: null,
    actorType: "sender",
    createdAt: now - 500,
    envelopeId: envelope.id,
    event: "created",
    id: "event-created",
    ipAddress: null,
    metadata,
    userAgent: null,
  } satisfies AuditEventRecord;
}

test("the certificate lists the documents a combined PDF was made from", async () => {
  const packet = buildPdfPacketAuditMetadata(
    resolvePdfPacketManifest(
      {
        documents: [
          {
            filename: "msa.pdf",
            name: "Agreement",
            pages: "1-3",
            sha256: SHA,
            sourcePageCount: 3,
          },
          {
            filename: "stawki.pdf",
            name: "Appendix Ł — rates",
            pages: "4, 1",
            sha256: null,
            sourcePageCount: 4,
          },
        ],
        version: 1,
      },
      5,
    ),
  );

  for (const redactForRecipients of [false, true]) {
    const text = await extractText(
      await renderEnvelopeCertificatePdf(
        {
          auditEvents: [createdEvent({ packet })],
          envelope,
          redactForRecipients,
          signers,
        },
        { seal: saveUnsealed },
      ),
    );

    assert.ok(
      text.includes(
        "combined in the sender's browser from 2 PDFs into the one source PDF above (5 pages); every signer saw every page",
      ),
      text,
    );
    assert.ok(text.includes("1. Agreement: pages 1–3, from msa.pdf"));
    assert.ok(text.includes(SHA));
    assert.ok(
      text.includes(
        "2. Appendix Ł — rates: pages 4–5, from stawki.pdf (pages 4, 1 of 4)",
      ),
    );
  }
});

test("an envelope from one ordinary upload gets no such lines", async () => {
  const text = await extractText(
    await renderEnvelopeCertificatePdf(
      { auditEvents: [createdEvent(null)], envelope, signers },
      { seal: saveUnsealed },
    ),
  );

  assert.ok(!text.includes("combined in the sender's browser"));
});
