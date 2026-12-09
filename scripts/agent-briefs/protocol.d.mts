export type BriefEvent = {
  version: 1;
  jobId: string;
  type:
    | "brief"
    | "offer"
    | "counter"
    | "accept"
    | "enroll_seller"
    | "delivery"
    | "revision"
    | "correction"
    | "accept_delivery";
  previousHash: string | null;
  body: Record<string, unknown>;
  publicKey: string;
  hash: string;
  signature: string;
};

export type BriefState = {
  jobId: string;
  title: string;
  brief: {
    requesterName?: string;
    title: string;
    request: string;
    deliverable: string;
    acceptanceCriteria: string[];
    pricing: "paid" | "unpaid";
    sellerPublicKey?: string;
    sellerPublicKeys?: string[];
    invitedSellerKeyHashes?: string[];
    spendingAuthorityId?: string;
    publicDemo: true;
  };
  status: "open" | "negotiating" | "accepted";
  latestHash: string;
  acceptedOfferHash: string | null;
  buyerPublicKey: string;
  sellerPublicKey: string | null;
  selectedSellerPublicKey: string | null;
  offers: {
    amountMinor: number;
    currency: "AUD";
    terms: string;
    eventHash: string;
    author: "seller";
    sellerPublicKey: string;
  }[];
  delivery: {
    eventHash: string;
    revision: boolean;
    artifactName: string;
    mimeType: string;
    bytesBase64: string;
    criteria: boolean[];
    offerHash: string;
  } | null;
  correction: {
    eventHash: string;
    deliveryHash: string;
    requestedChanges: string;
  } | null;
  acceptedDeliveryHash: string | null;
  offer: null | {
    amountMinor: number;
    currency: "AUD";
    terms: string;
    author: "buyer" | "seller";
    eventHash: string;
  };
  events: BriefEvent[];
};

export function verifyHistory(events: unknown): BriefState;
export function makeEvent(
  input: Pick<BriefEvent, "jobId" | "type" | "previousHash" | "body">,
  privateKeyPem: string,
): BriefEvent;

export function canonical(value: unknown): string;
