import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import {
  FairfaxReadbackError,
  verifyFairfaxPdf,
  type FairfaxPhase,
} from "./fairfax.ts";

const digest = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
async function pdf(label: string) {
  const d = await PDFDocument.create();
  d.addPage().drawText(label);
  return Buffer.from(await d.save());
}
const source = await pdf("Source fixture"),
  final = await pdf("Final fixture");
const binding = {
  organizationId: "or_fixture",
  transactionId: "ot_fixture",
  externalId: "local-case",
  signerId: "oc_fixture",
  signerEmail: "guest@example.invalid",
  documentId: "do_fixture",
  trackingId: "private-file-1",
  sourceSha256: digest(source),
  notaryName: "Fixture Notary",
  notaryRegistration: "Fixture registration",
  act: "jurat" as const,
};
const key = "memory-only-test-value";
const asset = "https://example-documents.s3.amazonaws.com/done/fixture.pdf";
function fixture(phase: FairfaxPhase = "completed") {
  const completed = phase === "completed";
  const signer = {
    signer_id: binding.signerId,
    email: binding.signerEmail,
    signing_status: completed ? "complete" : "incomplete",
  };
  const metadata = {
    id: binding.documentId,
    tracking_id: binding.trackingId,
    processing_state: "done",
    requirement: "notarization",
    bundle_position: 0,
    completion_state: completed ? "complete" : "incomplete",
  };
  const docProof: {
    tracking_id: string;
    notarial_acts?: string[];
    notorial_acts?: string[];
    document_url: string;
  } = {
    tracking_id: binding.trackingId,
    notarial_acts: ["jurat"],
    document_url: asset + "?X-Amz-Signature=meeting-fixture",
  };
  const tx = {
    id: binding.transactionId,
    organization_id: binding.organizationId,
    external_id: binding.externalId,
    status: completed ? "completed" : "started",
    detailed_status: completed ? "complete" : "draft",
    cc_recipient_emails: [] as unknown[],
    attachments: [] as unknown[],
    recipient_details_config: [] as unknown[],
    signers: [{ ...signer }],
    signer_info: { ...signer },
    documents: [{ ...metadata }],
    notarization_record: completed ? "me_fixture" : null,
    notarization_records: (completed ? [{ id: "me_fixture" }] : []) as (
      string | { id: string }
    )[],
  };
  const meeting = {
    id: "me_fixture",
    meeting_start: "2026-01-01T10:00:00Z",
    meeting_end: "2026-01-01T10:05:00Z",
    notary_name: binding.notaryName,
    notary_registration: binding.notaryRegistration,
    notary_source: "In-house notary",
    signer_info: { email: binding.signerEmail },
    signers: [{ email: binding.signerEmail }],
    notarized_documents: [docProof],
    verification_credentials: { retrieval_pin: "private-pin" },
    video_url: "https://example.invalid/private-video",
  };
  const org = { id: binding.organizationId };
  const doc = {
    ...metadata,
    data: (completed ? final : source).toString("base64"),
    final_document_url: completed
      ? asset + "?X-Amz-Signature=document-fixture"
      : null,
  };
  const responses: Record<string, unknown> = {
    "/v1/organization": org,
    "/v1/transactions/ot_fixture?document_url_version=v1": tx,
    "/v1/notarization_records/me_fixture?document_url_version=v1": meeting,
    "/v1/transactions/ot_fixture/documents/do_fixture?encoding=base64&document_url_version=v1":
      doc,
  };
  const calls: string[] = [];
  const transport: typeof fetch = async (req, init) => {
    const url = new URL(String(req));
    assert.equal(url.origin, "https://api.fairfax.proof.com");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).get("ApiKey"), key);
    const path = url.pathname + url.search;
    assert.ok(Object.hasOwn(responses, path));
    calls.push(path);
    return Response.json(responses[path]);
  };
  const input = {
    binding: { ...binding },
    key,
    phase,
    expectedPdfSha256: completed ? digest(final) : digest(source),
  };
  const run = () => verifyFairfaxPdf(input, transport);
  return { input, org, tx, meeting, docProof, doc, calls, run, responses };
}

test("draft verifies the reviewed source PDF and completed verifies the independent final PDF with one meeting; only safe references are returned", async () => {
  for (const phase of ["draft", "completed"] as const) {
    const f = fixture(phase),
      result = await f.run();
    assert.deepEqual(result, {
      provider: "Proof Fairfax",
      phase,
      organizationId: binding.organizationId,
      transactionId: binding.transactionId,
      documentId: binding.documentId,
      ...(phase === "completed"
        ? {
            meetingId: "me_fixture",
            meetingStart: "2026-01-01T10:00:00Z",
            meetingEnd: "2026-01-01T10:05:00Z",
          }
        : {}),
      pdfSha256: f.input.expectedPdfSha256,
      byteLength: (phase === "completed" ? final : source).length,
    });
    assert.equal(f.calls.length, phase === "draft" ? 3 : 4);
    assert.equal(f.calls.length, new Set(f.calls).size);
  }
});
test("either documented spelling is accepted when the one expected act is unambiguous", async () => {
  const f = fixture();
  delete f.docProof.notarial_acts;
  f.docProof.notorial_acts = ["jurat"];
  f.tx.notarization_records = ["me_fixture"];
  assert.equal((await f.run()).meetingId, "me_fixture");
});
const failures: [string, (f: ReturnType<typeof fixture>) => void][] = [
  [
    "unexpected copy recipient",
    (f) => {
      f.tx.cc_recipient_emails.push({ email: "extra@example.invalid" });
    },
  ],
  [
    "unexpected attachment",
    (f) => {
      f.tx.attachments.push("extra");
    },
  ],
  [
    "extra recipient configuration",
    (f) => {
      f.tx.recipient_details_config.push({});
    },
  ],
  [
    "wrong organization",
    (f) => {
      f.org.id = "or_other";
    },
  ],
  [
    "wrong transaction",
    (f) => {
      f.tx.id = "ot_other";
    },
  ],
  [
    "wrong external reference",
    (f) => {
      f.tx.external_id = "another case";
    },
  ],
  [
    "wrong transaction's organization",
    (f) => {
      f.tx.organization_id = "or_other";
    },
  ],
  [
    "extra guest",
    (f) => {
      f.tx.signers.push({ ...f.tx.signer_info });
    },
  ],
  [
    "changed signing address",
    (f) => {
      f.tx.signer_info.email = "other@example.invalid";
    },
  ],
  [
    "changed signer ID",
    (f) => {
      f.tx.signers[0]!.signer_id = "oc_other";
    },
  ],
  [
    "incomplete signature",
    (f) => {
      f.tx.signers[0]!.signing_status = "in_progress";
    },
  ],
  [
    "extra document",
    (f) => {
      f.tx.documents.push({ ...f.tx.documents[0]! });
    },
  ],
  [
    "wrong requirement",
    (f) => {
      f.tx.documents[0]!.requirement = "esign";
    },
  ],
  [
    "document not processed",
    (f) => {
      f.tx.documents[0]!.processing_state = "pending";
    },
  ],
  [
    "wrong tracking ID",
    (f) => {
      f.tx.documents[0]!.tracking_id = "other";
    },
  ],
  [
    "rejections",
    (f) => {
      f.tx.status = "completed_with_rejections";
    },
  ],
  [
    "pending payment",
    (f) => {
      f.tx.detailed_status = "awaiting_payment";
    },
  ],
  [
    "status without meeting",
    (f) => {
      f.tx.notarization_record = null;
      f.tx.notarization_records = [];
    },
  ],
  [
    "conflicting meeting IDs",
    (f) => {
      f.tx.notarization_records = ["me_other"];
    },
  ],
  [
    "multiple meetings",
    (f) => {
      f.tx.notarization_records.push("me_other");
    },
  ],
  [
    "wrong meeting",
    (f) => {
      f.meeting.id = "me_other";
    },
  ],
  [
    "wrong notary",
    (f) => {
      f.meeting.notary_name = "Another";
    },
  ],
  [
    "wrong registration",
    (f) => {
      f.meeting.notary_registration = "other";
    },
  ],
  [
    "network notary",
    (f) => {
      f.meeting.notary_source = "Notarize Network";
    },
  ],
  [
    "invalid chronology",
    (f) => {
      f.meeting.meeting_end = f.meeting.meeting_start;
    },
  ],
  [
    "wrong meeting signer",
    (f) => {
      f.meeting.signers[0]!.email = "other@example.invalid";
    },
  ],
  [
    "wrong meeting document",
    (f) => {
      f.docProof.tracking_id = "other";
    },
  ],
  [
    "empty acts",
    (f) => {
      f.docProof.notarial_acts = [];
    },
  ],
  [
    "conflicting act spellings",
    (f) => {
      f.docProof.notorial_acts = ["acknowledgement"];
    },
  ],
  [
    "second document act",
    (f) => {
      f.docProof.notarial_acts!.push("jurat");
    },
  ],
  [
    "supplied URLs point to different files",
    (f) => {
      f.docProof.document_url = asset + "2";
    },
  ],
  [
    "empty meeting URL",
    (f) => {
      f.docProof.document_url = "";
    },
  ],
  [
    "different object versions",
    (f) => {
      f.docProof.document_url = asset + "?versionId=other";
    },
  ],
  [
    "arbitrary third-party asset",
    (f) => {
      f.docProof.document_url = f.doc.final_document_url =
        "https://example.invalid/final.pdf";
    },
  ],
  [
    "wrong final ID",
    (f) => {
      f.doc.id = "do_other";
    },
  ],
  [
    "wrong final tracking ID",
    (f) => {
      f.doc.tracking_id = "other";
    },
  ],
  [
    "ambiguous base64",
    (f) => {
      f.doc.data += "?";
    },
  ],
  [
    "source substituted as final",
    (f) => {
      f.doc.data = source.toString("base64");
    },
  ],
  [
    "accepted digest equals original",
    (f) => {
      f.input.expectedPdfSha256 = binding.sourceSha256;
    },
  ],
  [
    "unparseable bytes",
    (f) => {
      const b = Buffer.from("%PDF-1.7\ninvalid");
      f.doc.data = b.toString("base64");
      f.input.expectedPdfSha256 = digest(b);
    },
  ],
];
for (const [label, change] of failures)
  test(`refuses ${label}`, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(f.run, FairfaxReadbackError);
  });
test("rejects bad bindings before opening a network connection", async () => {
  const f = fixture();
  f.input.binding.transactionId = "ot_fixture/../../escaped";
  await assert.rejects(f.run, FairfaxReadbackError);
  assert.equal(f.calls.length, 0);
});
test("wrong account stops before any private transaction is requested", async () => {
  const f = fixture();
  f.org.id = "or_other";
  await assert.rejects(f.run, FairfaxReadbackError);
  assert.deepEqual(f.calls, ["/v1/organization"]);
});
test("rejects source replay, completed meetings and a changed independent file in draft phase", async () => {
  const f = fixture("draft");
  f.tx.notarization_records.push("me_other");
  await assert.rejects(f.run, FairfaxReadbackError);
  const g = fixture("draft");
  g.input.expectedPdfSha256 = digest(final);
  await assert.rejects(g.run, FairfaxReadbackError);
  assert.equal(g.calls.length, 0);
});
test("redirects, oversized replies, interrupted reads and non-JSON errors fail without disclosing provider data", async () => {
  const f = fixture();
  const replies: (() => Response)[] = [
    () => Response.redirect("https://example.invalid/private", 302),
    () => new Response("private-error", { status: 500 }),
    () =>
      new Response("private-error", {
        headers: { "content-type": "application/json" },
      }),
    () => Response.json({ private: "x".repeat(1024 * 1024) }),
    () => {
      throw new Error("private-error");
    },
  ];
  for (const reply of replies)
    await assert.rejects(
      () => verifyFairfaxPdf(f.input, async () => reply()),
      (e) =>
        e instanceof FairfaxReadbackError && !String(e).includes("private"),
    );
});

test("one-call provider sends the exact approved base64 payload to Fairfax and binds the processed source without an external document tracking field", async () => {
  const { fairfaxProvider, reviewedRequest } = await import("./case.ts");
  const { configured } = await import("./settings.ts");
  const policy = {
    caseId: "a696b604-af05-40e9-9984-98edd98cbb61",
    workspaceId: "QA workspace",
    organizationId: binding.organizationId,
    signerEmail: binding.signerEmail,
    sourceSha256: binding.sourceSha256,
    notaryName: binding.notaryName,
    notaryRegistration: binding.notaryRegistration,
    act: binding.act,
  };
  const f = fixture("sent");
  f.tx.status = "sent";
  f.tx.detailed_status = "sent_to_signer";
  f.tx.external_id = policy.caseId;
  // This public request contract does not require a tracking ID to be set.
  Reflect.deleteProperty(f.tx.documents[0]!, "tracking_id");
  Reflect.deleteProperty(f.doc, "tracking_id");
  let posts = 0;
  const wire = await reviewedRequest(policy, source.toString("base64"));
  const provider = fairfaxProvider(key, async (req, init) => {
    const url = new URL(String(req));
    assert.equal(url.origin, "https://api.fairfax.proof.com");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("ApiKey"), key);
    if (init?.method === "POST") {
      posts++;
      assert.equal(url.pathname, "/v1/transactions");
      assert.equal(init.body, wire);
      const body = JSON.parse(wire);
      assert.equal(body.draft, false);
      assert.deepEqual(body.documents, [
        { requirement: "notarization", resource: source.toString("base64") },
      ]);
      assert.deepEqual(body.signers, [{ email: policy.signerEmail }]);
      return Response.json({ id: binding.transactionId }, { status: 201 });
    }
    return Response.json(f.responses[url.pathname + url.search]);
  });
  assert.equal(
    configured({
      SIGNUDOC_FAIRFAX_CASE_JSON: JSON.stringify(policy),
      SIGNUDOC_FAIRFAX_KEY: key,
    }),
    null,
  );
  assert.equal(
    configured({
      SIGNUDOC_FAIRFAX_ENABLED: "1",
      SIGNUDOC_FAIRFAX_CASE_JSON: "{}",
      SIGNUDOC_FAIRFAX_KEY: key,
    }),
    null,
  );
  await provider.account(policy);
  const id = await provider.send(wire);
  const b = await provider.bind(policy, id);
  assert.equal(b.trackingId, null);
  assert.equal(
    (await provider.verify(b, "sent", binding.sourceSha256)).pdfSha256,
    binding.sourceSha256,
  );
  assert.equal(posts, 1);
  await assert.rejects(() => reviewedRequest(policy, final.toString("base64")));
});
