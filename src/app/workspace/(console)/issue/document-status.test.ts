import assert from "node:assert/strict";
import { test } from "node:test";

import { documentApi, documentVerificationPath } from "./document-input.ts";
import {
  changeDocumentStatus,
  fetchDocumentStatus,
  readStatusChange,
  type StatusChange,
} from "./document-status.ts";

const reference = "SDOC-0123456789ABCDEF0123";
const replacementReference = "SDOC-0123456789ABCDEF0124";
const requestId = "12345678-1234-4234-8234-123456789abc";
const change: StatusChange = {
  requestId,
  action: "replace",
  replacementReference,
};
const signal = new AbortController().signal;

test("a saved status change reuses the exact request and replacement after a pending response", async () => {
  const resolved = {
    status: "replaced",
    replacementReference,
    effectiveAt: "2026-11-30T06:00:00Z",
  };
  const results = [
    Response.json(
      {
        reference,
        status: "pending",
        documentStatus: { status: "unavailable" },
      },
      { status: 202 },
    ),
    Response.json({ reference, status: "completed", documentStatus: resolved }),
  ];
  const sent: unknown[] = [];
  const fetchStatus: typeof fetch = async (path, options) => {
    assert.equal(path, `${documentApi}/${reference}/status`);
    assert.equal(options?.method, "POST");
    sent.push(JSON.parse(String(options?.body)));
    return results.shift()!;
  };

  assert.equal(
    (await changeDocumentStatus(reference, change, signal, fetchStatus)).state,
    "pending",
  );
  const saved = readStatusChange(JSON.stringify(change), reference);
  assert.ok(saved);
  assert.deepEqual(
    await changeDocumentStatus(reference, saved, signal, fetchStatus),
    {
      state: "completed",
      documentStatus: resolved,
    },
  );
  assert.deepEqual(sent, [change, change]);
});

test("status readback must match the source and the requested replacement", async () => {
  assert.equal(
    readStatusChange(
      JSON.stringify({ ...change, replacementReference: reference }),
      reference,
    ),
    null,
  );
  await assert.rejects(
    () =>
      changeDocumentStatus(reference, change, signal, async () =>
        Response.json({
          reference,
          status: "completed",
          documentStatus: {
            status: "replaced",
            replacementReference: "SDOC-0123456789ABCDEF0125",
          },
        }),
      ),
    /Invalid status change response/,
  );
  await assert.rejects(
    () =>
      fetchDocumentStatus(reference, signal, async () =>
        Response.json({
          reference: replacementReference,
          documentStatus: { status: "current" },
        }),
      ),
    /Invalid document status response/,
  );
  const link = new URL(documentVerificationPath(reference), "https://self-hosted.example");
  assert.equal(link.origin, "https://self-hosted.example");
  assert.equal(link.pathname, "/verify/statement/index.html");
  assert.deepEqual([...link.searchParams], [["reference", reference]]);
});
