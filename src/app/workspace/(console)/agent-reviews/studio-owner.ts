import { notFound, redirect } from "next/navigation";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { readWorkspaceMode } from "@/lib/dual-workspace/config";
import {
  ownerPageOnly,
  requireConsolePageIdentity,
} from "@/lib/dual-workspace/page-session";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export async function studioOwner() {
  const mode = readWorkspaceMode();
  if (
    currentSignuDocApp() !== "agents" ||
    !privateJobsOrigin() ||
    mode.state !== "on" ||
    workspaceNetwork(mode.config.bases) !== "sandbox"
  ) {
    notFound();
  }

  await ownerPageOnly();
  const state = await requireConsolePageIdentity();
  if (state.state === "unavailable") return null;
  if (state.identity.role !== "owner") redirect("/workspace");
  return state.identity.workspace;
}
