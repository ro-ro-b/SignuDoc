import { createHash, createPublicKey, verify } from "node:crypto";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  maxFileBytes,
  privateJobProtocol,
  type SellerRequest,
} from "./protocol.ts";

type SignedDelivery = Pick<
  SellerRequest,
  "requestId" | "publicKey" | "signature" | "issuedAt" | "expectedVersion"
> & { filename: string; sha256: string };

export function validSellerSignature({ signature, ...signed }: SellerRequest) {
  try {
    const key = createPublicKey(signed.publicKey);
    const bytes = Buffer.from(signature, "base64");
    return (
      key.asymmetricKeyType === "ed25519" &&
      key.export({ type: "spki", format: "pem" }) === signed.publicKey &&
      bytes.toString("base64") === signature &&
      verify(null, Buffer.from(canonicalJson(signed)), key, bytes)
    );
  } catch {
    return false;
  }
}

export function verifySignedDelivery(
  jobId: string,
  delivery: SignedDelivery,
  bytes: Uint8Array,
) {
  if (
    !bytes.length ||
    bytes.length > maxFileBytes ||
    createHash("sha256").update(bytes).digest("hex") !== delivery.sha256
  )
    throw new TenantError(
      "mismatch",
      "The file bytes differ from the signed delivery.",
      409,
    );
  const {
    requestId,
    publicKey,
    issuedAt,
    expectedVersion,
    filename,
    sha256,
    signature,
  } = delivery;
  const message: SellerRequest = {
    protocol: privateJobProtocol,
    jobId,
    operation: "deliver",
    requestId,
    issuedAt,
    expectedVersion,
    publicKey,
    signature,
    body: {
      filename,
      contentBase64: Buffer.from(bytes).toString("base64"),
      sha256,
    },
  };
  if (!validSellerSignature(message))
    throw new TenantError(
      "mismatch",
      "The seller signature does not match this job and file.",
      409,
    );
}
