import assert from "node:assert/strict";
import { test } from "node:test";
import { ISSUANCE_MAX_FILE_BYTES } from "../../../../../public/verify/statement/file-limits.mjs";

import {
  automaticDocumentRecheck,
  documentApi,
  documentLabels,
  mergeDocumentHistory,
  prepareIssuerHeldFile,
  preparePdf,
  readDocumentIssue,
  readPendingDocument,
  snapshotIssuanceFile,
  submitDocument,
  type IssuedDocument,
  type PendingDocument,
} from "./document-input.ts";
import { getPurposeReview } from "./document-purpose.ts";

const reference = "SDOC-0123456789ABCDEF0123";
const requestId = "12345678-1234-4234-8234-123456789abc";
const pending: PendingDocument = {
  documentType: "certificate",
  requestId,
  status: "pending",
};
const issued: IssuedDocument = {
  requestId,
  documentType: pending.documentType,
  reference,
  downloadUrl: `${documentApi}/${reference}`,
  status: "issued",
};
const dualReferences = {
  objectId: "1".repeat(24),
  actionId: "2".repeat(24),
  templateId: "3".repeat(24),
  receiptFingerprint: "a".repeat(64),
};
const signal = new AbortController().signal;

test("binds a selected PDF to its exact bytes before submitting", async () => {
  const content = "%PDF-1.7\nA sample document";
  const file = new File([content], "sample.pdf");
  const prepared = await preparePdf(file);
  assert.ok(prepared.pdfBase64);
  assert.equal(atob(prepared.pdfBase64), content);
  assert.match(prepared.fileSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(
    (await preparePdf(new File([content + "!"], "sample.pdf"))).fileSha256,
    prepared.fileSha256,
  );
  await assert.rejects(
    () => preparePdf(new File(["text"], "file.pdf")),
    /valid PDF/,
  );
  await assert.rejects(
    () =>
      preparePdf(new File([new Uint8Array(2 * 1024 * 1024 + 1)], "file.pdf")),
    /2 MiB/,
  );
});

test("snapshots original image bytes and submits only their digest", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5f8AAAAASUVORK5CYII=",
    "base64",
  );
  const selected = new File([png], "approval.pdf", { type: "application/pdf" });
  const original = await snapshotIssuanceFile(selected, false);
  assert.equal(original.type, "image/png");
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), png);
  assert.equal(original.name, selected.name);
  await assert.rejects(snapshotIssuanceFile(selected, true), /valid PDF/);
  await assert.rejects(
    snapshotIssuanceFile(new File(["Not an image"], "invalid.png"), false),
    /valid PDF, PNG or JPEG/,
  );

  const source = await prepareIssuerHeldFile(original);
  const request = {
    ...pending,
    documentType: "artwork-approval",
    issuerHeld: true,
  } as const;
  const fetchIssue = (async (_url, options) => {
    assert.deepEqual(JSON.parse(String(options?.body)), {
      requestId,
      documentType: "artwork-approval",
      fileSha256: source.fileSha256,
    });
    return Response.json({
      ...request,
      ...source,
      reference,
      status: "issued",
    });
  }) as typeof fetch;
  const result = await submitDocument(request, signal, source, fetchIssue);
  assert.equal(result.state, "ready");
  assert.notEqual(
    (await prepareIssuerHeldFile(new File([png, "changed"], "approval.png")))
      .fileSha256,
    source.fileSha256,
  );
});

test("issuer-held originals use the verifier limit and legacy PDF uploads retain their cap", async () => {
  const imageBytes = new Uint8Array(ISSUANCE_MAX_FILE_BYTES);
  imageBytes.set([0xff, 0xd8, 0xff]);
  const image = new File([imageBytes], "camera-original.jpg");
  const original = await snapshotIssuanceFile(image, false);
  assert.equal(original.type, "image/jpeg");
  assert.equal(original.size, ISSUANCE_MAX_FILE_BYTES);
  assert.match(
    (await prepareIssuerHeldFile(original)).fileSha256,
    /^[a-f0-9]{64}$/,
  );

  const tooLarge = new File([image, "x"], "larger-original.jpg");
  await assert.rejects(snapshotIssuanceFile(tooLarge, false), /20 MiB/);
  await assert.rejects(prepareIssuerHeldFile(tooLarge), /20 MiB/);

  const legacyPdf = new File(
    ["%PDF-1.7", new Uint8Array(2 * 1024 * 1024)],
    "legacy.pdf",
  );
  await assert.rejects(snapshotIssuanceFile(legacyPdf, true), /2 MiB/);
  await assert.rejects(preparePdf(legacyPdf), /2 MiB/);
});

test("all eight issuance purposes remain usable in stored requests and history", () => {
  const purposes = [
    "student-transcript",
    "artwork-approval",
    "rental-condition",
    "construction-inspection",
    "image-licence",
    "insurance-claim",
    "product-recall",
    "art-certificate",
  ] as const;
  for (const documentType of purposes) {
    const record = {
      ...pending,
      documentType,
      reference,
      fileSha256: "a".repeat(64),
      issuerHeld: true,
    };
    assert.deepEqual(readPendingDocument(JSON.stringify(record)), record);
    assert.deepEqual(readDocumentIssue(record), record);
    assert.ok(documentLabels[documentType]);
    assert.ok(getPurposeReview(documentType));
  }
});

test("validates issuance and pending state without retaining uploaded bytes", () => {
  assert.deepEqual(readDocumentIssue(issued), issued);
  const dated = {
    ...issued,
    createdAt: "2026-11-30T06:00:00Z",
    issuedAt: "2026-11-30T06:00:02Z",
  };
  assert.deepEqual(readDocumentIssue(dated), dated);
  assert.deepEqual(
    readDocumentIssue({ ...issued, issuedAt: "invalid" }),
    issued,
  );
  const bankStatement = { ...issued, documentType: "bank-statement" };
  assert.deepEqual(readDocumentIssue(bankStatement), bankStatement);
  assert.equal(
    readDocumentIssue({
      ...bankStatement,
      reference: "WCD-0123456789ABCDEF0123",
    }),
    null,
  );
  for (const patch of [
    { documentType: "unsupported" },
    { downloadUrl: "//untrusted.example/file.pdf" },
    { reference: "WCD-0123456789ABCDEF0123" },
  ]) {
    assert.equal(readDocumentIssue({ ...issued, ...patch }), null);
  }
  const stored = {
    ...pending,
    reference: undefined,
    fileSha256: "a".repeat(64),
  };
  assert.deepEqual(
    readPendingDocument(
      JSON.stringify({ ...stored, pdfBase64: "secretbytes" }),
    ),
    stored,
  );
});

test("keeps complete Dual references only for issued documents", () => {
  assert.deepEqual(
    readDocumentIssue({
      ...issued,
      dualReferences: { ...dualReferences, url: "https://untrusted.example" },
    }),
    { ...issued, dualReferences },
  );
  assert.deepEqual(
    readDocumentIssue({ ...pending, reference, dualReferences }),
    { ...pending, reference },
  );
  for (const invalid of [
    { objectId: "../other" },
    { actionId: "A".repeat(24) },
    { templateId: undefined },
    { receiptFingerprint: "a".repeat(63) },
  ]) {
    assert.deepEqual(
      readDocumentIssue({
        ...issued,
        dualReferences: { ...dualReferences, ...invalid },
      }),
      issued,
    );
  }
});

test("shows the post-quantum signature label only for confirmed issued receipts", () => {
  const hybrid = { ...issued, postQuantumReceipt: true };
  assert.deepEqual(readDocumentIssue(hybrid), hybrid);
  assert.deepEqual(
    readDocumentIssue({ ...issued, postQuantumReceipt: "true" }),
    issued,
  );
  assert.deepEqual(
    readDocumentIssue({ ...pending, reference, postQuantumReceipt: true }),
    { ...pending, reference },
  );
});

test("a missing reservation can resend the original PDF using the same request ID", async () => {
  const sent: unknown[] = [];
  const responses = [
    new Response(null, { status: 404 }),
    Response.json({ ...pending, reference }, { status: 202 }),
    Response.json(issued, { status: 200 }),
  ];
  const fetchIssue: typeof fetch = async (path, options) => {
    assert.equal(path, documentApi);
    sent.push(JSON.parse(String(options?.body)));
    return responses.shift()!;
  };
  const pdfBase64 = "JVBERg==";
  assert.deepEqual(
    await submitDocument(pending, signal, undefined, fetchIssue),
    {
      state: "missing",
    },
  );
  assert.deepEqual(
    await submitDocument(pending, signal, pdfBase64, fetchIssue),
    {
      state: "ready",
      issue: { ...pending, reference },
    },
  );
  assert.deepEqual(
    await submitDocument(
      { ...pending, reference },
      signal,
      undefined,
      fetchIssue,
    ),
    { state: "ready", issue: issued },
  );
  assert.deepEqual(sent, [
    { requestId },
    { requestId, documentType: pending.documentType, pdfBase64 },
    { requestId },
  ]);
});

test("rejects a mismatched result after checking a reserved request", async () => {
  const results = [
    Response.json({ ...issued, documentType: "invoice" }),
    Response.json(issued, { status: 202 }),
  ];
  for (const result of results) {
    await assert.rejects(
      () =>
        submitDocument(
          { ...pending, reference },
          signal,
          undefined,
          async () => result,
        ),
      /Invalid document issuance response/,
    );
  }
});

test("adopts an explicitly resumed canonical request, preserving one history entry", async () => {
  const secondClient: PendingDocument = {
    ...pending,
    requestId: "00000000-0000-4000-8000-000000000000",
    documentType: "invoice",
    privateTitle: "An alternate title",
    fileSha256: "a".repeat(64),
  };
  const canonical = { ...pending, reference, privateTitle: "Original title" };
  const sent: unknown[] = [];
  const responses = [
    Response.json(
      { ...canonical, resumedFromRequestId: secondClient.requestId },
      { status: 202 },
    ),
    Response.json({ ...issued, privateTitle: canonical.privateTitle }),
  ];
  const fetchIssue: typeof fetch = async (_path, options) => {
    sent.push(JSON.parse(String(options?.body)));
    return responses.shift()!;
  };
  const pdfBase64 = "JVBERg==";
  const adopted = await submitDocument(
    secondClient,
    signal,
    pdfBase64,
    fetchIssue,
  );
  assert.deepEqual(adopted, { state: "ready", issue: canonical });
  const stored = { ...canonical, fileSha256: secondClient.fileSha256 };
  assert.deepEqual(mergeDocumentHistory([stored], [canonical]), [stored]);
  const checked = await submitDocument(stored, signal, undefined, fetchIssue);
  assert.deepEqual(checked, {
    state: "ready",
    issue: { ...issued, privateTitle: canonical.privateTitle },
  });
  assert.deepEqual(sent, [
    {
      requestId: secondClient.requestId,
      documentType: secondClient.documentType,
      privateTitle: secondClient.privateTitle,
      pdfBase64,
    },
    { requestId },
  ]);

  for (const [local, result] of [
    [secondClient, issued],
    [secondClient, { ...issued, resumedFromRequestId: requestId }],
    [
      { ...secondClient, reference: "SDOC-AAAAAAAAAAAAAAAAAAAA" },
      { ...issued, resumedFromRequestId: secondClient.requestId },
    ],
  ] as const) {
    await assert.rejects(
      submitDocument(local, signal, undefined, async () =>
        Response.json(result),
      ),
      /Invalid document issuance response/,
    );
  }
});

test("only a known reservation has a bounded automatic check budget", () => {
  const localOnly = { ...pending, fileSha256: "a".repeat(64) };
  assert.equal(automaticDocumentRecheck(localOnly, 0), undefined);
  const reserved = { ...pending, reference };
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((attempts) =>
      automaticDocumentRecheck(reserved, attempts),
    ),
    [2_000, 5_000, 10_000, undefined, undefined],
  );
});

test("keeps local-only pending requests and gives confirmed history precedence", () => {
  const earlier = { ...pending, fileSha256: "a".repeat(64) };
  const different = {
    ...pending,
    requestId: "00000000-0000-4000-8000-000000000000",
    fileSha256: "b".repeat(64),
  };
  const reserved = { ...pending, reference };
  assert.deepEqual(mergeDocumentHistory([earlier, different], [reserved]), [
    { ...reserved, fileSha256: earlier.fileSha256 },
    different,
  ]);
  assert.deepEqual(mergeDocumentHistory([earlier, different], [issued]), [
    issued,
    different,
  ]);
  assert.deepEqual(mergeDocumentHistory([issued, different], [reserved]), [
    issued,
    different,
  ]);
  assert.deepEqual(
    mergeDocumentHistory([issued, different], [{ ...issued, dualReferences }]),
    [{ ...issued, dualReferences }, different],
  );
});

test("a check sends only the same request ID and reports an access block", async () => {
  for (const [status, state] of [
    [401, "session-required"],
    [403, "access-denied"],
  ] as const) {
    const result = await submitDocument(
      { ...pending, reference },
      signal,
      undefined,
      async (_path, options) => {
        assert.deepEqual(JSON.parse(String(options?.body)), { requestId });
        return new Response(null, { status });
      },
    );
    assert.deepEqual(result, { state });
  }
});

test("points a held historical request to its existing verification reference", async () => {
  const message = `Another request already covers this PDF. Find ${reference} in Recent documents.`;
  assert.deepEqual(
    await submitDocument(pending, signal, undefined, async () =>
      Response.json(
        { code: "duplicate_document", error: message },
        { status: 409 },
      ),
    ),
    { state: "duplicate-document", message },
  );
});

test("keeps the private title attached to the authenticated issuance request", async () => {
  const privateTitle = "October payroll";
  const saved = {
    ...pending,
    privateTitle,
    fileSha256: "a".repeat(64),
  };
  const restored = readPendingDocument(JSON.stringify(saved));
  assert.ok(restored);
  assert.equal(restored.privateTitle, privateTitle);
  assert.equal(
    readDocumentIssue({ ...issued, privateTitle: "x".repeat(121) })
      ?.privateTitle,
    undefined,
  );
  const pdfBase64 = "JVBERg==";
  const fetchIssue: typeof fetch = async (path, options) => {
    assert.equal(path, documentApi);
    assert.deepEqual(JSON.parse(String(options?.body)), {
      requestId,
      documentType: pending.documentType,
      pdfBase64,
      privateTitle,
    });
    return Response.json({ ...issued, privateTitle, statusAvailable: true });
  };
  assert.deepEqual(
    await submitDocument(restored, signal, pdfBase64, fetchIssue),
    {
      state: "ready",
      issue: { ...issued, privateTitle, statusAvailable: true },
    },
  );
});

test("issuer-held issuance sends only the fingerprint and checks the returned custody and digest", async () => {
  const pdf = new File(["%PDF-1.7\nKeep this file here"], "private.pdf");
  const prepared = await prepareIssuerHeldFile(pdf);
  assert.deepEqual(Object.keys(prepared), ["fileSha256"]);
  const request: PendingDocument = {
    ...pending,
    issuerHeld: true,
    ...prepared,
  };
  const result = {
    requestId,
    documentType: request.documentType,
    reference,
    status: "issued",
    issuerHeld: true,
    fileSha256: prepared.fileSha256,
  };
  const fetchIssue: typeof fetch = async (path, options) => {
    assert.equal(path, documentApi);
    assert.deepEqual(JSON.parse(String(options?.body)), {
      requestId,
      documentType: request.documentType,
      fileSha256: prepared.fileSha256,
    });
    return Response.json(result);
  };
  const restored = readPendingDocument(JSON.stringify(request));
  assert.ok(restored);
  assert.equal(restored.issuerHeld, true);
  assert.deepEqual(
    await submitDocument(restored, signal, prepared, fetchIssue),
    {
      state: "ready",
      issue: result,
    },
  );
  assert.equal(
    readDocumentIssue({ ...result, downloadUrl: issued.downloadUrl }),
    null,
  );
  assert.equal(
    readDocumentIssue({ ...result, fileSha256: "not-a-digest" }),
    null,
  );
  await assert.rejects(
    () =>
      submitDocument(restored, signal, prepared, async () =>
        Response.json({ ...result, fileSha256: "0".repeat(64) }),
      ),
    /Invalid document issuance response/,
  );
});
