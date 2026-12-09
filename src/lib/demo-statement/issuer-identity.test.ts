import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  verifyDocument,
  verifyIssuedDocumentDigest,
} from "../../../public/verify/statement/engine.mjs";
import {
  issuerKey,
  receipt,
  sandboxAnchor,
} from "../../../public/verify/statement/evidence.mjs";
import { detectIssuanceFileType } from "../../../public/verify/statement/file-type.mjs";
import {
  findWorkspaceIssuer,
  issuerDeclarationSchema,
  issuerScope,
  mainnetNetwork,
  reviewedIssuers,
  sandboxNetwork,
  sandboxWallet,
  type ReviewedIssuer,
} from "../../../public/verify/statement/issuer-directory.mjs";
import { issuerDeclarationPath } from "../../../public/verify/statement/issuer-identity.mjs";
import {
  hybridSignatureSuite,
  legacyDocumentIssuer,
  receiptFingerprint,
  receiptPayload,
  sandboxWorkspaceIssuerName,
  sandboxWorkspaceReceiptVersion,
  verifyReceipt,
} from "../../../public/verify/statement/receipt.mjs";
import { signReceiptDigest } from "./pdf.ts";
import { findMainnetReceiptIssuer, findMainnetWorkspaceIssuer, mainnetIssuers } from "./mainnet-issuer.ts";
import { documentVerificationUrl, publicDocumentCheckerOrigin } from "./policy.ts";
import { GET as sandboxDeclaration } from "../../app/.well-known/signudoc-issuer.json/route.ts";

const now = Date.parse("2026-11-28T07:00:00.000Z");
const issuedAt = "2026-11-25T03:22:53.000Z";
const reference = "SDOC-1234567890ABCDEF1234";
const fakePdf = new File([`%PDF-1.7\n${reference}\n%%EOF`], "issued.pdf");
const digest = createHash("sha256")
  .update(Buffer.from(await fakePdf.arrayBuffer()))
  .digest("hex");
const wrongWallet = "0x" + "1".repeat(40);
const institution: ReviewedIssuer = {
  kind: "organisation",
  status: "active",
  name: "Readback Test Bank Limited",
  network: sandboxNetwork,
  organizationId: "2".repeat(24),
  wallet: "0x" + "3".repeat(40),
  domain: "readback-test-bank.example",
  validFrom: "2026-11-20T00:00:00.000Z",
  validUntil: "2026-12-01T00:00:00.000Z",
  register: {
    name: "Test Financial Institution Register",
    id: "REG-X75",
    url: "https://regulator.example/registrations/REG-X75",
  },
  domainEvidenceUrl: "https://regulator.example/registrations/REG-X75/website",
  reviewedAt: "2026-11-20T00:00:00.000Z",
};

test("recipient links open the Issuance checker and preserve legacy checker access", () => {
  const origin = "https://signudoc-issuance-sandbox.vercel.app";
  assert.equal(
    documentVerificationUrl(reference, origin),
    `${origin}/verify/statement/index.html?reference=${reference}`,
  );
  assert.equal(publicDocumentCheckerOrigin(origin), origin);
  const historical = "https://signudoc-statement-check.vercel.app";
  assert.equal(publicDocumentCheckerOrigin(historical), historical);
  assert.equal(publicDocumentCheckerOrigin(`${origin}.other.example`), undefined);
});

function authorisation(entry: ReviewedIssuer) {
  return {
    schema: issuerDeclarationSchema,
    issuer: entry.name,
    network: entry.network,
    wallet: entry.wallet,
    scope: issuerScope,
    validFrom: entry.validFrom,
    validUntil: entry.validUntil,
    status: "active",
  };
}

const keys = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const key = Buffer.from(
  await crypto.subtle.exportKey("spki", keys.publicKey),
).toString("base64");

async function sign(
  issuer: string,
  documentType: string | null = "certificate",
  proofReference = reference,
  fileSha256 = digest,
) {
  const payload = {
    issuer,
    documentType: documentType ?? undefined,
    reference: proofReference,
    fileSha256,
  };
  const signature = Buffer.from(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keys.privateKey,
      receiptPayload(payload),
    ),
  ).toString("base64");
  return { key, proof: { ...payload, signature } };
}

type Anchor = typeof sandboxAnchor & { network?: string; organizationId?: string };
type Evidence = {
  key: string;
  proof: typeof receipt & { documentType?: string };
  anchor: Anchor;
  issuerHeld?: true;
  registration?: ReviewedIssuer;
};
const freshAnchor: Anchor = {
  ...sandboxAnchor,
  actor: institution.wallet,
  owner: institution.wallet,
  issuedAt,
};

async function standIn(
  evidence: Evidence,
  makeDeclaration: () => Response = () =>
    Response.json(authorisation(institution)),
  dualAnchor: Anchor = evidence.anchor,
  mainnet = false,
) {
  const { proof } = evidence;
  const fingerprint = await receiptFingerprint(evidence.key, proof);
  const dataHash = `0x${createHash("sha256")
    .update(JSON.stringify({ custom: { fingerprint } }))
    .digest("hex")}`;
  const stateHash = "0x" + "f".repeat(64);
  const stateId = "3".repeat(24);
  const requests: URL[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url);
    assert.equal(init?.method, "GET");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.referrerPolicy, "no-referrer");
    assert.equal(init?.body, undefined);
    assert.ok(init?.signal instanceof AbortSignal);
    if (url.pathname === issuerDeclarationPath) {
      assert.equal(url.search, "");
      return makeDeclaration();
    }
    const receiptOrigin = mainnet
      ? "https://signudoc-issuance-mainnet.vercel.app"
      : "https://icbmatrix-signudoc-sandbox.vercel.app";
    if (url.origin === receiptOrigin) {
      assert.equal(url.pathname, `/api/verify/statement/${proof.reference}`);
      assert.equal(url.searchParams.get("network"), mainnet ? "mainnet" : null);
      return Response.json(evidence);
    }
    assert.equal(url.origin, mainnet ? "https://api.dual.network" : "https://api-sandbox.dual.network");
    const objectPath = `/public/objects/${dualAnchor.objectId}`;
    if (url.pathname === objectPath) {
      return Response.json({
        id: dualAnchor.objectId,
        template_id: dualAnchor.templateId,
        owner: dualAnchor.owner,
        nonce: 1,
        state_hash: stateHash,
        custom: { fingerprint },
      });
    }
    if (url.pathname === "/public/action-logs") {
      assert.equal(url.searchParams.get("id"), dualAnchor.actionId);
      return Response.json({
        action_logs: [
          {
            id: dualAnchor.actionId,
            name: "mint",
            status: "completed",
            when_created: dualAnchor.issuedAt,
            account: dualAnchor.actor,
            params: {
              to: dualAnchor.owner,
              template_id: dualAnchor.templateId,
              num: 1,
              data_hash: dataHash,
            },
            affected_objects: [
              {
                id: dualAnchor.objectId,
                change_type: "create",
                template_id: dualAnchor.templateId,
                state_change_id: stateId,
                next_state_hash: stateHash,
              },
            ],
          },
        ],
      });
    }
    assert.equal(url.pathname, `${objectPath}/state-changes`);
    return Response.json({
      state_changes: [
        {
          id: stateId,
          object_id: dualAnchor.objectId,
          action_id: dualAnchor.actionId,
          action_name: "mint",
          current_owner: dualAnchor.owner,
          prev_nonce: 0,
          next_nonce: 1,
          next_state_hash: stateHash,
        },
      ],
    });
  };
  return { request, requests };
}

const mainnetDemo: ReviewedIssuer = {
  kind: "demo",
  status: "active",
  name: "Dual Example Organization",
  network: mainnetNetwork,
  organizationId: "6a69a42d04090c8909582563",
  wallet: "0xe7b65d8cda630351baa478331256e5060986f6bf",
  domain: "signudoc-issuance-mainnet.vercel.app",
  validFrom: institution.validFrom,
  validUntil: institution.validUntil,
};
const mainnetAnchor = {
  ...freshAnchor,
  network: mainnetNetwork,
  organizationId: mainnetDemo.organizationId,
  actor: mainnetDemo.wallet,
  owner: mainnetDemo.wallet,
};
const mainnetPolicy = {
  network: mainnetNetwork,
  receiptOrigin: "https://signudoc-issuance-mainnet.vercel.app",
  expectedReference: reference,
  now,
} as const;

test("Mainnet transcript without a PDF reference matches only the original bytes and reports demo identity", async () => {
  const original = new File(["%PDF-1.7\nFictional student transcript, grade 79\n%%EOF"], "transcript.pdf");
  const edited = new File(["%PDF-1.7\nFictional student transcript, grade 99\n%%EOF"], "edited.pdf");
  const fileSha256 = createHash("sha256").update(Buffer.from(await original.arrayBuffer())).digest("hex");
  const signed = await signReceiptDigest(fileSha256, {
    issuer: mainnetDemo.name,
    reference,
    documentType: "student-transcript",
  });
  const { request, requests } = await standIn({
    ...signed,
    anchor: mainnetAnchor,
    issuerHeld: true,
    registration: mainnetDemo,
  }, () => { throw new Error("No declaration for a demonstration issuer"); }, mainnetAnchor, true);
  const result = await verifyDocument(original, request, mainnetPolicy);
  assert.equal(result.status, "verified");
  assert.ok("documentType" in result);
  assert.equal(result.documentType, "student-transcript");
  assert.equal(result.receiptSignatureSuite, hybridSignatureSuite);
  assert.equal(result.record.network, mainnetNetwork);
  assert.equal(result.record.actionId, mainnetAnchor.actionId);
  assert.equal(new URL(result.record.actionUrl).origin, "https://api.dual.network");
  assert.equal(new URL(result.record.explorerUrl).searchParams.has("platform"), false);
  assert.equal(result.issuerIdentity.status, "demo");
  assert.equal(result.issuerIdentity.wallet, mainnetDemo.wallet);
  assert.equal(result.issuerIdentity.evidenceUrl, undefined);
  assert.equal(result.documentStatus.status, "not_tracked");
  assert.equal(requests.length, 4);
  assert.equal((await verifyDocument(edited, request, mainnetPolicy)).status, "changed");
  assert.equal((await verifyDocument(original, request, { ...mainnetPolicy, expectedReference: undefined })).status, "unknown");
  assert.equal((await verifyIssuedDocumentDigest(reference, fileSha256, request, mainnetPolicy)).status, "verified");
  assert.ok(requests.every((url) => !url.hostname.includes("sandbox")));
});

test("Mainnet proof is confined to the receipt deployment, enrolled workspace and exact public mint", async () => {
  const signed = await signReceiptDigest(digest, {
    issuer: mainnetDemo.name,
    reference,
    documentType: "student-transcript",
  });
  const evidence = {
    ...signed,
    anchor: mainnetAnchor,
    issuerHeld: true as const,
    registration: mainnetDemo,
  };
  const alteredBindings = [
    { ...evidence, anchor: { ...mainnetAnchor, network: undefined } },
    { ...evidence, anchor: { ...mainnetAnchor, network: sandboxNetwork } },
    { ...evidence, anchor: { ...mainnetAnchor, organizationId: institution.organizationId } },
    { ...evidence, anchor: { ...mainnetAnchor, actor: wrongWallet } },
    { ...evidence, anchor: { ...mainnetAnchor, owner: wrongWallet } },
    { ...evidence, registration: { ...mainnetDemo, network: sandboxNetwork } },
    { ...evidence, proof: { ...signed.proof, fileSha256: "a".repeat(64) } },
  ];
  for (const candidate of alteredBindings) {
    const { request, requests } = await standIn(candidate, undefined, mainnetAnchor, true);
    assert.equal((await verifyDocument(fakePdf, request, mainnetPolicy)).status, "unavailable");
    assert.deepEqual(requests.map((url) => url.origin), [mainnetPolicy.receiptOrigin]);
  }
  for (const dualAnchor of [
    { ...mainnetAnchor, owner: wrongWallet },
    { ...mainnetAnchor, actor: wrongWallet },
    { ...mainnetAnchor, actionId: "0".repeat(24) },
  ]) {
    const { request } = await standIn(evidence, undefined, dualAnchor, true);
    assert.equal((await verifyDocument(fakePdf, request, mainnetPolicy)).status, "unavailable");
  }
  const requests: URL[] = [];
  const missing: typeof fetch = async (input) => {
    requests.push(new URL(input instanceof Request ? input.url : input));
    return new Response(null, { status: 404 });
  };
  assert.equal((await verifyDocument(fakePdf, missing, mainnetPolicy)).status, "unknown");
  assert.deepEqual(requests.map((url) => url.origin), [mainnetPolicy.receiptOrigin]);
  assert.equal(
    (await verifyIssuedDocumentDigest(receipt.reference, digest, missing, mainnetPolicy)).status,
    "unknown",
  );
  assert.equal(requests.length, 1);
});

test("Mainnet deployment enrollment is separate from Sandbox and rejects mismatched workspace bindings", (t) => {
  const previous = process.env.SIGNUDOC_MAINNET_ISSUERS;
  t.after(() => {
    if (previous === undefined) delete process.env.SIGNUDOC_MAINNET_ISSUERS;
    else process.env.SIGNUDOC_MAINNET_ISSUERS = previous;
  });
  process.env.SIGNUDOC_MAINNET_ISSUERS = JSON.stringify([{ ...mainnetDemo, unused: "private configuration" }]);
  assert.deepEqual(mainnetIssuers(), [mainnetDemo]);
  assert.deepEqual(findMainnetWorkspaceIssuer(mainnetDemo, now), mainnetDemo);
  assert.equal(findMainnetWorkspaceIssuer({ ...mainnetDemo, wallet: wrongWallet }, now), null);
  assert.equal(findMainnetWorkspaceIssuer(mainnetDemo, Date.parse(mainnetDemo.validUntil)), null);
  assert.deepEqual(findMainnetReceiptIssuer(mainnetDemo.name, mainnetAnchor), mainnetDemo);
  assert.equal(findMainnetReceiptIssuer(institution.name, mainnetAnchor), null);
  assert.equal(findMainnetReceiptIssuer(mainnetDemo.name, { ...mainnetAnchor, organizationId: institution.organizationId }), null);
  assert.equal(findMainnetReceiptIssuer(mainnetDemo.name, { ...mainnetAnchor, actor: wrongWallet }), null);
  process.env.SIGNUDOC_MAINNET_ISSUERS = JSON.stringify([institution]);
  assert.equal(findMainnetWorkspaceIssuer(mainnetDemo, now), null);
  process.env.SIGNUDOC_MAINNET_ISSUERS = JSON.stringify([mainnetDemo, { ...mainnetDemo, name: "Another demo", wallet: wrongWallet }]);
  assert.equal(findMainnetWorkspaceIssuer(mainnetDemo, now), null);
  assert.equal(findMainnetReceiptIssuer(mainnetDemo.name, mainnetAnchor), null);
});

test("a current receipt requires both signatures and the exact Dual fingerprint across file and digest checks", async () => {
  const issue = () =>
    signReceiptDigest(digest, {
      issuer: institution.name,
      reference,
      documentType: "certificate",
    });
  const { key, proof } = await issue();
  const other = await issue();
  const policy = { entries: [institution], now, expectedReference: reference };
  const { request } = await standIn({
    key,
    proof,
    anchor: freshAnchor,
    issuerHeld: true,
  });
  const match = await verifyDocument(fakePdf, request, policy);
  assert.equal(match.status, "verified");
  assert.equal(match.issuerIdentity.status, "verified");
  assert.ok("receiptSignatureSuite" in match);
  assert.equal(match.receiptSignatureSuite, "ECDSA-P256-SHA256+ML-DSA-65");
  assert.deepEqual(
    await verifyIssuedDocumentDigest(reference, digest, request, policy),
    match,
  );
  assert.equal(
    (
      await verifyIssuedDocumentDigest(
        reference,
        "0".repeat(64),
        request,
        policy,
      )
    ).status,
    "changed",
  );

  const legacy = await sign(institution.name);
  assert.equal(
    await verifyReceipt(legacy.key, legacy.proof, institution.name),
    true,
  );
  // Each replacement is valid for these exact bytes, yet the same Dual mint
  // still commits to the original keys, suite and both signatures.
  for (const replacement of [other, legacy]) {
    const substituted: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      return url.pathname === `/api/verify/statement/${reference}`
        ? Response.json({
            key: replacement.key,
            proof: replacement.proof,
            anchor: freshAnchor,
          })
        : request(input, init);
    };
    const result = await verifyDocument(fakePdf, substituted, policy);
    assert.equal(result.status, "unavailable");
    assert.equal(result.issuerIdentity.status, "unverified");
  }

  const flip = (value: string) => {
    const bytes = Buffer.from(value, "base64");
    bytes[0] = bytes[0]! ^ 1;
    return bytes.toString("base64");
  };
  const fields = [
    "receiptVersion",
    "signatureSuite",
    "postQuantumSignature",
    "postQuantumPublicKey",
    "signature",
  ] as const;
  for (const field of fields) {
    const partial = { ...proof } as Partial<typeof proof>;
    delete partial[field];
    assert.equal(
      await verifyReceipt(key, partial as typeof proof, institution.name),
      false,
      field,
    );
  }
  const stripped = {
    issuer: proof.issuer,
    reference,
    documentType: proof.documentType,
    fileSha256: digest,
    signature: proof.signature,
  };
  for (const fault of [
    stripped,
    { ...proof, receiptVersion: 4 },
    { ...proof, signatureSuite: "ML-DSA-44" },
    { ...proof, postQuantumPublicKey: other.proof.postQuantumPublicKey },
    { ...proof, postQuantumSignature: other.proof.postQuantumSignature },
    { ...proof, postQuantumSignature: flip(proof.postQuantumSignature) },
    { ...proof, signature: flip(proof.signature) },
    { ...proof, postQuantumSignature: proof.postQuantumSignature.slice(4) },
    { ...proof, signatures: [legacy.proof.signature] },
  ]) {
    assert.equal(await verifyReceipt(key, fault, institution.name), false);
  }
  assert.equal(
    await verifyReceipt(
      legacy.key,
      {
        ...legacy.proof,
        postQuantumSignature: proof.postQuantumSignature,
      },
      institution.name,
    ),
    false,
  );
  assert.equal(await verifyReceipt(other.key, proof, institution.name), false);
});

test("legacy document and statement payloads and commitments retain their original wire bytes", async () => {
  const document = await sign(institution.name);
  const historical = [
    {
      ...document,
      fields: [
        "signudoc-document-v2",
        institution.name,
        reference,
        "certificate",
        digest,
      ],
    },
    {
      key: issuerKey,
      proof: receipt,
      fields: [
        "signudoc-demo-statement-v1",
        receipt.issuer,
        receipt.reference,
        receipt.fileSha256,
      ],
    },
  ];
  for (const { key, proof, fields } of historical) {
    assert.deepEqual(
      Buffer.from(receiptPayload(proof)),
      Buffer.from(JSON.stringify(fields)),
    );
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([fields[0], key, ...fields.slice(1), proof.signature]),
      )
      .digest("hex");
    assert.equal(await receiptFingerprint(key, proof), fingerprint);
  }
});

test("checks issuer identity using the independently reviewed domain and exact Dual mint", async () => {
  const signed = await sign(institution.name);
  const { request, requests } = await standIn({
    ...signed,
    anchor: freshAnchor,
  });
  const result = await verifyDocument(fakePdf, request, {
    entries: [institution],
    now,
  });
  assert.equal(result.status, "verified");
  assert.equal(result.issuerIdentity.status, "verified");
  assert.equal(result.issuerIdentity.name, institution.name);
  assert.equal(result.issuerIdentity.wallet, institution.wallet);
  assert.equal(result.issuerIdentity.network, sandboxNetwork);
  assert.ok("documentType" in result);
  assert.equal(result.documentType, "certificate");
  assert.equal("documentType" in result.issuerIdentity, false);
  assert.equal(result.issuerIdentity.issuedAt, issuedAt);
  assert.deepEqual(result.issuerIdentity.register, institution.register);
  assert.equal(
    result.issuerIdentity.domainEvidenceUrl,
    institution.domainEvidenceUrl,
  );
  assert.equal(
    result.issuerIdentity.evidenceUrl,
    `https://${institution.domain}${issuerDeclarationPath}`,
  );
  assert.deepEqual(
    requests
      .filter((url) => url.pathname === issuerDeclarationPath)
      .map(String),
    [result.issuerIdentity.evidenceUrl],
  );
});

test("changed, unknown and unverifiable documents have no confirmed identity", async () => {
  const signed = await sign(institution.name);
  for (const [fileSha, options, expected] of [
    ["f".repeat(64), { entries: [institution], now }, "changed"],
    ["bad digest", { entries: [institution], now }, "unknown"],
    [digest, { entries: [], now }, "unavailable"],
    [
      digest,
      {
        entries: [
          institution,
          { ...institution, name: institution.name.toUpperCase() },
        ],
        now,
      },
      "unavailable",
    ],
    [
      digest,
      {
        entries: [
          institution,
          {
            ...institution,
            name: "Second Institution Limited",
            organizationId: "4".repeat(24),
          },
        ],
        now,
      },
      "unavailable",
    ],
    [
      digest,
      { entries: [{ ...institution, register: undefined }], now },
      "unavailable",
    ],
    [
      digest,
      {
        entries: [
          {
            ...institution,
            domainEvidenceUrl: `https://${institution.domain}/about`,
          },
        ],
        now,
      },
      "unavailable",
    ],
    [
      digest,
      {
        entries: [
          {
            ...institution,
            domain: "readback-test-bank.example@lookalike.example",
          },
        ],
        now,
      },
      "unavailable",
    ],
  ] as const) {
    const { request, requests } = await standIn({
      ...signed,
      anchor: freshAnchor,
    });
    const result = await verifyIssuedDocumentDigest(
      reference,
      fileSha,
      request,
      options,
    );
    assert.equal(result.status, expected);
    assert.equal(result.issuerIdentity.status, "unverified");
    assert.equal(result.issuerIdentity.name, undefined);
    assert.equal(
      requests.some((url) => url.pathname === issuerDeclarationPath),
      false,
    );
  }
});

test("a legacy declaration establishes wallet identity across document categories", async () => {
  const signed = await sign(institution.name, "bank-statement");
  const legacy = {
    ...authorisation(institution),
    schema: "signudoc-issuer-authorisation-v1",
  };
  for (const declaration of [
    legacy,
    { ...legacy, documentTypes: ["insurance-document"] },
  ]) {
    const { request } = await standIn({ ...signed, anchor: freshAnchor }, () =>
      Response.json(declaration),
    );
    const verified = await verifyIssuedDocumentDigest(
      reference,
      digest,
      request,
      { entries: [institution], now },
    );
    assert.equal(verified.status, "verified");
    assert.ok("documentType" in verified);
    assert.equal(verified.documentType, "bank-statement");
    assert.equal(verified.issuerIdentity.status, "verified");
    assert.equal(verified.issuerIdentity.wallet, institution.wallet);
    assert.equal("documentType" in verified.issuerIdentity, false);
  }
});

test("the Sandbox demo can issue a bank-statement receipt with a general declaration", async () => {
  const [demo] = reviewedIssuers;
  const declaration = await sandboxDeclaration().json();
  assert.equal(declaration.schema, "signudoc-issuer-authorisation-v2");
  assert.equal(Object.hasOwn(declaration, "documentTypes"), false);

  const signed = await sign(demo.name, "bank-statement");
  const { request, requests } = await standIn(
    {
      ...signed,
      anchor: { ...freshAnchor, actor: sandboxWallet, owner: sandboxWallet },
    },
    sandboxDeclaration,
  );
  const verified = await verifyIssuedDocumentDigest(
    reference,
    digest,
    request,
    { now },
  );
  assert.equal(verified.status, "verified");
  assert.ok("documentType" in verified);
  assert.equal(verified.documentType, "bank-statement");
  assert.equal(verified.issuerIdentity.status, "demo");
  assert.equal(verified.issuerIdentity.name, demo.name);
  assert.equal(
    requests.filter((url) => url.pathname === issuerDeclarationPath).length,
    1,
  );
});

test("fails closed for spoofed signed names, actor, owner, network and mint timestamp", async () => {
  const signed = await sign(institution.name);
  for (const [candidate, anchor, dualAnchor, integrity] of [
    [
      signed,
      { ...freshAnchor, actor: wrongWallet },
      freshAnchor,
      "unavailable",
    ],
    [
      signed,
      { ...freshAnchor, owner: wrongWallet },
      freshAnchor,
      "unavailable",
    ],
    [
      signed,
      { ...freshAnchor, network: "dual-mainnet" },
      freshAnchor,
      "unavailable",
    ],
    [
      signed,
      freshAnchor,
      { ...freshAnchor, actor: wrongWallet },
      "unavailable",
    ],
    [
      signed,
      freshAnchor,
      { ...freshAnchor, owner: wrongWallet },
      "unavailable",
    ],
    [
      signed,
      freshAnchor,
      { ...freshAnchor, issuedAt: "2026-11-25T03:23:00.000Z" },
      "unavailable",
    ],
    [
      signed,
      { ...freshAnchor, issuedAt: "2026-11-31T03:22:53.000Z" },
      { ...freshAnchor, issuedAt: "2026-11-31T03:22:53.000Z" },
      "verified",
    ],
    [
      {
        ...signed,
        proof: { ...signed.proof, issuer: institution.name.toLowerCase() },
      },
      freshAnchor,
      freshAnchor,
      "unavailable",
    ],
    [
      await sign(institution.name.replace("Bank", "Bаnk")),
      freshAnchor,
      freshAnchor,
      "unavailable",
    ],
  ] as const) {
    const { request, requests } = await standIn(
      { ...candidate, anchor },
      undefined,
      dualAnchor,
    );
    const result = await verifyIssuedDocumentDigest(
      reference,
      digest,
      request,
      { entries: [institution], now },
    );
    assert.equal(result.status, integrity);
    assert.equal(result.issuerIdentity.status, "unverified");
    assert.equal(
      requests.some((url) => url.pathname === issuerDeclarationPath),
      false,
    );
  }
});

test("live authority fails closed without losing the confirmed file result", async () => {
  const signed = await sign(institution.name);
  const candidate = { ...signed, anchor: freshAnchor };
  const declaration = authorisation(institution);
  for (const [description, respond, expected] of [
    [
      "wrong schema",
      () => Response.json({ ...declaration, schema: "unknown" }),
      "unverified",
    ],
    [
      "name differs",
      () => Response.json({ ...declaration, issuer: "Lookalike Bank Limited" }),
      "unverified",
    ],
    [
      "wallet differs",
      () => Response.json({ ...declaration, wallet: wrongWallet }),
      "unverified",
    ],
    [
      "network differs",
      () => Response.json({ ...declaration, network: "dual-mainnet" }),
      "unverified",
    ],
    [
      "scope differs",
      () => Response.json({ ...declaration, scope: "proof-review" }),
      "unverified",
    ],
    [
      "v2 declaration includes an unrecognised field",
      () =>
        Response.json({
          ...declaration,
          documentTypes: ["certificate"],
        }),
      "unverified",
    ],
    [
      "v1 declaration includes malformed legacy metadata",
      () =>
        Response.json({
          ...declaration,
          schema: "signudoc-issuer-authorisation-v1",
          documentTypes: "certificate",
        }),
      "unverified",
    ],
    [
      "authority starts after mint",
      () =>
        Response.json({
          ...declaration,
          validFrom: "2026-11-26T00:00:00.000Z",
        }),
      "unverified",
    ],
    [
      "backdated declaration outside review",
      () =>
        Response.json({
          ...declaration,
          validFrom: "2026-11-01T00:00:00.000Z",
        }),
      "unverified",
    ],
    [
      "impossible date",
      () =>
        Response.json({
          ...declaration,
          validFrom: "2026-11-31T00:00:00.000Z",
        }),
      "unverified",
    ],
    [
      "revoked wallet",
      () => Response.json({ ...declaration, status: "revoked" }),
      "revoked",
    ],
    [
      "elapsed validity",
      () =>
        Response.json({
          ...declaration,
          validUntil: "2026-11-27T00:00:00.000Z",
        }),
      "expired",
    ],
    [
      "expires at current time",
      () =>
        Response.json({
          ...declaration,
          validUntil: new Date(now).toISOString(),
        }),
      "expired",
    ],
    [
      "redirect",
      () =>
        Response.redirect("https://lookalike.example" + issuerDeclarationPath),
      "unavailable",
    ],
    ["not found", () => new Response(null, { status: 404 }), "unavailable"],
    [
      "invalid media type",
      () => new Response(JSON.stringify(declaration)),
      "unavailable",
    ],
    [
      "incorrect JSON",
      () =>
        new Response("oops", {
          headers: { "Content-Type": "application/json" },
        }),
      "unavailable",
    ],
    [
      "oversize",
      () =>
        new Response(" ".repeat(17 * 1024) + JSON.stringify(declaration), {
          headers: { "Content-Type": "application/json" },
        }),
      "unavailable",
    ],
    [
      "network unavailable",
      () => {
        throw new Error("offline");
      },
      "unavailable",
    ],
  ] as const) {
    const { request } = await standIn(candidate, respond);
    const result = await verifyIssuedDocumentDigest(
      reference,
      digest,
      request,
      { entries: [institution], now },
    );
    assert.equal(result.status, "verified", description);
    assert.equal(result.issuerIdentity.status, expected, description);
  }
});

test("fictional Sandbox demos do not produce a verified legal organisation", async () => {
  const [demo] = reviewedIssuers;
  const signed = await sign(demo.name);
  const readback = await standIn(
    {
      ...signed,
      anchor: { ...freshAnchor, actor: sandboxWallet, owner: sandboxWallet },
    },
    () => Response.json(authorisation(demo)),
  );
  const result = await verifyIssuedDocumentDigest(
    reference,
    digest,
    readback.request,
    { now },
  );
  assert.equal(result.status, "verified");
  assert.equal(result.issuerIdentity.status, "demo");
  assert.equal(result.issuerIdentity.name, demo.name);
  assert.equal(result.issuerIdentity.register, undefined);

  const bundled = await standIn({
    key: issuerKey,
    proof: receipt,
    anchor: sandboxAnchor,
  });
  const original = await verifyIssuedDocumentDigest(
    receipt.reference,
    receipt.fileSha256,
    bundled.request,
  );
  assert.equal(original.issuerIdentity.status, "demo");
  assert.equal(original.issuerIdentity.name, legacyDocumentIssuer);
  const changed = await verifyIssuedDocumentDigest(
    receipt.reference,
    digest,
    bundled.request,
  );
  assert.equal(changed.status, "changed");
  assert.equal(changed.issuerIdentity.status, "unverified");
  assert.equal(changed.issuerIdentity.name, undefined);

  const legacyReference = "WCD-AB1234567890ABCDEF12";
  const legacyProof = await sign(legacyDocumentIssuer, null, legacyReference);
  const liveLegacy = await standIn({
    ...legacyProof,
    anchor: { ...freshAnchor, actor: sandboxWallet, owner: sandboxWallet },
  });
  const legacy = await verifyIssuedDocumentDigest(
    legacyReference,
    digest,
    liveLegacy.request,
    { now },
  );
  assert.equal(legacy.status, "verified");
  assert.equal(legacy.issuerIdentity.status, "unverified");
  assert.equal(
    liveLegacy.requests.some((url) => url.pathname === issuerDeclarationPath),
    false,
  );
});

test("new registry review cannot identify documents minted before the review", async () => {
  const signed = await sign(institution.name);
  const { request, requests } = await standIn({
    ...signed,
    anchor: freshAnchor,
  });
  const entries = [{ ...institution, reviewedAt: "2026-11-26T00:00:00.000Z" }];
  const result = await verifyIssuedDocumentDigest(reference, digest, request, {
    entries,
    now,
  });
  assert.equal(result.status, "verified");
  assert.equal(result.issuerIdentity.status, "unverified");
  assert.equal(
    requests.some((url) => url.pathname === issuerDeclarationPath),
    false,
  );
});

test("workspace admission requires the exact reviewed network, organisation and wallet", () => {
  assert.ok(findWorkspaceIssuer(institution, [institution], now));
  assert.equal(
    findWorkspaceIssuer(
      { ...institution, wallet: wrongWallet },
      [institution],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      { ...institution, organizationId: "e".repeat(24) },
      [institution],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      { ...institution, network: "dual-mainnet" },
      [institution],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      institution,
      [{ ...institution, status: "revoked" }],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      institution,
      [{ ...institution, name: legacyDocumentIssuer }],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      { ...institution, wallet: sandboxWallet },
      [{ ...institution, wallet: sandboxWallet }],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      { ...institution, wallet: sandboxAnchor.actor },
      [{ ...institution, wallet: sandboxAnchor.actor.toLowerCase() }],
      now,
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      institution,
      [institution],
      Date.parse(institution.validUntil),
    ),
    null,
  );
  assert.equal(
    findWorkspaceIssuer(
      institution,
      [
        institution,
        {
          ...institution,
          name: institution.name.toUpperCase(),
          organizationId: "4".repeat(24),
        },
      ],
      now,
    ),
    null,
  );
});

test("verifies an issuer-held PDF from its shared reference without uploading it", async () => {
  const file = new File(["%PDF-1.7\nExact original bytes\n%%EOF"], "local.pdf");
  const fileSha256 = createHash("sha256")
    .update(Buffer.from(await file.arrayBuffer()))
    .digest("hex");
  const evidence = {
    ...(await sign(institution.name, "certificate", reference, fileSha256)),
    anchor: freshAnchor,
  };
  const portable = await standIn({ ...evidence, issuerHeld: true });
  const stored = await standIn(evidence);
  const policy = { entries: [institution], now, expectedReference: reference };
  assert.equal(
    (await verifyDocument(file, portable.request, policy)).status,
    "verified",
  );
  assert.equal(
    (
      await verifyDocument(file, portable.request, {
        entries: [institution],
        now,
      })
    ).status,
    "unknown",
  );
  assert.equal(
    (await verifyDocument(file, stored.request, policy)).status,
    "unknown",
  );
  const edited = new File(["%PDF-1.7\nEdited bytes\n%%EOF"], "local.pdf");
  const changed = await verifyDocument(edited, portable.request, {
    ...policy,
    includeFingerprints: true,
  });
  assert.equal(changed.status, "changed");
  assert.ok("issuedFileSha256" in changed);
  assert.equal(changed.issuedFileSha256, fileSha256);
  assert.equal(
    changed.fileSha256,
    createHash("sha256")
      .update(Buffer.from(await edited.arrayBuffer()))
      .digest("hex"),
  );
  const unrelated = new File(
    ["%PDF-1.7\nSDOC-FEDCBA0987654321FEDC\n%%EOF"],
    "other.pdf",
  );
  assert.equal(
    (await verifyDocument(unrelated, portable.request, policy)).status,
    "wrong-document",
  );
});

test("checks exact JPEG and PNG bytes with the holder's link and preserves the proof boundary", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jg6gAAAAASUVORK5CYII=",
    "base64",
  );
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==",
    "base64",
  );
  const policy = { entries: [institution], now, expectedReference: reference };
  for (const [bytes, fileType, documentType] of [
    [png, "image/png", "rental-condition"],
    [jpeg, "image/jpeg", "image-licence"],
  ] as const) {
    // An image suffix can contain text that looks like an embedded PDF reference.
    // The checker identifies the original by its bytes and trusts only the shared link.
    const original = Buffer.concat([bytes, Buffer.from(`%PDF-1.7 ${reference}`)]);
    const file = new File([original], "original.pdf", { type: "application/pdf" });
    const fileSha256 = createHash("sha256").update(original).digest("hex");
    const { key, proof } = await signReceiptDigest(fileSha256, {
      issuer: institution.name,
      reference,
      documentType,
    });
    const { requests, request } = await standIn({
      key, proof, anchor: freshAnchor, issuerHeld: true,
    });

    assert.equal(detectIssuanceFileType(original), fileType);
    assert.equal((await verifyDocument(file, request, {})).status, "unknown");
    assert.equal(requests.length, 0);
    const unsupported = await verifyDocument(
      new File(["not an image"], "spoof.jpg", { type: "image/jpeg" }),
      request,
      policy,
    );
    assert.equal(unsupported.status, "unknown");
    assert.equal(requests.length, 0);

    const verified = await verifyDocument(file, request, policy);
    assert.equal(verified.status, "verified");
    assert.ok("record" in verified);
    assert.equal(verified.record.objectId, freshAnchor.objectId);
    assert.equal(verified.record.actionId, freshAnchor.actionId);
    assert.equal(verified.documentType, documentType);
    assert.equal(verified.receiptSignatureSuite, hybridSignatureSuite);
    assert.equal(verified.issuerIdentity.status, "verified");
    assert.equal(
      await verifyReceipt(key, { ...proof, documentType: "art-certificate" }, institution.name),
      false,
    );

    const edited = await verifyDocument(new File([bytes], "edited.png"), request, policy);
    assert.equal(edited.status, "changed");
    assert.equal(edited.issuerIdentity.status, "unverified");
    assert.equal(edited.documentStatus.status, "unavailable");
  }
});

test("workspace-bound Sandbox receipts use local lookup and require signed identity and exact Dual readback", async () => {
  const receiptOrigin = "http://127.0.0.1:4401";
  const workspace = { organizationId: institution.organizationId, wallet: institution.wallet };
  const anchor = { ...freshAnchor, ...workspace, network: sandboxNetwork };
  const signed = await signReceiptDigest(digest, {
    issuer: sandboxWorkspaceIssuerName,
    reference,
    documentType: "certificate",
    sandboxWorkspace: workspace,
  });
  assert.equal(signed.proof.receiptVersion, sandboxWorkspaceReceiptVersion);
  const evidence = { ...signed, anchor, issuerHeld: true as const };
  const dual = await standIn(evidence);
  const origins: string[] = [];
  function fromInstallation(candidate: unknown, dualFetch = dual.request): typeof fetch {
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      origins.push(url.origin);
      if (url.origin === receiptOrigin) {
        assert.equal(url.pathname, `/api/verify/statement/${reference}`);
        assert.equal(init?.credentials, "omit");
        assert.equal(url.search, url.searchParams.has("network") ? "?network=mainnet" : "");
        return Response.json(candidate);
      }
      assert.equal(url.origin, "https://api-sandbox.dual.network");
      return dualFetch(input, init);
    };
  }
  const policy = { receiptOrigin };
  const verified = await verifyDocument(fakePdf, fromInstallation(evidence), policy);
  assert.equal(verified.status, "verified");
  assert.equal(verified.issuerIdentity.status, "demo");
  assert.equal(verified.issuerIdentity.wallet, workspace.wallet);
  assert.deepEqual(origins, [receiptOrigin, ...Array(3).fill("https://api-sandbox.dual.network")]);
  assert.equal(await verifyReceipt(signed.key, signed.proof, sandboxWorkspaceIssuerName), true);

  const organizationId = "0".repeat(24);
  for (const candidate of [
    { ...evidence, anchor: { ...anchor, organizationId } },
    { ...evidence, anchor: { ...anchor, actor: wrongWallet } },
    {
      ...evidence,
      proof: { ...signed.proof, sandboxWorkspace: { ...workspace, organizationId } },
      anchor: { ...anchor, organizationId },
    },
    {
      ...evidence,
      proof: { ...signed.proof, sandboxWorkspace: { ...workspace, wallet: wrongWallet } },
      anchor: { ...anchor, actor: wrongWallet, owner: wrongWallet },
    },
    {
      ...evidence,
      proof: { ...signed.proof, receiptVersion: 3 },
    },
  ]) {
    assert.equal((await verifyDocument(fakePdf, fromInstallation(candidate), policy)).status, "unavailable");
  }

  const wrongReadback = await standIn(evidence, undefined, { ...anchor, actor: wrongWallet });
  assert.equal(
    (await verifyDocument(fakePdf, fromInstallation(evidence, wrongReadback.request), policy)).status,
    "unavailable",
  );

  const forgedMainnet = {
    ...evidence,
    anchor: { ...anchor, network: mainnetNetwork },
    registration: { ...mainnetDemo, name: sandboxWorkspaceIssuerName, ...workspace },
  };
  assert.equal(
    (await verifyDocument(fakePdf, fromInstallation(forgedMainnet), { ...policy, network: mainnetNetwork })).status,
    "unavailable",
  );

  const unknown = await verifyDocument(fakePdf, async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, receiptOrigin);
    return new Response(null, { status: 404 });
  }, policy);
  assert.equal(unknown.status, "unknown");
});
