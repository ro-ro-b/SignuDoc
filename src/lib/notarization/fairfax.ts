import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { acts, orgId } from "./settings.ts";
import { readLimitedBody } from "../utils/limited-body.ts";

// The Business API and its key always stay on the Fairfax origin. Provider
// responses can include private asset URLs, identity data and access tokens.
const origin = "https://api.fairfax.proof.com";
export const txId = z.string().regex(/^ot_[a-zA-Z0-9-]{1,100}$/);
const docId = z.string().regex(/^do_[a-zA-Z0-9-]{1,100}$/);
const recordId = z.string().regex(/^me_[a-zA-Z0-9-]{1,100}$/);
const signerId = z.string().regex(/^oc_[a-zA-Z0-9-]{1,100}$/);
const text = z.string().min(1).max(500).regex(/\S/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const maxQaPdfBytes = 8 * 1024 * 1024;
const sum = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const fairfaxBinding = z
  .object({
    organizationId: orgId,
    transactionId: txId,
    externalId: text,
    signerId,
    signerEmail: z.email(),
    documentId: docId,
    trackingId: text.nullable(),
    sourceSha256: sha256,
    notaryName: text,
    notaryRegistration: text,
    act: acts,
  })
  .strict();
export type FairfaxBinding = z.infer<typeof fairfaxBinding>;
export type FairfaxPhase = "draft" | "sent" | "completed";
const transactionSigner = z.object({
  signer_id: signerId,
  email: z.email(),
  signing_status: z.string(),
});
const documentInfo = z.object({
  id: docId,
  tracking_id: text.nullish(),
  processing_state: z.literal("done"),
  requirement: z.literal("notarization"),
  bundle_position: z.literal(0),
  completion_state: z.string(),
});
const meetingLink = z.union([
  recordId,
  z.object({ id: recordId }).transform((v) => v.id),
]);
export const transaction = z.object({
  id: txId,
  organization_id: orgId,
  external_id: text,
  status: z.string(),
  cc_recipient_emails: z.tuple([]),
  attachments: z.tuple([]),
  recipient_details_config: z.tuple([]),
  cosigner_info: z.null().optional(),
  signers: z.tuple([transactionSigner]),
  signer_info: transactionSigner,
  documents: z.tuple([documentInfo]),
  detailed_status: z.string(),
  notarization_record: meetingLink.nullish(),
  notarization_records: z.array(meetingLink).optional(),
});
const downloadedDocument = documentInfo.extend({
  data: z.string(),
  final_document_url: z.string().nullish(),
});
const meetingSigner = z.object({ email: z.email() });
const trackingEvidence = z.object({
  tracking_id: text.nullish(),
  document_url: z.string(),
  notarial_acts: z.array(acts).optional(),
  notorial_acts: z.array(acts).optional(),
});
const meeting = z.object({
  id: recordId,
  notary_name: text,
  notary_registration: text,
  notary_source: z.literal("In-house notary"),
  meeting_start: z.iso.datetime({ offset: true }),
  meeting_end: z.iso.datetime({ offset: true }),
  signer_info: meetingSigner,
  signers: z.tuple([meetingSigner]),
  notarized_documents: z.tuple([trackingEvidence]),
  cosigner_info: z.null().optional(),
  witnesses: z.tuple([]).optional(),
});

export class FairfaxReadbackError extends Error {}
function requireMatch(ok: unknown, message: string): asserts ok {
  if (!ok) throw new FairfaxReadbackError(message);
}
function checked<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  requireMatch(
    parsed.success,
    `Fairfax ${label} did not match the required evidence.`,
  );
  return parsed.data;
}
function sameFinalAsset(a: string | null | undefined, b: string) {
  // S3 signs each URL separately. Bucket, object key and object version bind
  // the asset. No returned URL, including either asset URL, is ever requested.
  if (!a) return false;
  try {
    const left = new URL(a),
      right = new URL(b);
    return (
      [left, right].every(
        (u) =>
          u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.port &&
          !u.hash &&
          /^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(
            u.hostname,
          ) &&
          u.pathname.length > 1 &&
          u.searchParams.getAll("versionId").length <= 1,
      ) &&
      left.origin === right.origin &&
      left.pathname === right.pathname &&
      left.searchParams.get("versionId") === right.searchParams.get("versionId")
    );
  } catch {
    return false;
  }
}
async function pdfBytes(encoded: string, expected: string) {
  // Buffer's decoder accepts partial/invalid base64, so round-trip it.
  requireMatch(
    encoded.length > 0 && encoded.length <= Math.ceil(maxQaPdfBytes / 3) * 4,
    "Fairfax document exceeds the QA size limit or is empty.",
  );
  const bytes = Buffer.from(encoded, "base64");
  requireMatch(
    bytes.length <= maxQaPdfBytes &&
      bytes.toString("base64") === encoded &&
      bytes.subarray(0, 5).toString("ascii") === "%PDF-" &&
      sum(bytes) === expected,
    "Fairfax PDF bytes differ from the reviewed file.",
  );
  let pages = 0;
  try {
    pages = (
      await PDFDocument.load(bytes, {
        throwOnInvalidObject: true,
        updateMetadata: false,
      })
    ).getPageCount();
  } catch {
    /* fixed error below */
  }
  requireMatch(pages > 0, "Fairfax returned an unreadable QA PDF.");
  return bytes.length;
}
export function fairfaxTransport(key: string, fetchImpl = fetch) {
  const signal = AbortSignal.timeout(25000);
  async function request(
    path: string,
    limit = 1024 * 1024,
    body?: string,
  ): Promise<unknown> {
    try {
      const url = new URL(path, origin);
      requireMatch(
        url.origin === origin &&
          !url.username &&
          !url.password &&
          !url.hash &&
          url.pathname.startsWith("/v1/") &&
          (body === undefined || url.pathname === "/v1/transactions"),
        "Unexpected Fairfax endpoint.",
      );
      const response = await fetchImpl(url.href, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body }),
        headers: {
          ApiKey: key,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        cache: "no-store",
        redirect: "error",
        signal,
      });
      requireMatch(
        (response.status === 200 ||
          (body !== undefined && response.status === 201)) &&
          response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() === "application/json",
        "Fairfax returned an unavailable or unexpected response.",
      );
      const bytes = await readLimitedBody(response, limit);
      requireMatch(bytes, "Fairfax response exceeds the QA size limit.");
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch (error) {
      if (error instanceof FairfaxReadbackError) throw error;
      throw new FairfaxReadbackError(
        "Fairfax readback is unavailable or unreadable.",
      );
    }
  }
  return request;
}
/** Read-only check. The caller supplies the original private journal and the
 * digest of the independently held PDF for the requested phase. This function
 * does not authorize a send, complete an agreement or produce a Dual receipt. */
export async function verifyFairfaxPdf(
  input: {
    binding: FairfaxBinding;
    phase: FairfaxPhase;
    expectedPdfSha256: string;
    key: string;
  },
  fetchImpl = fetch,
) {
  const bind = checked(fairfaxBinding, input.binding, "binding");
  const phase = checked(
    z.enum(["draft", "sent", "completed"]),
    input.phase,
    "phase",
  );
  checked(sha256, input.expectedPdfSha256, "PDF digest");
  requireMatch(
    input.key.trim() &&
      (phase !== "completed"
        ? input.expectedPdfSha256 === bind.sourceSha256
        : input.expectedPdfSha256 !== bind.sourceSha256),
    "The reviewed source and requested PDF phase are inconsistent.",
  );
  const get = fairfaxTransport(input.key, fetchImpl);
  const org = checked(
    z.object({ id: orgId }),
    await get("/v1/organization"),
    "organization",
  );
  requireMatch(
    org.id === bind.organizationId,
    "Fairfax organization does not match the reviewed account.",
  );
  const path = `/v1/transactions/${bind.transactionId}`;
  const tx = checked(
    transaction,
    await get(path + "?document_url_version=v1"),
    "transaction",
  );
  const signer = tx.signers[0],
    document = tx.documents[0];
  requireMatch(
    tx.id === bind.transactionId &&
      tx.organization_id === bind.organizationId &&
      tx.external_id === bind.externalId &&
      [signer, tx.signer_info].every(
        (s) =>
          s.email === bind.signerEmail &&
          s.signer_id === bind.signerId &&
          s.signing_status ===
            (phase !== "completed" ? "incomplete" : "complete"),
      ) &&
      document.id === bind.documentId &&
      (document.tracking_id ?? null) === bind.trackingId,
    "Fairfax transaction, signer or document differs from the reviewed binding.",
  );
  const ids = tx.notarization_records;
  const expectedState = phase !== "completed" ? "incomplete" : "complete";
  requireMatch(
    document.completion_state === expectedState &&
      (phase === "sent"
        ? ["sent", "received"].includes(tx.status) &&
          ["sent_to_signer", "viewed", "meeting_in_progress"].includes(
            tx.detailed_status,
          )
        : tx.status === (phase === "draft" ? "started" : "completed") &&
          tx.detailed_status === (phase === "draft" ? "draft" : "complete")),
    "Fairfax transaction has not reached the required state.",
  );
  let meetingDocumentUrl: string | undefined;
  let meetingId: string | undefined;
  let meetingTimes: { meetingStart: string; meetingEnd: string } | undefined;
  if (phase !== "completed") {
    requireMatch(
      !tx.notarization_record && !ids?.length,
      "The draft already has a meeting record.",
    );
  } else {
    meetingId = tx.notarization_record ?? ids?.[0];
    requireMatch(
      meetingId &&
        (ids === undefined || (ids.length === 1 && ids[0] === meetingId)),
      "Fairfax did not return one unambiguous meeting.",
    );
    const m = checked(
      meeting,
      await get(
        `/v1/notarization_records/${meetingId}?document_url_version=v1`,
      ),
      "meeting record",
    );
    const doc = m.notarized_documents[0];
    // The object guide and OpenAPI use different spellings. Either must
    // contain the single reviewed act; if both are present both must agree.
    const variants = [doc.notarial_acts, doc.notorial_acts].filter(
      (v) => v !== undefined,
    );
    requireMatch(
      m.id === meetingId &&
        m.notary_name === bind.notaryName &&
        m.notary_registration === bind.notaryRegistration &&
        Date.parse(m.meeting_start) < Date.parse(m.meeting_end) &&
        [m.signer_info, m.signers[0]].every(
          (s) => s.email === bind.signerEmail,
        ) &&
        (doc.tracking_id ?? null) === bind.trackingId &&
        variants.length &&
        variants.every((a) => a.length === 1 && a[0] === bind.act),
      "Fairfax meeting, notary, document or notarial act differs from the reviewed binding.",
    );
    meetingDocumentUrl = doc.document_url;
    meetingTimes = { meetingStart: m.meeting_start, meetingEnd: m.meeting_end };
  }
  const doc = checked(
    downloadedDocument,
    await get(
      `${path}/documents/${bind.documentId}?encoding=base64&document_url_version=v1`,
      Math.ceil(maxQaPdfBytes / 3) * 4 + 256 * 1024,
    ),
    "document readback",
  );
  requireMatch(
    doc.id === bind.documentId &&
      (doc.tracking_id ?? null) === bind.trackingId &&
      doc.completion_state === expectedState &&
      (phase !== "completed" ||
        (meetingDocumentUrl &&
          sameFinalAsset(doc.final_document_url, meetingDocumentUrl))),
    "Fairfax document does not match the transaction and meeting asset.",
  );
  const byteLength = await pdfBytes(doc.data, input.expectedPdfSha256);
  return {
    provider: "Proof Fairfax" as const,
    phase,
    organizationId: org.id,
    transactionId: tx.id,
    documentId: doc.id,
    ...(meetingId ? { meetingId, ...meetingTimes } : {}),
    pdfSha256: input.expectedPdfSha256,
    byteLength,
  };
}
