import { PaymentAccess } from "@/components/signing/payment-access";
import { cookies } from "next/headers";
import { readSignedGuestQuote } from "@/lib/dual-contracts/guest-quote";
import { quoteIdFromTitle } from "@/lib/dual-contracts/quote-version";
import { readGuestCompletion } from "@/lib/dual-tenant/guest-completion";
import { verifiedMethodsFromCookies } from "@/lib/signer-checks";
import { tenantContextOrNull } from "@/lib/dual-tenant/context";
import { viaToken } from "@/lib/payments/flow";
import {
  SigningDoneShell,
  StandaloneStateScreen,
} from "@/components/signing/signing-done-shell";

type SignDonePageProps = {
  params: Promise<{ token: string }>;
  searchParams?: Promise<{
    title?: string | string[];
  }>;
};

export default async function SignDonePage({
  params,
  searchParams,
}: SignDonePageProps) {
  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const envelopeTitle = Array.isArray(resolvedSearchParams?.title)
    ? resolvedSearchParams.title[0]
    : resolvedSearchParams?.title;

  const { token } = await params;
  const c = tenantContextOrNull();
  const cookieStore = await cookies();
  const verified = verifiedMethodsFromCookies(
    token,
    (name) => cookieStore.get(name)?.value,
  );
  const [p, quoteVersion, completion] = await Promise.all([
    c ? viaToken(c, token) : null,
    readSignedGuestQuote(c, token, verified).catch(() => null),
    c ? readGuestCompletion(c, token, verified).catch(() => null) : null,
  ]);
  // Older done links carried a display title. Never use it as proof that a
  // particular version was signed, even if the visitor changes the query.
  const canShowLegacyTitle =
    envelopeTitle && (!c || !quoteIdFromTitle(envelopeTitle));
  return (
    <>
      {p && p.viewer_signed && p.viewer_id === p.payer_id && (
        <PaymentAccess id={p.id} token={token} />
      )}
      {completion || quoteVersion || canShowLegacyTitle ? (
        <SigningDoneShell
          completion={completion ? {
            initial: completion,
            statusUrl: `/api/signing/${encodeURIComponent(token)}/completion`,
          } : undefined}
          envelopeTitle={envelopeTitle}
          quoteVersion={quoteVersion}
        />
      ) : (
        <StandaloneStateScreen
          title="Check your completion email"
          description="Your completion email identifies the document and includes your signed copy once everyone has signed."
        />
      )}
    </>
  );
}
