"use client";

import { StandaloneStateScreen } from "./signing-done-shell";
import type {
  SigningPayload,
  SigningUnavailableResponse,
  SigningVerificationState,
} from "@/lib/schemas/signing";
import { SignerVerificationScreen } from "./signer-verification-screen";
import {
  SigningLiveShell,
  type ProviderSignatureProblem,
} from "./signing-live-shell";

type SigningUnavailableState = SigningUnavailableResponse["state"] | "error";

type SigningShellProps = {
  paymentNotice?: string;
  closure?: {kind: string | null; state: string} | null;
  initialState?: SigningUnavailableState;
  record?: SigningPayload;
  /** Set when the signer came back from a signing provider without signing. */
  signatureProblem?: ProviderSignatureProblem | null;
  token: string;
  verification?: SigningVerificationState;
};

const tokenStateCopy: Record<
  SigningUnavailableState,
  { description: string; title: string }
> = {
  closed: {
    title: "This signing link is closed",
    description: "Contact the sender.",
  },
  error: {
    title: "Something went wrong. Please try again.",
    description:
      "We couldn't load this document right now. Reload the page or request a fresh signing link from the sender.",
  },
  expired: {
    title: "This link has expired",
    description: "Request a new signing link from the sender.",
  },
  "already-signed": {
    title: "You've already signed",
    description: "Your signature is complete. For the finished copy, check your completion email or ask the sender when it will be available.",
  },
  voided: {
    title: "This envelope has been voided",
    description:
      "The sender cancelled this document. No further action is needed.",
  },
  declined: {
    title: "This envelope has been declined",
    description:
      "A signer declined this document. No further action is needed.",
  },
};

export function SigningShell({
  paymentNotice,
  closure,
  initialState,
  record,
  signatureProblem,
  token,
  verification,
}: SigningShellProps) {
  if (record) {
    return (
      <>
        {paymentNotice && <p className="well mx-auto max-w-3xl p-4" role="note">{paymentNotice}</p>}
        <SigningLiveShell record={record} paymentNotice={paymentNotice} signatureProblem={signatureProblem} />
      </>
    );
  }

  if (verification) {
    return <SignerVerificationScreen state={verification} token={token} />;
  }

  if (closure) return <StandaloneStateScreen
    title={closure.kind === "declined" ? "This agreement was declined" : "The signing deadline has passed"}
    description={closure.state === "confirmed" ? "Signing is closed. The workspace owner’s closure receipt has been verified."
      : (closure.state === "checking" || closure.state === "held") ? "Signing is closed. The closure receipt is awaiting verification."
      : "Signing is closed. The workspace owner can now record proof of the decision."} />;

  const tokenState = tokenStateCopy[initialState ?? "error"];

  return (
    <StandaloneStateScreen
      description={tokenState.description}
      title={tokenState.title}
    />
  );
}
