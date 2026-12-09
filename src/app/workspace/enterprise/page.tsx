import { EnterpriseSignIn } from "@/components/workspace/workspace-enterprise";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import { signuDocRecordReturn } from "@/lib/signudoc-record-return";

export default async function EnterpriseSignInPage({ searchParams }: { searchParams: Promise<{ resume?: string }> }) {
  const resume = signuDocRecordReturn(
    (await searchParams).resume,
    currentSignuDocApp(),
  );
  return (
    <main className="page-width flex min-h-screen items-center justify-center p-5">
      <section className="panel max-w-lg space-y-4 p-8">
        <h1 className="text-2xl font-bold">Verify your enterprise identity</h1>
        <p>
          Your workspace requires a second sign-in with its identity provider.
          Use the account your workspace owner assigned to you.
        </p>
        <EnterpriseSignIn resume={resume} />
      </section>
    </main>
  );
}
