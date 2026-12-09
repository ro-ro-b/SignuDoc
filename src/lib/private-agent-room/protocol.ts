import { z } from "zod";
import {
  workflowDeclaration,
  type WorkflowDeclaration,
  type WorkflowScalar,
} from "../agent-workflows/definition.ts";

export const privateJobProtocol = "signudoc.private-job.v1";
export const maxFileBytes = 2 * 1024 * 1024;
export const uuid = z.uuid().regex(/^[a-f0-9-]+$/);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0);
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const sellerKey = z
  .string()
  .regex(
    /^-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=\n-----END PUBLIC KEY-----\n$/,
  );
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const privateBrief = z.strictObject({
  requesterName: text(120),
  sellerName: text(120),
  sellerEmail: z.email().max(254),
  title: text(180),
  request: text(5000),
  deliverable: text(2000),
  criteria: z.array(text(400)).min(1).max(20),
  deadline: date,
  pricing: z.enum(["paid", "unpaid"]),
  sourceJobId: uuid.optional(),
  requiredSellerKey: sellerKey.optional(),
  workflow: workflowDeclaration.optional(),
});
export type PrivateBrief = z.infer<typeof privateBrief>;
export type PrivateJobInput = PrivateBrief & {
  jobId: string;
  workspaceId: string;
};
export const statusLabels = {
  requested: "Awaiting quote",
  quoted: "Quote received",
  working: "Work underway",
  delivered: "Ready for review",
  correction_requested: "Correction requested",
  accepted: "Work accepted",
} as const;
export type JobStatus = keyof typeof statusLabels;
export const quoteBody = z.strictObject({
  amountMinor: z.number().int().min(0).max(100_000_000),
  currency: z.literal("AUD"),
  terms: text(2000),
});
export type Quote = z.infer<typeof quoteBody>;
export const messageBody = z.strictObject({ text: text(2000) });
export const answerBody = messageBody.extend({ questionId: uuid });
export const deliveryBody = z.strictObject({
  filename: text(180).refine(
    (v) => v !== "." && v !== ".." && !/[\\/\p{Cc}\p{Cf}]/u.test(v),
  ),
  contentBase64: z
    .string()
    .min(4)
    .max(4 * Math.ceil(maxFileBytes / 3)),
  sha256,
});
export const fileBody = z.strictObject({ deliveryId: uuid });
export const reviewBody = fileBody.extend({ sha256 });
export const correctionBody = reviewBody.extend({ text: text(2000) });
export const acceptQuoteBody = z.strictObject({ quoteId: uuid });

export const sellerRequest = z.strictObject({
  protocol: z.literal(privateJobProtocol),
  jobId: uuid,
  operation: z.enum(["open", "read", "read_file", "ask", "quote", "deliver"]),
  requestId: uuid,
  issuedAt: z.number().int().positive(),
  expectedVersion: z.number().int().nonnegative().nullable(),
  publicKey: sellerKey,
  body: z.record(z.string(), z.unknown()),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
export type SellerRequest = z.infer<typeof sellerRequest>;
export const buyerRequest = z.strictObject({
  operation: z.enum([
    "answer",
    "accept_quote",
    "request_correction",
    "accept_delivery",
    "revoke_review_authority",
  ]),
  requestId: uuid,
  expectedVersion: z.number().int().nonnegative(),
  body: z.record(z.string(), z.unknown()),
});
export type BuyerRequest = z.infer<typeof buyerRequest>;
export type JobEvent = {
  version: number;
  requestId: string;
  actor: "buyer" | "seller" | "policy";
  kind: SellerRequest["operation"] | BuyerRequest["operation"];
  body: Record<string, string | number>;
  createdAt: number;
  sellerProof: Pick<
    SellerRequest,
    "publicKey" | "signature" | "issuedAt" | "expectedVersion"
  > | null;
};
export type JobPreview = {
  jobId: string;
  workspaceName: string;
  brief: PrivateBrief;
  recommendedQuote: Quote | null;
};
export type BuyerDecisionAuthority = {
  workspaceName: string;
  organizationId: string;
  ownerWalletId: string;
};
export type AcceptanceReceipt = {
  protocol: "signudoc.private-job.receipt.v1";
  jobId: string;
  title: string;
  quote: Quote & {
    requestId: string;
    approvalId: string;
    approvedBy: "buyer" | "policy";
    policyId?: string;
  };
  delivery: {
    requestId: string;
    filename: string;
    sha256: string;
    size: number;
  };
  acceptance: BuyerDecisionAuthority & {
    requestId: string;
    acceptedAt: number;
  };
};
/** Stable, quote-free receipt for an accepted version-1 workflow job. */
export type WorkflowAcceptanceReceipt = {
  protocol: "signudoc.private-job.workflow-receipt.v1";
  jobId: string;
  title: string;
  workflow: WorkflowDeclaration;
  delivery: {
    requestId: string;
    filename: string;
    sha256: string;
    size: number;
    workflowSha256: string;
    outputs: Record<string, WorkflowScalar>;
  };
  acceptance: BuyerDecisionAuthority & {
    requestId: string;
    acceptedAt: number;
  };
};
export type JobRoom = JobPreview & {
  createdAt?: number;
  receipt: AcceptanceReceipt | WorkflowAcceptanceReceipt | null;
  role: "buyer" | "seller";
  status: JobStatus;
  version: number;
  latestQuoteId: string | null;
  latestDeliveryId: string | null;
  sellerConnected: boolean;
  workflowReviewRevoked: boolean;
  invitationUrl?: string;
  events: JobEvent[];
};
export type JobFile = {
  filename: string;
  sha256: string;
  contentBase64: string;
};
