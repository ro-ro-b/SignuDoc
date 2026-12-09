import type { SignuDocApp } from "../signudoc-app.ts";

export const hostedReviewFlowScopes = ["jobs:flow-buyer", "jobs:flow-reviewer"] as const;
export type HostedReviewFlowScope = (typeof hostedReviewFlowScopes)[number];

export function isHostedReviewFlowScope(
  scope: string,
): scope is HostedReviewFlowScope {
  return hostedReviewFlowScopes.some((item) => item === scope);
}

export const hostedJobScopes = ["jobs:dispatch", "jobs:review", "jobs:receipt", ...hostedReviewFlowScopes] as const;
export type HostedJobScope = (typeof hostedJobScopes)[number];

export const workspaceMcpScopes = [
  "workspace:read",
  "agreements:prepare",
  "workspace:operate",
  "documents:issue",
  "documents:manage",
  "quotes:supply",
  ...hostedJobScopes,
] as const;
export type WorkspaceMcpScope = (typeof workspaceMcpScopes)[number];

export function isHostedJobScope(scope: WorkspaceMcpScope): scope is HostedJobScope {
  return hostedJobScopes.some((item) => item === scope);
}

export function hasConflictingHostedJobScopes(scopes: WorkspaceMcpScope[]) {
  return scopes.some(isHostedJobScope) && scopes.filter((scope) => scope !== "workspace:read").length !== 1;
}

export function supportedWorkspaceMcpScopes(
  network: "sandbox" | "mainnet",
  app: SignuDocApp | null = null,
  mode: "oauth" | "manual" = "oauth",
) {
  return workspaceMcpScopes.filter((scope) => {
    if (isHostedJobScope(scope))
      return mode === "oauth" && network === "sandbox" && app === "agents";
    if (scope === "quotes:supply")
      return network === "sandbox" && app === "agents";
    if (scope.startsWith("documents:"))
      return network === "sandbox" && (app === null || app === "issuance");
    if (scope === "agreements:prepare")
      return app === null || app === "agreements";
    if (scope === "workspace:operate" && app === "issuance")
      return network === "sandbox";
    return true;
  });
}

export function workspaceMcpScopeDescription(
  scope: WorkspaceMcpScope,
  app: SignuDocApp | null,
) {
  switch (scope) {
    case "workspace:read":
      if (app === "issuance") return "Read workspace and network information.";
      if (app === "agents")
        return "Read workspace information and private agent jobs.";
      return "Read workspace and agreement information.";
    case "workspace:operate":
      switch (app) {
        case "issuance":
          return "Request or check the workspace’s Sandbox funding allowance.";
        case "agreements":
          return "Run agreement operations such as sending invitations or reminders and updating a connected CRM.";
        case "agents":
          return "Run agent job operations, including issuing requests and accepting a quote or delivery.";
        default:
          return "Run workspace operations, including sending invitations and reminders, creating or accepting buyer job requests, and updating a connected CRM.";
      }
    case "documents:issue":
      return "Issue proofs for PDFs and images and retrieve stored PDFs from the authorized Sandbox issuer.";
    case "documents:manage":
      return "Replace or withdraw previously issued files on Dual Sandbox.";
    case "agreements:prepare":
      return "Create and update agreement drafts.";
    case "quotes:supply":
      return "Review and submit revised PDFs for quotes assigned to this supplier workspace on Sandbox.";
    case "jobs:dispatch":
      return "Send unpaid Sandbox jobs to approved reviewer connections.";
    case "jobs:review":
      return "Read and claim assigned Sandbox jobs and let SignuDoc sign their deliveries on this connection’s behalf.";
    case "jobs:receipt":
      return "Verify the buyer’s acceptance and Dual Sandbox receipt for one completed review.";
    case "jobs:flow-buyer":
      return "Send one unpaid Sandbox review, accept its signed delivery and record and verify its receipt on Dual Sandbox.";
    case "jobs:flow-reviewer":
      return "Claim and sign the assigned Sandbox review and verify its acceptance receipt on Dual Sandbox.";
  }
}

export type WorkspaceGrantSummary = {
  id: string;
  name: string;
  scopes: WorkspaceMcpScope[];
  expiresAt: number;
};

// These are the only requested lifetimes the management API accepts. The
// resulting grant is still bounded by its issuing workspace session.
export const accessDurations = [15, 60, 240, 1_440, 10_080] as const;

export const accessDurationLabels = {
  15: "15 minutes",
  60: "1 hour",
  240: "4 hours",
  1_440: "1 day",
  10_080: "1 week",
} satisfies Record<(typeof accessDurations)[number], string>;
