import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { currentSignuDocApp, signuDocAppAllowsPath } from "@/lib/signudoc-app";
import { signuDocAppLinks } from "@/lib/signudoc-app-links";
import {
  signuDocEnterprisePath,
  signuDocRecordReturn,
} from "@/lib/signudoc-record-return";
import {
  ProductBrand,
  ProductsLink,
} from "@/components/products/product-brand";
import { installedProductLinks } from "@/components/products/product-content";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import {
  WorkspaceStartShell,
  type StartMode,
} from "@/components/workspace/workspace-start-shell";
import { readWorkspacePageView } from "@/lib/dual-workspace/page-session";
import { mainnetWorkspacePilotOrganizationId } from "@/lib/dual-workspace/protocol";

// Create a workspace, join one with an invitation link (?mode=join), or
// sign back in (?mode=sign-in). Whatever this browser had started is
// picked up from the server's record. The address never carries a link.

type StartPageProps = {
  searchParams?: Promise<{
    ended?: string;
    mode?: string;
    next?: string;
    request?: string;
    resume?: string;
  }>;
};

export default async function WorkspaceStartPage({
  searchParams,
}: StartPageProps) {
  const params = searchParams ? await searchParams : undefined;
  const state = await readWorkspacePageView();

  if (!state) {
    notFound();
  }

  const app = currentSignuDocApp();
  const documentation = installedProductLinks(app).documentation;
  const resume = app ? signuDocRecordReturn(params?.resume, app) : undefined;
  const enterprisePath = signuDocEnterprisePath(resume);
  if (state.view.step === "enterprise") redirect(enterprisePath);

  let destination = resume ?? "/workspace";
  if (
    !resume &&
    params?.next === "agent-jobs" &&
    signuDocAppAllowsPath(app, "/workspace/agent-jobs")
  ) {
    destination = "/workspace/agent-jobs";
  } else if (
    params?.next === "agent-consent" &&
    typeof params.request === "string" &&
    params.request.length <= 4096
  ) {
    const request = new URLSearchParams(params.request);
    destination = `/workspace/agent-consent?${request.toString()}`;
  }
  if (state.view.step === "active") {
    redirect(destination);
  }

  const mainnet =
    process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() === "mainnet";
  const showApps = Boolean(app) || Object.keys(signuDocAppLinks()).length > 0;
  const privatePilot =
    mainnet && Boolean(mainnetWorkspacePilotOrganizationId());
  const requested =
    privatePilot && params?.mode !== "join" ? "sign-in" : params?.mode;
  const mode: StartMode =
    requested === "sign-in" || requested === "join" ? requested : "create";

  return (
    <div className="flex min-h-screen flex-col">
      <header>
        <div className="page-width flex flex-wrap items-center justify-between gap-3 py-4">
          <ProductBrand app={app} mainnet={mainnet} />
          <nav
            aria-label="Public navigation"
            className="flex flex-wrap items-center gap-2"
          >
            {mainnet ? (
              <Link className="btn-quiet" href="/verify/tenant">
                Verify a PDF
              </Link>
            ) : (
              <a className="btn-quiet" href={documentation.href}>
                {documentation.label}
              </a>
            )}
            {showApps && <ProductsLink />}
          </nav>
        </div>
      </header>
      <main className="page-width flex flex-1 justify-center py-6 sm:py-10">
        <WorkspaceStartShell
          app={app}
          destination={destination}
          enterprisePath={enterprisePath}
          initialMode={mode}
          privatePilot={privatePilot}
          initialView={state.view}
          isMainnet={mainnet}
          operatorSignInHref={
            signuDocAppAllowsPath(app, "/login") ? "/login" : undefined
          }
          notice={
            params?.ended === "1" && state.view.step === "start"
              ? "Your session ended. Sign in again with a code from your email."
              : null
          }
        />
      </main>
      <PublicLegalFooter showSigningLinks={!app || app === "agreements"} />
    </div>
  );
}
