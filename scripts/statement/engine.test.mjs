import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PDFDict, PDFDocument, PDFName, PDFString } from "pdf-lib";

import {
  createStatementVerifier,
  verifyDocument,
  verifyIssuedDocumentDigest,
  verifyStatement,
} from "../../public/verify/statement/engine.mjs";
import {
  issuerKey,
  receipt,
  sandboxAnchor,
} from "../../public/verify/statement/evidence.mjs";
import {
  receiptFingerprint,
  receiptPayload,
  sha256,
} from "../../public/verify/statement/receipt.mjs";

const sample = (name) =>
  readFile(
    new URL(
      `../../public/verify/statement/samples/${name}.pdf`,
      import.meta.url,
    ),
  );
const [original, changed] = await Promise.all([
  sample("original"),
  sample("changed"),
]);
const file = (bytes, name = "statement.pdf") =>
  new File([bytes], name, { type: "application/pdf" });

// Simulated Dual responses for fault injection. The issuer signature and both PDFs are real.
const anchor = {
  objectId: "1".repeat(24),
  actionId: "2".repeat(24),
  templateId: "3".repeat(24),
  owner: "0x" + "a".repeat(40),
  actor: "0x" + "b".repeat(40),
  issuedAt: "2026-11-30T03:00:00.000Z",
};
const changeId = "4".repeat(24);
const stateHash = "0x" + "c".repeat(64);
const custom = { fingerprint: await receiptFingerprint(issuerKey, receipt) };
const hashCustom = async (custom) =>
  "0x" + (await sha256(new TextEncoder().encode(JSON.stringify({ custom }))));
const dataHash = await hashCustom(custom);

function stub({
  selfMint = false,
  sourceAnchor = anchor,
  sourceCustom = custom,
  sourceDataHash = dataHash,
} = {}) {
  const expected = selfMint
    ? { ...sourceAnchor, actor: sourceAnchor.owner }
    : sourceAnchor;
  const requests = [];
  const object = {
    id: expected.objectId,
    template_id: expected.templateId,
    owner: expected.owner,
    nonce: 1,
    state_hash: stateHash,
    custom: { ...sourceCustom },
  };
  const action = {
    id: expected.actionId,
    name: "mint",
    status: "completed",
    when_created: expected.issuedAt,
    account: expected.actor,
    params: {
      template_id: expected.templateId,
      ...(selfMint ? {} : { to: expected.owner }),
      num: 1,
      data_hash: sourceDataHash,
    },
    affected_objects: [
      {
        id: expected.objectId,
        template_id: expected.templateId,
        next_state_hash: stateHash,
        change_type: "create",
        state_change_id: changeId,
      },
    ],
  };
  const change = {
    id: changeId,
    object_id: expected.objectId,
    action_id: expected.actionId,
    action_name: "mint",
    current_owner: expected.owner,
    prev_nonce: 0,
    next_nonce: 1,
    next_state_hash: stateHash,
  };
  const changes = [change];
  const fetchPublic = async (url, options) => {
    requests.push({ url, options });
    assert.equal(url.origin, "https://api-sandbox.dual.network");
    const objectPath = `/public/objects/${expected.objectId}`;
    if (url.pathname === objectPath) return Response.json(object);
    if (url.pathname === objectPath + "/state-changes") {
      return Response.json({ state_changes: changes });
    }
    assert.equal(url.pathname, "/public/action-logs");
    assert.equal(url.searchParams.get("id"), expected.actionId);
    return Response.json({ action_logs: [action] });
  };
  const verify = createStatementVerifier(
    { key: issuerKey, proof: receipt, anchor: expected },
    fetchPublic,
  );
  return { requests, verify, object, action, change, changes, fetchPublic };
}

test("recognizes the original by its bytes even after renaming", async () => {
  const { verify, requests } = stub();
  const result = await verify(file(original, "renamed.pdf"));
  assert.equal(result.status, "verified");
  assert.equal(result.issuerSignatureVerified, true);
  assert.equal(result.reference, receipt.reference);
  assert.equal(result.record.actionId, anchor.actionId);
  assert.equal(requests.length, 3);
  for (const { url, options } of requests) {
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
    assert.ok(!url.href.includes(receipt.reference));
    assert.ok(!url.href.includes(receipt.fileSha256));
  }
});

test("recognizes an altered balance under the original reference", async () => {
  const result = await stub().verify(file(changed, "original.pdf"));
  assert.equal(result.status, "changed");
  assert.equal(result.issuerSignatureVerified, false);
  assert.equal(result.reference, receipt.reference);
});

test("binds a self mint when Dual omits its recipient", async () => {
  const { verify } = stub({ selfMint: true });
  assert.equal((await verify(file(original))).status, "verified");
});

test("returns unknown for a PDF with another reference and makes no request", async () => {
  const { verify, requests } = stub();
  const unknown = original
    .toString("latin1")
    .replaceAll(receipt.reference, "WCD-" + "0".repeat(20));
  for (const bytes of [
    Buffer.from(unknown, "latin1"),
    Buffer.from(receipt.reference),
  ]) {
    const result = await verify(file(bytes));
    assert.equal(result.status, "unknown");
    assert.equal(result.issuerIdentity.status, "unverified");
    assert.equal(result.issuerIdentity.name, undefined);
  }
  assert.equal(requests.length, 0);
});

test("fails closed when Sandbox is unreachable or the issuance has no anchor", async () => {
  const disconnected = createStatementVerifier(
    { key: issuerKey, proof: receipt, anchor },
    () => {
      throw new TypeError("Network unavailable");
    },
  );
  assert.equal((await disconnected(file(original))).status, "unavailable");
  assert.equal((await disconnected(file(changed))).status, "unavailable");
  assert.equal(
    (
      await createStatementVerifier({
        key: issuerKey,
        proof: receipt,
        anchor: null,
      })(file(original))
    ).status,
    "unavailable",
  );
});

test("fails closed on a different owner, action, commitment, and state history", async () => {
  const faults = [
    ({ object }) => {
      object.owner = "0x" + "d".repeat(40);
    },
    ({ object }) => {
      object.custom.fingerprint = "0".repeat(64);
    },
    ({ action }) => {
      action.account = anchor.owner;
    },
    ({ action }) => {
      action.params.data_hash = stateHash;
    },
    ({ action }) => {
      delete action.params.to;
    },
    ({ action }) => {
      action.status = "pending";
    },
    ({ change }) => {
      change.action_id = changeId;
    },
  ];
  for (const fault of faults) {
    const backend = stub();
    fault(backend);
    assert.equal((await backend.verify(file(original))).status, "unavailable");
  }
});

test("rejects a modified signed receipt before any Sandbox request", async () => {
  const { fetchPublic, requests } = stub();
  const alteredReceipt = { ...receipt, fileSha256: await sha256(changed) };
  const verify = createStatementVerifier(
    { key: issuerKey, proof: alteredReceipt, anchor },
    fetchPublic,
  );
  assert.equal((await verify(file(changed))).status, "unavailable");
  assert.equal(requests.length, 0);
});

const freshReference = "WCD-09ABCDEF0123456789AB";
const statementLookup = `https://icbmatrix-signudoc-sandbox.vercel.app/api/verify/statement/${freshReference}`;
const publisher = "0xb640a563bb2c436daf2401485e17223c1dd36e87";

async function freshPdf(balance) {
  const pdf = await PDFDocument.create();
  pdf.setSubject(freshReference);
  const page = pdf.addPage();
  page.drawText(balance);
  return pdf.save({ useObjectStreams: false });
}

async function freshBundle(bytes, fields = {}) {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const key = Buffer.from(
    await crypto.subtle.exportKey("spki", keyPair.publicKey),
  ).toString("base64");
  const proof = {
    issuer: receipt.issuer,
    reference: freshReference,
    fileSha256: await sha256(bytes),
    ...fields,
  };
  proof.signature = Buffer.from(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.privateKey,
      receiptPayload(proof),
    ),
  ).toString("base64");
  return {
    key,
    proof,
    anchor: { ...anchor, actor: publisher, owner: publisher },
  };
}

test("the public verifier keeps the historical examples on their bundled issuance", async () => {
  const { fetchPublic, requests } = stub({
    selfMint: true,
    sourceAnchor: sandboxAnchor,
  });
  const verified = await verifyStatement(file(original), fetchPublic);
  const altered = await verifyStatement(file(changed), fetchPublic);
  assert.equal(verified.status, "verified");
  assert.equal(altered.status, "changed");
  assert.equal(verified.publisher, "Dual Example Organization");
  assert.equal(requests.length, 6);
});

test("new statements look up only their local PDF metadata reference and verify exact PDF bytes", async () => {
  const [newBytes, modifiedBytes] = await Promise.all([
    freshPdf("850.00"),
    freshPdf("8500.00"),
  ]);
  const evidence = await freshBundle(newBytes);
  const sourceCustom = {
    fingerprint: await receiptFingerprint(evidence.key, evidence.proof),
  };
  const backend = stub({
    selfMint: true,
    sourceAnchor: evidence.anchor,
    sourceCustom,
    sourceDataHash: await hashCustom(sourceCustom),
  });
  const lookups = [];
  const fetchPublic = async (url, options) => {
    if (url.origin === "https://icbmatrix-signudoc-sandbox.vercel.app") {
      lookups.push(url.href);
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.headers, undefined);
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(options.referrerPolicy, "no-referrer");
      return Response.json(evidence);
    }
    return backend.fetchPublic(url, options);
  };
  const verified = await verifyStatement(
    file(newBytes, "renamed.pdf"),
    fetchPublic,
  );
  assert.equal(verified.status, "verified");
  assert.equal(verified.reference, freshReference);
  assert.equal(verified.publisher, "First Quote Studio");
  assert.equal(
    (await verifyStatement(file(modifiedBytes), fetchPublic)).status,
    "changed",
  );
  assert.deepEqual(lookups, [statementLookup, statementLookup]);
  assert.equal(backend.requests.length, 6);
});

test("the public verifier distinguishes an unknown reference from lookup failure", async () => {
  const fresh = file(await freshPdf("850.00"));
  for (const [code, expected] of [
    [404, "unknown"],
    [503, "unavailable"],
    [200, "unavailable"],
  ]) {
    const result = await verifyStatement(fresh, async (url) => {
      assert.equal(url.href, statementLookup);
      return new Response(null, { status: code });
    });
    assert.equal(result.status, expected);
  }
  const ambiguous = file(
    Buffer.from(`%PDF-1.4\n${freshReference}\n${receipt.reference}`),
  );
  assert.equal(
    (
      await verifyStatement(ambiguous, () => {
        throw new Error("An ambiguous reference cannot trigger a lookup");
      })
    ).status,
    "unknown",
  );
});

test("new statements reject substituted reference, owner and publisher before contacting Dual", async () => {
  const bytes = await freshPdf("850.00");
  const evidence = await freshBundle(bytes);
  const faults = [
    { ...evidence, proof: receipt, key: issuerKey },
    { ...evidence, anchor: { ...evidence.anchor, owner: anchor.owner } },
    { ...evidence, anchor: { ...evidence.anchor, actor: anchor.actor } },
  ];
  for (const fault of faults) {
    const urls = [];
    const result = await verifyStatement(file(bytes), async (url) => {
      urls.push(url.href);
      return Response.json(fault);
    });
    assert.equal(result.status, "unavailable");
    assert.deepEqual(urls, [statementLookup]);
  }
});

const documentReference = "SDOC-0123456789ABCDEF0123";
const documentLookup = `https://icbmatrix-signudoc-sandbox.vercel.app/api/verify/statement/${documentReference}`;

async function issuedDocumentExample() {
  const pdf = await PDFDocument.create();
  pdf.setSubject("Equipment inspection");
  pdf.context
    .lookup(pdf.context.trailerInfo.Info, PDFDict)
    .set(PDFName.of("SignuDocReference"), PDFString.of(documentReference));
  const page = pdf.addPage();
  page.drawText("Equipment inspection report");
  const original = await pdf.save({ useObjectStreams: false });
  const evidence = await freshBundle(original, {
    issuer: "First Quote Studio",
    documentType: "inspection-report",
    reference: documentReference,
  });
  const sourceCustom = {
    fingerprint: await receiptFingerprint(evidence.key, evidence.proof),
  };
  const backend = stub({
    selfMint: true,
    sourceAnchor: evidence.anchor,
    sourceCustom,
    sourceDataHash: await hashCustom(sourceCustom),
  });
  return { original, evidence, backend };
}

test("nonbank file and digest verification share signature and native readback", async () => {
  const { original, evidence, backend } = await issuedDocumentExample();
  const lookups = [];
  let declarationReads = 0;
  const fetchPublic = async (url, options) => {
    if (url.href === documentLookup) {
      lookups.push(url.href);
      assert.equal(options.body, undefined);
      assert.equal(options.credentials, "omit");
      return Response.json(evidence);
    }
    if (
      url.href ===
      "https://icbmatrix-signudoc-sandbox.vercel.app/.well-known/signudoc-issuer.json"
    ) {
      declarationReads++;
      assert.equal(options.credentials, "omit");
      assert.equal(options.body, undefined);
      return new Response(null, { status: 503 });
    }
    return backend.fetchPublic(url, options);
  };
  const result = await verifyDocument(
    file(original, "renamed.pdf"),
    fetchPublic,
  );
  assert.equal(result.status, "verified");
  assert.equal(result.issuer, "First Quote Studio");
  assert.equal(result.documentType, "inspection-report");
  assert.equal(
    result.record.explorerUrl,
    `https://explorer.dual.network/objects/${evidence.anchor.objectId}?platform=sandbox`,
  );
  assert.equal(result.issuerIdentity.status, "unavailable");
  assert.deepEqual(
    await verifyIssuedDocumentDigest(
      documentReference,
      await sha256(original),
      fetchPublic,
    ),
    result,
  );
  const changed = Buffer.concat([original, Buffer.from("% changed")]);
  for (const outcome of [
    await verifyDocument(file(changed), fetchPublic),
    await verifyIssuedDocumentDigest(
      documentReference,
      await sha256(changed),
      fetchPublic,
    ),
  ]) {
    assert.equal(outcome.status, "changed");
    assert.equal(outcome.issuerSignatureVerified, false);
    assert.equal(outcome.issuerIdentity.status, "unverified");
  }
  assert.deepEqual(lookups, Array(4).fill(documentLookup));
  assert.equal(backend.requests.length, 12);
  assert.equal(declarationReads, 2);
});

test("conflicting old/new references and malformed digest input trigger no lookup", async () => {
  const { original } = await issuedDocumentExample();
  let requests = 0;
  const fetchPublic = async () => {
    requests++;
    throw new Error("unexpected request");
  };
  const conflict = Buffer.concat([
    original,
    Buffer.from(`% ${freshReference}\n`),
  ]);
  assert.equal(
    (await verifyDocument(file(conflict), fetchPublic)).status,
    "unknown",
  );
  assert.equal(
    (
      await verifyIssuedDocumentDigest(
        documentReference,
        "not-a-digest",
        fetchPublic,
      )
    ).status,
    "unknown",
  );
  assert.equal(
    (
      await verifyIssuedDocumentDigest(
        "https://example.com",
        "a".repeat(64),
        fetchPublic,
      )
    ).status,
    "unknown",
  );
  assert.equal(requests, 0);
});

test("document verification rejects a substituted issuer or altered signed category", async () => {
  const { original, evidence } = await issuedDocumentExample();
  for (const substitution of [
    { issuer: "Wattle Creek Demo Bank" },
    { documentType: "bank-statement" },
    { documentType: "unsupported" },
  ]) {
    const lookups = [];
    const result = await verifyDocument(file(original), async (url) => {
      lookups.push(url.href);
      return Response.json({
        ...evidence,
        proof: { ...evidence.proof, ...substitution },
      });
    });
    assert.equal(result.status, "unavailable");
    assert.deepEqual(lookups, [documentLookup]);
  }
});

test("a shared reference rejects a different issued file before lookup", async () => {
  const { original } = await issuedDocumentExample();
  let reads = 0;
  const result = await verifyDocument(
    file(original),
    () => {
      reads++;
      throw new Error("unexpected lookup");
    },
    { expectedReference: "SDOC-00000000000000000000" },
  );
  assert.equal(result.status, "wrong-document");
  assert.equal(reads, 0);
});

test("the verifier binds every lifecycle verdict to the exact Dual record", async () => {
  const { original, evidence } = await issuedDocumentExample();
  const fingerprint = await receiptFingerprint(evidence.key, evidence.proof);
  const initial = { fingerprint, status_fingerprint: "" };
  const backend = stub({
    selfMint: true,
    sourceAnchor: evidence.anchor,
    sourceCustom: initial,
    sourceDataHash: await hashCustom(initial),
  });
  const { object, changes } = backend;
  const updateId = "d".repeat(24);
  const updateState = "0x" + "d".repeat(64);
  const updateChangeId = "e".repeat(24);
  const timestamp = "2026-11-30T06:00:00.000Z";
  const replacement = {
    documentFingerprint: "9".repeat(64),
    issuanceActionId: "9".repeat(24),
    objectId: "8".repeat(24),
    reference: "SDOC-" + "9".repeat(20),
  };
  let response = { status: "current" };
  let action;
  let reads = 0;
  async function fetchPublic(url, options) {
    if (url.pathname.endsWith("/status")) {
      reads++;
      return Response.json(response);
    }
    if (url.href === documentLookup) return Response.json(evidence);
    if (url.pathname.includes("/.well-known/"))
      return new Response(null, { status: 503 });
    if (url.searchParams.get("id") === updateId)
      return Response.json({ action_logs: [action] });
    return backend.fetchPublic(url, options);
  }
  const check = () => verifyDocument(file(original), fetchPublic);
  assert.equal((await check()).documentStatus.status, "current");
  response = { status: "unavailable" };
  const uncertain = await check();
  assert.equal(uncertain.status, "verified");
  assert.equal(uncertain.documentStatus.status, "unavailable");
  const before = reads;
  const altered = await verifyDocument(
    file(Buffer.concat([original, Buffer.from("edited")])),
    fetchPublic,
  );
  assert.equal(altered.status, "changed");
  assert.equal(altered.documentStatus.status, "unavailable");
  assert.equal(reads, before);
  for (const status of ["replaced", "withdrawn"]) {
    const commitment = {
      documentFingerprint: fingerprint,
      issuanceActionId: evidence.anchor.actionId,
      objectId: object.id,
      reference: documentReference,
      replacement: status === "replaced" ? replacement : null,
      schema: "signudoc-document-status-v1",
      status,
    };
    const statusFingerprint = await sha256(
      new TextEncoder().encode(JSON.stringify(commitment)),
    );
    object.nonce = 2;
    object.state_hash = updateState;
    object.custom.status_fingerprint = statusFingerprint;
    const update = {
      action_id: updateId,
      action_name: "update",
      current_owner: object.owner,
      id: updateChangeId,
      next_nonce: 2,
      next_state_hash: updateState,
      object_id: object.id,
      prev_nonce: 1,
      prev_state_hash: stateHash,
    };
    changes.splice(0, changes.length, update, backend.change);
    action = {
      id: updateId,
      status: "completed",
      name: "update",
      account: object.owner,
      when_created: timestamp,
      params: { id: object.id, data_hash: await hashCustom(object.custom) },
      affected_objects: [
        {
          id: object.id,
          template_id: evidence.anchor.templateId,
          change_type: "update",
          state_change_id: updateChangeId,
          prev_state_hash: stateHash,
          next_state_hash: updateState,
        },
      ],
    };
    response = {
      status,
      effectiveAt: timestamp,
      commitment,
      ...(status === "replaced"
        ? { replacementReference: replacement.reference }
        : {}),
      dualReferences: {
        objectId: object.id,
        actionId: updateId,
        templateId: evidence.anchor.templateId,
        statusFingerprint,
      },
    };
    const result = await check();
    assert.equal(result.status, "verified");
    assert.equal(result.documentStatus.status, status);
    assert.equal(result.documentStatus.effectiveAt, timestamp);
    if (status === "replaced") {
      assert.equal(
        result.documentStatus.replacementReference,
        replacement.reference,
      );
      response.replacementReference = documentReference;
      assert.equal((await check()).documentStatus.status, "unavailable");
      response.replacementReference = replacement.reference;
    }
    action.account = "0x" + "0".repeat(40);
    assert.equal((await check()).documentStatus.status, "unavailable");
    response = { status: "current" };
    assert.equal((await check()).documentStatus.status, "unavailable");
  }
});
