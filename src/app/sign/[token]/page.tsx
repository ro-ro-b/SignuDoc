import { PaymentAccess } from "@/components/signing/payment-access";
import { disclosure } from "@/lib/payments/flow";
import { cookies, headers } from "next/headers";

import { SigningShell } from "@/components/signing/signing-shell";
import { SigningDoneShell } from "@/components/signing/signing-done-shell";
import { readSignedGuestQuote } from "@/lib/dual-contracts/guest-quote";
import { readGuestCompletion } from "@/lib/dual-tenant/guest-completion";
import { guestClosure } from "@/lib/dual-tenant/termination";
import { tenantContextOrNull } from "@/lib/dual-tenant/context";
import { getDb } from "@/lib/db/connection";
import { getClientIpAddress } from "@/lib/security/request";
import type {
  SigningUnavailableResponse,
  SigningVerificationState,
} from "@/lib/schemas/signing";
import { verifiedMethodsFromCookies } from "@/lib/signer-checks";
import {
  SigningAccessError,
  SigningVerificationRequiredError,
  getSigningPayloadForToken,
} from "@/lib/signing";

type SignPageProps = {
  params: Promise<{
    token: string;
  }>;
  searchParams: Promise<{ signatureProblem?: string | string[] }>;
};

const SIGNATURE_PROBLEMS = ["cancelled", "expired", "failed", "name"] as const;

export default async function SignPage({
  params,
  searchParams,
}: SignPageProps) {
  const { token } = await params;
  const { signatureProblem: problemParam } = await searchParams;
  const signatureProblem =
    SIGNATURE_PROBLEMS.find((problem) => problem === problemParam) ?? null;
  let initialState: SigningUnavailableResponse["state"] | "error" | undefined;
  let record: Awaited<ReturnType<typeof getSigningPayloadForToken>> | null =
    null;
  let verification: SigningVerificationState | null = null;

  const cookieStore = await cookies();
  const verifiedMethods = verifiedMethodsFromCookies(
    token,
    (name) => cookieStore.get(name)?.value,
  );
  try {
    const requestHeaders = await headers();

    record = await getSigningPayloadForToken(token, {
      database: getDb(),
      requestMeta: {
        ipAddress: getClientIpAddress(requestHeaders),
        userAgent: requestHeaders.get("user-agent")?.trim() ?? null,
      },
      verifiedMethods,
    });
  } catch (error) {
    if (error instanceof SigningVerificationRequiredError) {
      verification = error.details;
    } else if (error instanceof SigningAccessError) {
      initialState = error.state;
    } else {
      initialState = "error";
    }
  }

  const context = tenantContextOrNull();
  const closure = initialState
    ? await guestClosure(context, token).catch(() => null)
    : null;
  const mayHaveSigned =
    !closure &&
    (initialState === "closed" ||
      initialState === "expired" ||
      initialState === "already-signed");
  const [signedQuote, completion] = await Promise.all([
    mayHaveSigned ? readSignedGuestQuote(context, token, verifiedMethods).catch(() => null) : null,
    mayHaveSigned && context ? readGuestCompletion(context, token, verifiedMethods).catch(() => null) : null,
  ]);
  const terms =
    context && !verification && !closure
      ? await disclosure(context, token, record?.envelopeId)
      : null;
  const amount = terms
    ? new Intl.NumberFormat("en", {
        style: "currency",
        currency: terms.currency.toUpperCase(),
      }).format(terms.amount / 100) +
      " " +
      terms.currency.toUpperCase()
    : null;
  if (signedQuote || completion)
    return (
      <>
        {terms?.payer && terms.signed && (
          <PaymentAccess token={token} id={terms.id} />
        )}
        <SigningDoneShell
          completion={completion ? {
            initial: completion,
            statusUrl: `/api/signing/${encodeURIComponent(token)}/completion`,
          } : undefined}
          quoteVersion={signedQuote}
        />
      </>
    );
  if (terms?.payer && terms.signed && !record)
    return <PaymentAccess token={token} id={terms.id} />;
  return (
    <>
      <SigningShell
        closure={closure}
        paymentNotice={
          record && terms
            ? `${terms.payer ? "You are" : "Signer " + terms.position + " is"} the designated payer of ${amount} in Stripe test mode after all parties sign and the sealed agreement is verified. Signing does not charge a card.`
            : undefined
        }
        initialState={initialState}
        key={token}
        record={record ?? undefined}
        signatureProblem={signatureProblem}
        token={token}
        verification={verification ?? undefined}
      />
    </>
  );
}
