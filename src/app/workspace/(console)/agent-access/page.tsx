import { notFound, redirect } from "next/navigation";
import { WorkspaceAgentAccess } from "@/components/workspace/workspace-agent-access";
import { requireConsolePageIdentity } from "@/lib/dual-workspace/page-session";
import { workspaceMcpInstallation } from "@/lib/product-mcp/grants";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export default async function AgentAccessPage() {
  const installation = workspaceMcpInstallation();
  if (!installation) notFound();
  const state = await requireConsolePageIdentity();
  if (state.state === "unavailable")
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable.
      </p>
    );
  if (state.identity.role !== "owner") redirect("/workspace");
  return (
    <WorkspaceAgentAccess
      app={currentSignuDocApp()}
      endpoint={new URL("/api/mcp/connect", installation.origin).href}
      network={installation.network}
      workspace={state.identity.workspace}
    />
  );
}
