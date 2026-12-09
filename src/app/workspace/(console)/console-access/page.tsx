import { notFound, redirect } from "next/navigation";

import { WorkspaceConsoleAccess } from "@/components/workspace/workspace-console-access";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";

export default async function WorkspaceConsoleAccessPage() {
  const state = await readConsoleIdentity();
  if (state.state === "off") notFound();
  if (state.state === "unavailable") {
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable. Reload the page to try again.
      </p>
    );
  }
  if (state.state === "enterprise") redirect("/workspace/enterprise");
  if (state.state === "unfinished") redirect("/workspace/start");
  if (state.state !== "active") redirect("/workspace/start?mode=sign-in");
  if (state.identity.role !== "owner") redirect("/workspace");

  return (
    <WorkspaceConsoleAccess
      email={state.identity.account.email}
      consoleUrl={state.identity.consoleUrl}
      organization={state.identity.workspace.name}
      organizationId={state.identity.workspace.organizationId}
    />
  );
}
