import assert from "node:assert/strict";
import test from "node:test";

import {
  documentLifecycle,
  matchesDocumentSearch,
  matchesIssuanceFilter,
} from "./document-history-view.ts";
import {
  readDocumentHistory,
  type IssuedDocument,
  type PendingDocument,
} from "./document-input.ts";

import {
  keepIssuanceRequestOnRefresh,
  readDocumentResume,
} from "./use-document-history.ts";

const issued: IssuedDocument = {
  status: "issued",
  documentType: "certificate",
  requestId: "12345678-9012-4000-8000-0123456789ab",
  reference: "SDOC-0123456789ABCDEF0123",
  issuerHeld: true,
  fileSha256: "f".repeat(64),
  privateTitle: "Training completion",
  statusAvailable: true,
};
const pending: PendingDocument = {
  status: "pending",
  documentType: "other",
  requestId: "12345678-9012-4000-8000-0123456789ac",
  privateTitle: "Draft notice",
};

test("completed issuance and live verification status are independent", () => {
  assert.equal(documentLifecycle(issued, undefined), "unchecked");
  assert.equal(documentLifecycle(issued, null), "unconfirmed");
  assert.equal(
    documentLifecycle(issued, { status: "unavailable", legacy: false }),
    "unconfirmed",
  );
  assert.equal(
    documentLifecycle(issued, { status: "unavailable", legacy: true }),
    "untracked",
  );
  assert.equal(
    documentLifecycle({ ...issued, statusAvailable: false }, undefined),
    "untracked",
  );
  assert.equal(documentLifecycle(issued, { status: "current" }), "current");
  assert.equal(documentLifecycle(issued, { status: "withdrawn" }), "withdrawn");
  assert.equal(
    documentLifecycle(issued, {
      status: "replaced",
      replacementReference: "SDOC-0123456789ABCDEF0124",
    }),
    "replaced",
  );
  assert.equal(documentLifecycle(pending, undefined), "pending");
});

test("filters and searches both workspace documents and pending browser requests", () => {
  assert.equal(matchesIssuanceFilter(issued, "all"), true);
  assert.equal(matchesIssuanceFilter(issued, "issued"), true);
  assert.equal(matchesIssuanceFilter(issued, "pending"), false);
  assert.equal(matchesIssuanceFilter(pending, "pending"), true);
  for (const query of [
    "training",
    "certificate",
    "sdoc-0123",
    "0123456789ab",
  ]) {
    assert.equal(matchesDocumentSearch(issued, query), true);
  }
  for (const query of ["draft notice", "pdf document", "0123456789ac"]) {
    assert.equal(matchesDocumentSearch(pending, query), true);
  }
  assert.equal(matchesDocumentSearch(issued, "draft notice"), false);
});

test("history reads never display a different workspace's records", () => {
  const result = { workspaceId: "issuer-a", documents: [issued, {}] };
  assert.deepEqual(readDocumentHistory(result, "issuer-a"), [issued]);
  assert.equal(readDocumentHistory(result, "issuer-b"), null);
  assert.equal(readDocumentHistory({ documents: [issued] }, "issuer-a"), null);
});

test("dispatch pins the exact issuance to this tab and workspace across refresh", () => {
  const values = new Map<string, string>();
  let address = "/workspace/issue?new=1";
  const sessionStorage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
  const browser = {
    sessionStorage,
    dispatchEvent: () => true,
    history: {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        address = String(url);
      },
    } as History,
  };

  keepIssuanceRequestOnRefresh("issuer-a", pending.requestId, browser);
  assert.equal(address, "/workspace/issue?resume=1");
  assert.equal(readDocumentResume("issuer-a", { sessionStorage }), pending.requestId);
  assert.equal(readDocumentResume("issuer-b", { sessionStorage }), null);

  keepIssuanceRequestOnRefresh("issuer-a", issued.requestId, browser);
  assert.equal(address, "/workspace/issue?resume=1");
  assert.equal(readDocumentResume("issuer-a", { sessionStorage }), issued.requestId);
});
