import type { Metadata } from "next";
import type { ReactNode } from "react";
import { connection } from "next/server";

import { BrandingProvider } from "@/components/layout/branding-provider";
import { productTitle } from "@/components/products/product-content";
import { HOSTED_BRANDING, type Branding } from "@/lib/branding";
import { redirectToSetupIfNeeded } from "@/lib/install";
import { getBranding } from "@/lib/settings";
import { currentSignuDocApp, signuDocNetworkName } from "@/lib/signudoc-app";

// Dual workspaces: creating one, signing back in, and the console. None of
// it uses the install's local accounts; see src/lib/dual-workspace.

export async function generateMetadata(): Promise<Metadata> {
  await connection();

  const app = currentSignuDocApp();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  const branding = app
    ? null
    : await getBranding().catch(() => HOSTED_BRANDING);
  const productName = app
    ? productTitle(app)
    : (branding ?? HOSTED_BRANDING).productName;
  const title =
    app || mainnet
      ? `${productName} | ${signuDocNetworkName(mainnet)}`
      : productName;

  return {
    description: `Your own Dual organization, with its own Dual workspace, from ${productName}.`,
    // Nothing behind a sign-in belongs in a search index.
    robots: { follow: false, index: false },
    title: app
      ? { default: `Workspace | ${title}`, template: `%s | ${title}` }
      : `Workspace | ${title}`,
  };
}

export default async function WorkspaceLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  await connection();
  // This deployment's only identity provider is Dual. Local accounts and
  // administrator APIs are unavailable on the organization-bound pilot.
  // Self-hosted installations still start in the operator setup wizard.
  const organizationPilot =
    process.env.DUAL_WORKSPACE_NETWORK === "mainnet" &&
    /^[a-f0-9]{24}$/.test(process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID ?? "");
  if (!organizationPilot && !currentSignuDocApp())
    await redirectToSetupIfNeeded();

  let branding: Branding;

  try {
    branding = await getBranding();
  } catch {
    branding = HOSTED_BRANDING;
  }

  return <BrandingProvider branding={branding}>{children}</BrandingProvider>;
}
