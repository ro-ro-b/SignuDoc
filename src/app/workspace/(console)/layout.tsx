import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import type { ReactNode } from "react";

import { configured as fairfaxSettings } from "@/lib/notarization/settings";
import { installedProductLinks, productDestinations } from "@/components/products/product-content";
import { WorkspaceConsoleShell } from "@/components/workspace/workspace-console-shell";
import { workspaceDocumentIssuer } from "@/lib/demo-statement/workspace";
import { requireConsolePageIdentity } from "@/lib/dual-workspace/page-session";
import { providerNavigation } from "@/lib/managed-provider/access";
import { workspaceMcpInstallation } from "@/lib/product-mcp/grants";
import { currentSignuDocApp, signuDocAppAllowsPath } from "@/lib/signudoc-app";
import { signuDocAppLinks, signuDocProductHref } from "@/lib/signudoc-app-links";

// The console, for a signed-in workspace only: its owner, or a teammate
// Dual vouches for on this request. Which organization it shows comes from
// the session's own workspace, never from the address bar.

export default async function WorkspaceConsoleLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const state = await requireConsolePageIdentity();
  const product = currentSignuDocApp();

  if (state.state === "unavailable") {
    return (
      <main className="page-width flex min-h-screen items-center justify-center py-10">
        <section className="panel max-w-lg space-y-3 p-6 sm:p-8" role="alert">
          <h1 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
            Workspace temporarily unavailable
          </h1>
          <p className="text-sm leading-6 text-(--secondary)">
            We could not confirm your workspace access. Reload the page to try
            again.
          </p>
        </section>
      </main>
    );
  }

  if (process.env.SIGNUDOC_RECEIVER_DESK === "1") {
    return <main className="page-width mx-auto min-h-screen py-8">
      <header className="mb-7 border-b border-(--border) pb-4"><span className="text-sm font-semibold">SignuDoc · Receiving desk · Dual Sandbox</span><p className="text-sm text-(--secondary)">{state.identity.workspace.name}</p></header>
      {children}
    </main>;
  }

  const managedServices = signuDocAppAllowsPath(
    product,
    "/workspace/service-providers",
    process.env.DUAL_WORKSPACE_NETWORK,
  )
    ? await providerNavigation(state.identity)
    : { providerConsole: false, serviceProviders: false };

  return (
    <WorkspaceConsoleShell
      identity={state.identity}
      product={product}
      receivingDesk={product ? signuDocProductHref("agents", "/workspace/receiving-desk") : undefined}
      documentationHref={installedProductLinks(product).documentation.href}
      appDestinations={productDestinations(signuDocAppLinks(), product, "/workspace")}
      showAgentAccess={Boolean(workspaceMcpInstallation())}
      showAgentJobs={Boolean(privateJobsOrigin())}
      showProviderConsole={managedServices.providerConsole}
      showServiceProviders={managedServices.serviceProviders}
      showFairfax={
        state.identity.role === "owner" &&
        state.identity.workspace.id === fairfaxSettings()?.policy.workspaceId
      }
      showStatementIssuer={
        (!product || product === "issuance") &&
        Boolean(workspaceDocumentIssuer(state.identity))
      }
    >
      {children}
    </WorkspaceConsoleShell>
  );
}
