export type SignuDocApp = "issuance" | "agreements" | "agents";

export function signuDocNetworkName(mainnet: boolean) {
  return mainnet ? "Dual Mainnet" : "Dual Sandbox";
}

export class InvalidSignuDocApp extends Error {
  constructor() {
    super("SIGNUDOC_APP must be issuance, agreements, or agents.");
  }
}

export function currentSignuDocApp(
  value = process.env.SIGNUDOC_APP,
): SignuDocApp | null {
  switch (value?.trim()) {
    case undefined:
    case "":
      return null;
    case "issuance":
      return "issuance";
    case "agreements":
      return "agreements";
    case "agents":
      return "agents";
    default:
      throw new InvalidSignuDocApp();
  }
}

const homes: Record<SignuDocApp, string> = {
  issuance: "/workspace",
  agreements: "/workspace",
  agents: "/workspace",
};

export function signuDocAppHome(app: SignuDocApp) {
  return homes[app];
}

type AppRoutes = {
  exact?: ReadonlySet<string>;
  families?: readonly string[];
};

// Shared routes cover workspace identity, installation-specific connector
// access, the Dual organization console, and public proof checks.
const shared: AppRoutes = {
  exact: new Set([
    "/",
    "/apps",
    "/icon.svg",
    "/accessibility",
    "/contact",
    "/privacy",
    "/signer-privacy",
    "/terms",
    "/electronic-signatures",
    "/verify",
    // The tenant verifier uses these shared PDF and certificate parsers.
    "/verify/pqc/ml-dsa-65.mjs",
    "/verify/dual/lib/bytes.js",
    "/verify/dual/lib/cms.js",
    "/verify/dual/lib/der.js",
    "/verify/dual/lib/pdf-seal.js",
    "/verify/dual/lib/seal-check.js",
    "/workspace",
    "/workspace/start",
    "/workspace/switch",
    "/workspace/enterprise",
    "/workspace/agent-consent",
    "/workspace/agent-access",
    "/workspace/team",
    "/workspace/console-access",
    "/workspace/funding",
    "/workspace/activity",
    "/workspace/objects",
    "/workspace/templates",
    "/api/verify",
    "/api/contact",
    "/api/document-usage",
    "/api/brand/public",
    "/api/brand/logo",
    "/api/mcp",
    "/api/mcp/connect",
    "/api/workspace/agent-access",
    "/api/workspace/console-access/setup",
    "/api/workspace/organization",
    "/api/workspace/join",
    "/api/workspace/restart",
    "/api/workspace/signup",
    "/api/workspace/sign-out",
    "/api/workspace/state",
    "/api/workspace/team",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp/connect",
  ]),
  families: [
    "/brand",
    "/docs",
    "/pdfjs",
    "/verify/tenant",
    "/api/dual-tenant/verify",
    "/api/mcp-oauth",
    "/api/workspace/console",
    "/api/workspace/enterprise",
    "/api/workspace/funding",
    "/api/workspace/sign-in",
    "/api/workspace/verify",
  ],
};

const productRoutes: Record<SignuDocApp, AppRoutes> = {
  issuance: {
    exact: new Set([
      "/.well-known/signudoc-issuer.json",
      "/document-issuance",
      "/workspace/issue",
      "/workspace/proof-and-recovery",
      "/workspace/statements",
    ]),
    families: [
      "/issuance-examples",
      "/verify/statement",
      "/api/verify/statement",
      "/api/workspace/documents",
      "/api/workspace/statements",
    ],
  },
  agreements: {
    exact: new Set([
      "/api/verify/installation-seal",
      "/api/internal/dual-tenant/settlement",
      "/address-book",
      "/dashboard",
      "/login",
      "/reports",
      "/setup",
      "/signup",
      "/two-step-setup",
      "/workspace/bulk-send",
      "/workspace/costs",
      "/workspace/hubspot",
      "/workspace/intake",
      "/workspace/integrations",
      "/workspace/notarization",
      "/workspace/overview",
      "/workspace/proof-and-recovery",
      "/workspace/retention",
      "/workspace/verified-events",
      "/api/classic-mcp",
      "/api/setup",
      "/api/uploads",
      "/api/workspace/agent-draft-requests",
      "/api/workspace/approval-members",
      "/api/workspace/hubspot",
      "/api/workspace/integrations",
      "/api/workspace/networks/mainnet",
      "/api/workspace/notarization",
      "/api/workspace/retention",
      "/api/workspace/verified-events",
    ]),
    families: [
      "/download",
      "/embed",
      "/envelopes",
      "/intake",
      "/payments",
      "/preview",
      "/quote",
      "/quote-demo",
      "/samples",
      "/settings",
      "/sign",
      "/templates",
      "/tools",
      "/verify/dual",
      "/workspace/agreements",
      "/workspace/contracts",
      "/workspace/jobs",
      "/workspace/mainnet",
      "/workspace/negotiations",
      "/api/account",
      "/api/address-book",
      "/api/admin",
      "/api/auth",
      "/api/download",
      "/api/dual-hosted",
      "/api/envelopes",
      "/api/intake",
      "/api/integrations",
      "/api/payments",
      "/api/reports",
      "/api/signing",
      "/api/templates",
      "/api/workspace/agreement-templates",
      "/api/workspace/agreements",
      "/api/workspace/bulk-send",
      "/api/workspace/contracts",
      "/api/workspace/intake",
      "/api/workspace/jobs",
      "/api/workspace/negotiations",
      "/api/workspace/progress/agreements",
      "/api/workspace/sandbox-tests",
    ],
  },
  agents: {
    exact: new Set([
      "/.well-known/agent-card.json",
      "/workspace/agent-jobs",
      "/workspace/agent-reviews",
      "/workspace/agent-reviews/freight",
      "/workspace/agent-outcomes",
      "/workspace/receiving-desk",
      "/workspace/document-use",
      "/api/document-usage/file",
      "/api/workspace/receiving-desk",
      "/api/workspace/agent-outcomes",
      "/api/outcome-receiver",
      "/api/workspace/agent-reviews",
      "/api/workspace/agent-workbench",
      "/api/workspace/agent-jobs",
    ]),
    families: [
      "/agent-jobs",
      "/verify/dual",
      "/workspace/agent-repeat",
      "/workspace/provider-console",
      "/workspace/service-providers",
      "/api/a2a",
      "/api/agent-jobs",
      "/api/private-agent-jobs",
      "/api/workspace/agent-repeat",
      "/api/workspace/progress/jobs",
      "/api/workspace/provider-console",
      "/api/workspace/service-providers",
    ],
  },
};

function matches({ exact, families }: AppRoutes, pathname: string) {
  return (
    exact?.has(pathname) ||
    families?.some(
      (path) => pathname === path || pathname.startsWith(path + "/"),
    )
  );
}

// These surfaces use the Sandbox issuer, provider registry or saved review data.
const sandboxProductRoutes: AppRoutes = {
  exact: new Set([
    "/.well-known/signudoc-issuer.json",
    "/workspace/document-use",
    "/api/document-usage",
    "/api/document-usage/file",
    "/workspace/agent-reviews",
    "/workspace/agent-reviews/freight",
      "/workspace/agent-outcomes",
      "/workspace/receiving-desk",
      "/api/workspace/receiving-desk",
      "/api/workspace/agent-outcomes",
      "/api/outcome-receiver",
    "/api/workspace/agent-reviews",
    "/api/workspace/agent-workbench",
  ]),
  families: [
    "/verify/statement/samples",
    "/workspace/provider-console",
    "/workspace/service-providers",
    "/api/workspace/provider-console",
    "/api/workspace/service-providers",
  ],
};

export function signuDocAppAllowsPath(
  app: SignuDocApp | null,
  pathname: string,
  network?: string,
) {
  if (!app) return true;
  if (
    network?.trim().toLowerCase() === "mainnet" &&
    matches(sandboxProductRoutes, pathname)
  )
    return false;
  // This legacy page only redirects to the appropriate record-level workflow.
  if (pathname === "/workspace/progress") return app !== "issuance";
  return Boolean(
    matches(shared, pathname) || matches(productRoutes[app], pathname),
  );
}
