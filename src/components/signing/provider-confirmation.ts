import type { SigningPayload } from "../../lib/schemas/signing.ts";

export function providerConfirmation({
  automatedTestSigner,
  level,
  providerName,
  workspaceCertificate,
}: NonNullable<SigningPayload["providerSignature"]>) {
  if (automatedTestSigner) {
    return {
      requirement: `This test document uses a certificate for the fictional guest ${automatedTestSigner} through ${providerName}.`,
      next: "The Sandbox responder approves the signature automatically. When it finishes, you return here.",
    };
  }

  const signature = workspaceCertificate
    ? `a signature through ${providerName}`
    : level === "qualified"
      ? "a qualified electronic signature"
      : "an advanced electronic signature";

  return {
    requirement: `This document asks for ${signature}, made with a certificate in your own name.`,
    next: `Next, ${providerName} asks you to confirm who you are and to approve the signature. When it is done, you come back here. By continuing, you confirm that your signature is intended to be binding for this document.`,
  };
}
