import { verifySignedDelivery } from "../private-agent-room/verify-delivery.ts";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  normalizeInput,
  nativeReceiptSchema,
  type PrivateWorkflowPilotInput,
  verifyReceipt,
  type PublicReader,
} from "../agent-pilot-dual/native.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { sameAddress } from "../dual-tenant/snapshot.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  sellerKey,
  sha256,
  uuid,
  type JobRoom,
} from "../private-agent-room/protocol.ts";
import {
  workflowBinding,
  validateWorkflowDeclaration,
  validateWorkflowOutput,
} from "./definition.ts";

const wallet = z.string().regex(/^0x[a-fA-F0-9]{40}$/);
const claimSchema = z.strictObject({
  protocol: z.literal("signudoc.workflow-acceptance.v1"),
  jobId: uuid,
  workflow: workflowBinding,
  briefSha256: sha256,
  authority: z.strictObject({
    organizationId: z.string().min(1).max(128),
    ownerWalletId: z.string().min(1).max(128),
  }),
  delivery: z.strictObject({
    requestId: uuid,
    filename: z.string().min(1).max(180),
    sha256,
    publicKey: sellerKey,
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
    issuedAt: z.number().int().positive(),
    expectedVersion: z.number().int().nonnegative(),
  }),
  acceptance: z.strictObject({
    requestId: uuid,
    at: z.number().int().nonnegative(),
    version: z.number().int().positive(),
  }),
});
const proofSchema = z.strictObject({
  network: z.literal("Dual Sandbox"),
  issuer: wallet,
  claim: claimSchema,
  native: nativeReceiptSchema,
});
const workflowNetwork = z.enum(["Dual Sandbox", "Dual Mainnet"]);
export type WorkflowNetwork = z.infer<typeof workflowNetwork>;
const privateProofSchema = z.strictObject({
  network: workflowNetwork,
  issuer: wallet,
  salt: z.string().regex(/^[a-f0-9]{64}$/),
  claim: claimSchema,
  native: proofSchema.shape.native,
});
export type WorkflowClaim = z.infer<typeof claimSchema>;
export type WorkflowProof = z.infer<typeof proofSchema>;
export type PrivateWorkflowProof = z.infer<typeof privateProofSchema>;
/** A replay loaded from JSONB can arrive with a different property order. */
export function workflowProof(
  issuer: string,
  claim: WorkflowClaim,
  native: WorkflowProof["native"],
): WorkflowProof {
  return proofSchema.parse({ network: "Dual Sandbox", issuer, claim, native });
}
const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
function invalid(message: string): never {
  throw new TenantError("mismatch", message, 409);
}

/** Derive proof from the final stored events, never from a receipt supplied by a client. */
export function acceptedWorkflowClaim(room: JobRoom): WorkflowClaim {
  const accepted = room.events.at(-1);
  const delivery = room.events.find(
    (e) =>
      e.requestId === room.latestDeliveryId &&
      e.kind === "deliver" &&
      e.actor === "seller",
  );
  if (
    !room.brief.workflow ||
    room.brief.pricing !== "unpaid" ||
    room.status !== "accepted" ||
    !delivery?.sellerProof ||
    accepted?.kind !== "accept_delivery" ||
    accepted.actor !== "buyer" ||
    accepted.body.deliveryId !== delivery.requestId ||
    accepted.body.sha256 !== delivery.body.sha256
  ) {
    return invalid(
      "This review needs an accepted, signed delivery before it can be recorded.",
    );
  }
  return claimSchema.parse({
    protocol: "signudoc.workflow-acceptance.v1",
    jobId: room.jobId,
    workflow: room.brief.workflow,
    briefSha256: digest(canonicalJson(room.brief)),
    authority: {
      organizationId: accepted.body.organizationId,
      ownerWalletId: accepted.body.ownerWalletId,
    },
    delivery: {
      requestId: delivery.requestId,
      filename: delivery.body.filename,
      sha256: delivery.body.sha256,
      ...delivery.sellerProof,
    },
    acceptance: {
      requestId: accepted.requestId,
      at: accepted.createdAt,
      version: accepted.version,
    },
  });
}

export function workflowNativeInput(claim: WorkflowClaim) {
  return normalizeInput({
    jobId: "workflow-review",
    runId: claim.jobId,
    buyerKeySha256: digest(canonicalJson(claim.authority)),
    sellerKeySha256: digest(claim.delivery.publicKey),
    termsSha256: claim.briefSha256,
    deliverySha256: claim.delivery.sha256,
    finalAcceptanceEventHash: digest(canonicalJson(claim)),
  });
}

const privateFingerprintFormat = "signudoc.private-workflow-receipt.v1";
const normalizedIssuer = (issuer: string) => {
  if (typeof issuer !== "string" || !/^0x[a-f\d]{40}$/i.test(issuer))
    invalid("The issuer is not a wallet address.");
  return issuer.toLowerCase();
};
export function privateWorkflowSalt(): string {
  return randomBytes(32).toString("hex");
}
/** The salt prevents the public fingerprint becoming an offline claim oracle. */
export function privateWorkflowFingerprint(
  claim: WorkflowClaim,
  issuer: string,
  salt: string,
  network: WorkflowNetwork = "Dual Sandbox",
) {
  return digest(
    canonicalJson({
      format: privateFingerprintFormat,
      network,
      issuer: normalizedIssuer(issuer),
      salt: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(salt),
      claim: claimSchema.parse(claim),
    }),
  );
}
/**
 * Keep the journal's digest fields for replay protection, but its native
 * object exposes only the one domain-separated fingerprint.
 */
export function privateWorkflowNativeInput(
  claim: WorkflowClaim,
  issuer: string,
  salt: string,
  network: WorkflowNetwork = "Dual Sandbox",
): PrivateWorkflowPilotInput {
  const fingerprint = privateWorkflowFingerprint(claim, issuer, salt, network);
  const internal = workflowNativeInput(claim);
  return {
    ...internal,
    kind: "private-workflow-review",
    jobId: "workflow-review",
    fingerprint,
  };
}
export function privateWorkflowProof(
  issuer: string,
  claim: WorkflowClaim,
  salt: string,
  native: WorkflowProof["native"],
  network: WorkflowNetwork = "Dual Sandbox",
): PrivateWorkflowProof {
  return privateProofSchema.parse({
    network,
    issuer,
    salt,
    claim,
    native,
  });
}

/** This also checks the signed answer independently of the private room/database. */
export async function checkWorkflowAnswer(
  claim: WorkflowClaim,
  bytes: Uint8Array,
) {
  verifySignedDelivery(claim.jobId, claim.delivery, bytes);
  await validateWorkflowOutput(
    validateWorkflowDeclaration(claim.workflow),
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
}

export async function verifyWorkflowProof(
  raw: unknown,
  bytes: Uint8Array,
  trustedOwner: string,
  reader: PublicReader,
  expectedNetwork: WorkflowNetwork = "Dual Sandbox",
) {
  const proof = z.union([privateProofSchema, proofSchema]).parse(raw);
  if (proof.network !== expectedNetwork) invalid("The receipt and public reader belong to different networks.");
  const privateReceipt = "salt" in proof;
  // Newly issued receipts can seal an older signed declaration as-is.
  if (
    !privateReceipt &&
    proof.claim.workflow.receiptVisibility === "fingerprint"
  )
    invalid("The receipt format differs from the reviewer's signed workflow.");
  if (!sameAddress(proof.issuer, trustedOwner))
    invalid("The issuer differs from the expected workspace owner.");
  await checkWorkflowAnswer(proof.claim, bytes);
  await verifyReceipt(
    privateReceipt
      ? privateWorkflowNativeInput(proof.claim, proof.issuer, proof.salt, proof.network)
      : workflowNativeInput(proof.claim),
    trustedOwner,
    proof.native,
    reader,
  );
  return {
    jobId: proof.claim.jobId,
    sha256: proof.claim.delivery.sha256,
    objectId: proof.native.objectId,
    actionId: proof.native.actionId,
  };
}
