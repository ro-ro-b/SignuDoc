import { z } from "zod";
import {
  uuid,
  type PrivateBrief,
  type Quote,
} from "../private-agent-room/protocol.ts";

const instant = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());
export const approvalRequest = z.strictObject({
  action: z.literal("approve"),
  requestId: uuid,
  sourceQuoteId: uuid,
  sourceDeliveryId: uuid,
  capMinor: z.number().int().min(0).max(100_000_000),
  deadline: instant,
  expiresAt: instant,
});
const revocationRequest = z.strictObject({
  action: z.literal("revoke"),
  approvalId: uuid,
});

export const repeatAction = z.discriminatedUnion("action", [
  approvalRequest,
  revocationRequest,
]);

export type RepeatRequest = z.output<typeof approvalRequest>;
export type ApprovalState =
  | "waiting"
  | "review"
  | "used"
  | "revoked"
  | "expired"
  | "deadline_passed"
  | "buyer_accepted";
export type RepeatApproval = {
  id: string;
  jobId: string;
  requestId: string;
  capMinor: number;
  committedMinor: number | null;
  state: ApprovalState;
  deadline: string;
  expiresAt: string;
  createdAt: string;
};
export type RepeatSource = {
  jobId: string;
  brief: Pick<
    PrivateBrief,
    | "title"
    | "sellerName"
    | "sellerEmail"
    | "request"
    | "deliverable"
    | "criteria"
    | "pricing"
  >;
  quote: Quote;
  quoteId: string;
  deliveryId: string;
};
export type RepeatView = {
  source: RepeatSource;
  approvals: RepeatApproval[];
  paymentApprover: string;
};
