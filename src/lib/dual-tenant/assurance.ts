import { SMART_DEMO_ID, SMART_DEMO_POLICY } from "../services/smart-id-demo.ts";
import { TenantError } from "./protocol.ts";

/** The public policy label and private manifest binding for ordered certificate signing. */
export const CERTIFICATE_ASSURANCE = "eideasy-certificate-v1";

export function envelopeAssurance(level: string, provider?: string | null) {
  if (level === "advanced" && provider === SMART_DEMO_ID) return SMART_DEMO_POLICY;
  if (level === "advanced" && provider === "eideasy") return CERTIFICATE_ASSURANCE;
  if (level === "simple" && !provider) return undefined;
  throw new TenantError("mismatch", "Unrecognized workspace signing certificate policy.", 409);
}

export function frozenAssurance(manifest: Uint8Array) {
  const value = JSON.parse(Buffer.from(manifest).toString("utf8"));
  if (value.signer_assurance === undefined) return undefined;
  if (value.envelope?.signature_level === "advanced" && !value.routing) {
    if (value.signer_assurance === CERTIFICATE_ASSURANCE) return CERTIFICATE_ASSURANCE;
    if (value.signer_assurance === SMART_DEMO_POLICY && value.signer_count === 1) return SMART_DEMO_POLICY;
  }
  throw new TenantError("mismatch", "The recorded certificate policy is invalid.", 409);
}
