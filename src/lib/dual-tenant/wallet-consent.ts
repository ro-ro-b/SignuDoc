import {
  getAddress,
  id,
  isAddress,
  Signature,
  verifyTypedData,
  ZeroAddress,
} from "ethers";
import { z } from "zod";

import { DUAL_MAINNET_ORIGIN, DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  ACTION_ID_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_ID_PATTERN,
  HEX64_PATTERN,
  TENANT_V2_MAX_SIGNERS,
  TenantError,
} from "./protocol.ts";
import { sha256Hex } from "./snapshot.ts";

const dualId = z.string().regex(DUAL_ID_PATTERN);
const digest = z.string().regex(HEX64_PATTERN);
// Unix seconds through year 9999. In particular, a JS millisecond clock is invalid.
const unixSeconds = z.number().int().nonnegative().max(253402300799);
const scopeSchema = z.strictObject({
  network: z.enum(["sandbox", "mainnet"]).optional(),
  organizationId: dualId,
  agreementObjectId: dualId,
  issuedActionId: z.string().regex(ACTION_ID_PATTERN),
  manifestSha256: digest,
  documentSha256: digest,
  invitationSha256: digest,
  answersSha256: digest,
  viewSha256: digest.optional(),
  signerPosition: z.number().int().min(1).max(TENANT_V2_MAX_SIGNERS),
  walletAddress: z
    .string()
    .regex(DUAL_ADDRESS_PATTERN)
    .refine(isAddress)
    .transform((address) => getAddress(address).toLowerCase())
    .refine((address) => address !== ZeroAddress),
  expiresAt: unixSeconds,
});

export type WalletConsentScope = z.infer<typeof scopeSchema>;

function normalizeScope(input: WalletConsentScope): WalletConsentScope {
  const scope = scopeSchema.safeParse(input);
  if (!scope.success) {
    throw new TenantError(
      "invalid_request",
      "The wallet consent details are invalid.",
      400,
    );
  }
  return scope.data;
}

function typedData(scope: WalletConsentScope) {
  const { network, ...binding } = scope;
  const mainnet = network === "mainnet";
  return {
    primaryType: "AgreementConsent" as const,
    domain: {
      name: "SignuDoc",
      version: "1",
      salt: id(mainnet ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN),
    },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "salt", type: "bytes32" },
      ],
      AgreementConsent: [
        { name: "purpose", type: "string" },
        { name: "organizationId", type: "string" },
        { name: "agreementObjectId", type: "string" },
        { name: "issuedActionId", type: "string" },
        { name: "manifestSha256", type: "bytes32" },
        { name: "documentSha256", type: "bytes32" },
        { name: "invitationSha256", type: "bytes32" },
        { name: "answersSha256", type: "bytes32" },
        ...(scope.viewSha256 ? [{ name: "viewSha256", type: "bytes32" }] : []),
        { name: "signerPosition", type: "uint8" },
        { name: "walletAddress", type: "address" },
        { name: "expiresAt", type: "uint64" },
      ],
    },
    message: {
      purpose: `I consent to sign this agreement with the answers I reviewed and authorize SignuDoc to record my consent on Dual ${mainnet ? "Mainnet" : "Sandbox"}.`,
      ...binding,
      manifestSha256: `0x${scope.manifestSha256}`,
      documentSha256: `0x${scope.documentSha256}`,
      invitationSha256: `0x${scope.invitationSha256}`,
      answersSha256: `0x${scope.answersSha256}`,
      ...(scope.viewSha256 ? { viewSha256: `0x${scope.viewSha256}` } : {}),
    },
  };
}

/** JSON-serializable payload for eth_signTypedData_v4. */
export function buildWalletConsentTypedData(scope: WalletConsentScope) {
  return typedData(normalizeScope(scope));
}

/** Supply the server-reconstructed scope, including the exact action that issued the agreement. */
export function verifyWalletConsent(
  expectedScope: WalletConsentScope,
  signature: unknown,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  const scope = normalizeScope(expectedScope);
  if (
    !unixSeconds.safeParse(nowSeconds).success ||
    nowSeconds >= scope.expiresAt
  ) {
    throw new TenantError(
      "forbidden",
      "The wallet consent has expired or its verification time is invalid.",
      403,
    );
  }
  const payload = typedData(scope);
  const invalid = () =>
    new TenantError(
      "forbidden",
      "The wallet signature does not match this agreement and signer.",
      403,
    );
  // Permit wallet recovery IDs 0/1 or 27/28, always store the 65-byte low-s, 27/28 form.
  if (
    typeof signature !== "string" ||
    !/^0x[0-9a-f]{128}(?:00|01|1b|1c)$/i.test(signature)
  ) {
    throw invalid();
  }
  let canonicalSignature: string;
  try {
    const parsed = Signature.from(signature.toLowerCase());
    if (!parsed.isValid()) throw invalid();
    canonicalSignature = parsed.serialized;
    const recovered = verifyTypedData(
      payload.domain,
      { AgreementConsent: payload.types.AgreementConsent },
      payload.message,
      canonicalSignature,
    );
    if (recovered.toLowerCase() !== scope.walletAddress) throw invalid();
  } catch {
    throw invalid();
  }
  const receipt = {
    schema: "signudoc-tenant-wallet-consent-v1" as const,
    scope,
    typedData: payload,
    signature: canonicalSignature,
  };
  return { ...receipt, proofSha256: sha256Hex(canonicalJson(receipt)) };
}

export type WalletConsentReceipt = ReturnType<typeof verifyWalletConsent>;
