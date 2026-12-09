
import { DualText } from "@/components/layout/dual-wordmark";
import { cookies, headers } from "next/headers";
import { SignerVerificationScreen } from "@/components/signing/signer-verification-screen";
import { SigningLiveShell } from "@/components/signing/signing-live-shell";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import {
  browserCookie,
  isEmbeddedNavigation,
} from "@/lib/dual-tenant/integration-browser";
import {
  embeddedEntry,
  proofCookie,
  completedEntry,
} from "@/lib/dual-tenant/integration-signer";
import { getClientIpAddress } from "@/lib/security/request";

async function signerState(id: string, done: boolean) {
  const h = await headers();
  if (!isEmbeddedNavigation(h)) return null;
  const c = requireTenantContext(),
    jar = await cookies(),
    key = jar.get(browserCookie(id))?.value ?? null,
    sealed = jar.get(proofCookie(id))?.value ?? null;
  if (done) return { completed: await completedEntry(c, id, key, sealed) };
  return embeddedEntry(
    c,
    id,
    key,
    { ipAddress: getClientIpAddress(h), userAgent: h.get("user-agent") },
    sealed,
  );
}
export default async function EmbeddedSigner({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ done?: string }>;
}) {
  const { id } = await params;
  const result = await signerState(id, (await searchParams).done === "1").catch(
    () => null,
  );
  if (!result) {
    return (
      <main className="page-width py-12">
        <h1 className="text-2xl font-bold">Signing session unavailable</h1>
        <p className="mt-4">
          Use the invitation in your email or open a fresh session from the
          application.
        </p>
      </main>
    );
  }
  if ("completed" in result) {
    return (
      <main className="page-width py-12">
        <h1 className="text-2xl font-bold">
          You signed {result.completed.title}
        </h1>
        <p className="my-4">
          You’ll receive the sealed agreement by email when it is ready.
        </p>
        <a
          className="underline"
          href={
            "/verify/tenant?ref=" +
            encodeURIComponent(result.completed.business_ref)
          }
          target="_blank"
          rel="noreferrer"
        ><DualText>
          Open the Dual agreement verifier
        </DualText></a>
      </main>
    );
  }
  if (result.record) return <SigningLiveShell record={result.record} />;
  return (
    <SignerVerificationScreen
      apiBase={"/api/integrations/sign/" + id}
      state={result.verification}
    />
  );
}
