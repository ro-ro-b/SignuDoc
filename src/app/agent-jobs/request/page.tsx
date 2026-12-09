import Link from "next/link";
import { notFound } from "next/navigation";
import { ProductBrand } from "@/components/products/product-brand";
import { installedProductLinks } from "@/components/products/product-content";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";
import { readWorkspaceMode } from "@/lib/dual-workspace/config";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import {
  invitationSenderConfigured,
  mainnetDeliveryConfigured,
} from "@/lib/dual-tenant/mainnet-review";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { RequestComposer } from "@/components/agent-jobs/request-composer";
export const dynamic = "force-dynamic";
export const metadata = {
  title: "Design a private job · SignuDoc Agents",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};
export default async function BuyerHandoff() {
  const installationOrigin = privateJobsOrigin();
  const mode = readWorkspaceMode();
  if (!installationOrigin || mode.state !== "on") notFound();
  const network = workspaceNetwork(mode.config.bases);
  const documentation = installedProductLinks("agents").documentation;
  const state = await readConsoleIdentity(),
    identity = state.state === "active" ? state.identity : null;
  const emailAvailable =
    identity?.role === "owner" &&
    (await (network === "mainnet"
      ? mainnetDeliveryConfigured()
      : invitationSenderConfigured()));
  return (
    <>
      <a className="skip-to-content" href="#job-request">
        Skip to job request
      </a>
      <header className="page-width flex flex-wrap items-center justify-between gap-3 py-4">
        <ProductBrand app="agents" mainnet={network === "mainnet"} />
        <nav aria-label="SignuDoc links">
          <Link
            className="btn-quiet"
            href={
              network === "mainnet" ? "/docs" : documentation.href
            }
          >
            {documentation.label}
          </Link>
        </nav>
      </header>
      <main id="job-request" tabIndex={-1}>
        <RequestComposer
          key={
            network +
            ":" +
            (identity?.workspace.id ?? "visitor") +
            ":" +
            (identity?.role ?? "anonymous")
          }
          installationOrigin={installationOrigin}
          network={network}
          emailAvailable={emailAvailable}
          workspace={
            identity?.role === "owner"
              ? { id: identity.workspace.id, name: identity.workspace.name }
              : null
          }
          memberWorkspaceId={
            identity?.role === "member" ? identity.workspace.id : undefined
          }
        />
      </main>
    </>
  );
}
