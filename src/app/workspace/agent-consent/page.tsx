import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { Brand } from "@/components/layout/brand";
import { WorkspaceAgentConsent } from "@/components/workspace/workspace-agent-consent";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";
import { workspaceMcpInstallation } from "@/lib/product-mcp/grants";
import {
  listReviewerReceiptChoices,
  readWorkspaceMcpOAuthRequest,
} from "@/lib/product-mcp/oauth";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Connect an app",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function AgentConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") params.append(key, value);
    else if (value) for (const item of value) params.append(key, item);
  }
  const query = params.toString();
  const installation = workspaceMcpInstallation();
  const authorization = installation
    ? await readWorkspaceMcpOAuthRequest(query).catch(() => null)
    : null;
  const state = authorization ? await readConsoleIdentity() : null;

  if (state?.state === "signed-out" || state?.state === "unfinished") {
    const next = new URLSearchParams({
      mode: "sign-in",
      next: "agent-consent",
      request: query,
    });
    redirect("/workspace/start?" + next.toString());
  }

  const canApprove =
    installation &&
    authorization &&
    state?.state === "active" &&
    state.identity.role === "owner";
  const reviewerReceiptJobs =
    canApprove && authorization.scopes.includes("jobs:receipt")
      ? await listReviewerReceiptChoices(state.identity.workspace.id)
      : [];

  return (
    <div className="min-h-screen">
      <header className="page-width py-4">
        <Brand href="/workspace" />
      </header>
      <main className="page-width flex justify-center py-8">
        {canApprove ? (
          <WorkspaceAgentConsent
            app={currentSignuDocApp()}
            clientName={authorization.clientName}
            hostedReviewFlowScope={authorization.hostedReviewFlowScope}
            network={installation.network}
            query={query}
            requestedScopes={authorization.scopes}
            reviewerReceiptJobs={reviewerReceiptJobs}
            workspace={state.identity.workspace}
          />
        ) : (
          <section className="panel w-full max-w-xl space-y-3 p-6">
            <h1 className="text-2xl font-extrabold tracking-tight">
              {authorization
                ? "Workspace owner approval required"
                : "Connection request unavailable"}
            </h1>
            <p className="text-sm text-(--secondary)">
              {authorization
                ? "Sign in as the workspace owner, then restart the connection from your app."
                : "Start a new connection from your app’s MCP settings."}
            </p>
            <Link className="text-sm font-bold text-primary" href="/workspace">
              Open SignuDoc
            </Link>
          </section>
        )}
      </main>
    </div>
  );
}
