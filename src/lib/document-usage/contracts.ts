import { z } from "zod";
import { deliveryBody, uuid } from "../private-agent-room/protocol.ts";

export const workspaceId = z.string().min(1).max(160);
export const quoteTerms = z.strictObject({
  deliveryDate: z.iso.date(),
  amountMinor: z.number().int().nonnegative().max(99_999_999_999),
  currency: z.literal("AUD"),
  includesGst: z.boolean(),
  includesFreight: z.boolean(),
});
export type QuoteTerms = z.infer<typeof quoteTerms>;
const quoteFile = deliveryBody.extend({
  filename: deliveryBody.shape.filename.refine((name) => /\.pdf$/i.test(name)),
});
export const command = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("link"),
    expectedWorkspaceId: workspaceId,
    requestId: uuid,
    comparisonJobId: uuid,
    reviewJobId: uuid,
    supplierWorkspaceId: workspaceId,
    reference: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[\p{L}\p{N}][\p{L}\p{N} .\/-]*$/u),
    requiredDeliveryDate: z.iso.date(),
    terms: quoteTerms,
    file: quoteFile,
  }),
  z.strictObject({
    action: z.literal("revise"),
    expectedWorkspaceId: workspaceId,
    documentId: uuid,
    expectedVersion: z.number().int().positive(),
    operationId: uuid,
    terms: quoteTerms,
    file: quoteFile,
  }),
]);
export type UsageCommand = z.infer<typeof command>;
export type AcceptedFile = {
  jobId: string;
  title: string;
  deliveryId: string;
  sha256: string;
  filename: string;
  version: number;
  acceptanceId: string;
};
export type Candidate = { comparison: AcceptedFile; review: AcceptedFile };
export type QuoteVersion = {
  version: number;
  filename: string;
  sha256: string;
  byteLength: number;
  createdAt: string;
  terms: QuoteTerms;
};
export type SupplierDocument = {
  id: string;
  reference: string;
  buyerName: string;
  supplierName: string;
  versions: QuoteVersion[];
};
export type BuyerDocument = SupplierDocument &
  Candidate & {
    request: { id: string; number: string; draftSha256: string };
    reviewedVersion: 1;
    requiredDeliveryDate: string;
  };
export type DocumentUse = {
  requestId: string;
  number: string;
  reference: string;
  kind: "quote" | "comparison" | "review";
  version: number;
};
