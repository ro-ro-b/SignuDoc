import type { SignuDocApp } from "../../lib/signudoc-app.ts";
import { mainnetIssuance, productContent, sandboxDocumentationLink } from "./product-content.ts";

export type ProductAccess = {
  workspaceId?: string;
  receivingDesk?: string;
  documentationHref?: string;
  owner: boolean;
  mainnet: boolean;
  statementIssuer: boolean;
  agentAccess: boolean;
  privateJobs: boolean;
  providerConsole: boolean;
  serviceProviders: boolean;
  fairfax: boolean;
};

type NavItem = { href: string; label: string };
type NavGroup = { label: string; items: NavItem[] };

export function productWorkspaceNav(app: SignuDocApp, access: ProductAccess) {
  const home = { href: "/workspace", label: "Workspace" };
  const primary: NavItem[] = [home];
  const more: NavGroup[] = [];

  if (app === "issuance") {
    const proof = {
      href: "/workspace/proof-and-recovery",
      label: "Proof and recovery",
    };
    if (access.statementIssuer) {
      primary.push({ href: "/workspace/issue?new=1", label: "Issue a file" });
    }
    primary.push(access.mainnet ? mainnetIssuance.issuedFileLink : productContent.issuance.publicLink);
    more.push({ label: "Guides", items: [proof] });
  }

  if (app === "agreements") {
    primary.push(
      { href: "/workspace/agreements", label: "Prepare & send" },
      { href: "/workspace/contracts", label: "Signed agreements" },
      { href: productContent.agreements.publicLink.href, label: "Verify" },
    );
    more.push(
      {
        label: "Guides",
        items: [
          {
            href: "/workspace/proof-and-recovery",
            label: "Proof and recovery",
          },
          { href: "/workspace/costs", label: "Costs" },
        ],
      },
      {
        label: "Agreement tools",
        items: [
          {
            href: "/workspace/agreements/templates",
            label: "Agreement templates",
          },
          { href: "/workspace/negotiations", label: "Negotiations" },
          { href: "/workspace/jobs", label: "Dispatch and invoices" },
          ...(access.owner
            ? [{ href: "/workspace/intake", label: "Intake forms" }]
            : []),
          ...(access.owner && !access.mainnet && access.fairfax
            ? [{ href: "/workspace/notarization", label: "Test notarization" }]
            : []),
        ],
      },
    );
  }

  if (app === "agents") {
    if (access.owner && access.privateJobs) {
      primary.push({ href: "/workspace/agent-jobs", label: "New private job" });
      if (!access.mainnet) {
        primary.push(
          { href: "/workspace/agent-outcomes", label: "Guided jobs" },
          { href: "/workspace/agent-reviews", label: "Work studio" },
        );
      }
    }
    if (access.owner && access.privateJobs && !access.mainnet) {
      more.push({
        label: "Procurement",
        items: [
          { href: "/workspace/receiving-desk", label: "Receiving desk" },
          { href: "/workspace/document-use", label: "Quote revisions" },
        ],
      });
    }
    if (access.owner && access.agentAccess) {
      primary.push({ href: "/workspace/agent-access", label: "Agent access" });
    }
    if (access.providerConsole || access.serviceProviders) {
      more.push({
        label: "Managed services",
        items: [
          ...(access.providerConsole
            ? [
                {
                  href: "/workspace/provider-console",
                  label: "Provider console",
                },
              ]
            : []),
          ...(access.serviceProviders
            ? [
                {
                  href: "/workspace/service-providers",
                  label: "Service providers",
                },
              ]
            : []),
        ],
      });
    }
  }

  if (access.owner) {
    more.push(
      {
        label: "Workspace settings",
        items: [
          ...(app === "agreements"
            ? [
                { href: "/workspace/overview", label: "Overview" },
                { href: "/workspace/retention", label: "Retention" },
              ]
            : []),
          { href: "/workspace/team", label: "Team" },
          { href: "/workspace/funding", label: "Funding" },
          { href: "/workspace/console-access", label: "Dual Console access" },
          ...(app !== "agents" && access.agentAccess
            ? [{ href: "/workspace/agent-access", label: "Connect an agent" }]
            : []),
        ],
      },
      {
        label: "Network records",
        items: [
          { href: "/workspace/activity", label: "Activity" },
          { href: "/workspace/objects", label: "Objects" },
          { href: "/workspace/templates", label: "Templates" },
        ],
      },
    );
    if (app === "agreements") {
      more.push({
        label: "Integrations",
        items: [
          { href: "/workspace/verified-events", label: "Verified events" },
          {
            href: "/workspace/integrations",
            label: "API and embedded signing",
          },
          { href: "/workspace/hubspot", label: "HubSpot deals" },
        ],
      });
    }
  }

  if (!access.mainnet) {
    primary.push({
      ...sandboxDocumentationLink,
      href: access.documentationHref ?? sandboxDocumentationLink.href,
    });
  }

  return { primary, more };
}
