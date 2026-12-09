import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import type { SignuDocApp } from "../signudoc-app.ts";

export function reviewCapabilities(
  app: SignuDocApp | null,
  network: WorkspaceNetwork,
) {
  return {
    jobs: app === "agents" || (app === null && network === "sandbox"),
    previews: app === "agents",
    savedReviews: app === "agents" && network === "sandbox",
  };
}
