import { AgentsWorkspaceDashboard } from "@/components/products/agents-workspace-dashboard";
import { WorkspaceDashboard } from "@/components/workspace/workspace-dashboard";
import { documentIpfsConfigured } from "@/lib/demo-statement/document-ipfs";
import { currentSignuDocApp } from "@/lib/signudoc-app";

import { IssuanceDashboard } from "./issue/issuance-dashboard";

export function generateMetadata() {
  const app = currentSignuDocApp();
  if (app === "issuance") return { title: "Document workspace" };
  if (app === "agents") return { title: "Agent workspace" };
  return app === "agreements" ? { title: "Agreement inbox" } : {};
}

export default function WorkspaceDashboardPage() {
  const app = currentSignuDocApp();
  if (app === "issuance") {
    return <IssuanceDashboard archiveAvailable={documentIpfsConfigured()} />;
  }
  if (app === "agents") return <AgentsWorkspaceDashboard />;
  return <WorkspaceDashboard />;
}
