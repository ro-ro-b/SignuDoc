import { createHash } from "node:crypto";
import { orgId, type Policy } from "./settings.ts";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  fairfaxTransport,
  transaction,
  txId,
  verifyFairfaxPdf,
  type FairfaxBinding,
} from "./fairfax.ts";

export const sha = (s: string | Uint8Array) =>
  createHash("sha256").update(s).digest("hex");
export const maxSource = 1024 * 1024;
export async function reviewedRequest(policy: Policy, encoded: string) {
  if (!encoded || encoded.length > Math.ceil(maxSource / 3) * 4)
    throw new Error("Invalid QA source");
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.length > maxSource ||
    bytes.toString("base64") !== encoded ||
    bytes.subarray(0, 5).toString() !== "%PDF-" ||
    sha(bytes) !== policy.sourceSha256
  )
    throw new Error("Invalid QA source");
  const pdf = await PDFDocument.load(bytes, {
    updateMetadata: false,
    throwOnInvalidObject: true,
  });
  if (!pdf.getPageCount()) throw new Error("Invalid QA source");
  return canonicalJson({
    draft: false,
    external_id: policy.caseId,
    payer: "sender",
    suppress_email: false,
    require_new_signer_verification: true,
    signers: [{ email: policy.signerEmail }],
    documents: [{ resource: encoded, requirement: "notarization" }],
  });
}
export function fairfaxProvider(key: string, fetchImpl = fetch) {
  // Make each independent HTTP operation bounded, including reading its body.
  const read = (path: string, body?: string) =>
    fairfaxTransport(key, fetchImpl)(path, 1024 * 1024, body);
  return {
    async account(p: Policy) {
      const r = z.object({ id: orgId }).parse(await read("/v1/organization"));
      if (r.id !== p.organizationId)
        throw new Error("Wrong Fairfax organization");
    },
    async send(body: string) {
      return z
        .object({ id: txId })
        .parse(await read("/v1/transactions?document_url_version=v1", body)).id;
    },
    async bind(p: Policy, id: string): Promise<FairfaxBinding> {
      txId.parse(id);
      const tx = transaction.parse(
        await read(`/v1/transactions/${id}?document_url_version=v1`),
      );
      if (
        tx.id !== id ||
        tx.organization_id !== p.organizationId ||
        tx.external_id !== p.caseId ||
        tx.signers[0].email !== p.signerEmail ||
        tx.signer_info.email !== p.signerEmail ||
        tx.signer_info.signer_id !== tx.signers[0].signer_id ||
        tx.documents[0].tracking_id != null
      )
        throw new Error("Wrong transaction");
      return {
        organizationId: p.organizationId,
        transactionId: id,
        externalId: p.caseId,
        signerId: tx.signers[0].signer_id,
        signerEmail: p.signerEmail,
        documentId: tx.documents[0].id,
        trackingId: null,
        sourceSha256: p.sourceSha256,
        notaryName: p.notaryName,
        notaryRegistration: p.notaryRegistration,
        act: p.act,
      } satisfies FairfaxBinding;
    },
    async verify(
      binding: FairfaxBinding,
      phase: "sent" | "completed",
      expectedPdfSha256: string,
    ) {
      return verifyFairfaxPdf(
        { binding, phase, expectedPdfSha256, key },
        fetchImpl,
      );
    },
  };
}
export type Provider = ReturnType<typeof fairfaxProvider>;
