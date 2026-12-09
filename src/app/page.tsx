import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";

import { LandingShell } from "@/components/landing/landing-shell";
import { BrandingProvider } from "@/components/layout/branding-provider";
import { ProductHome } from "@/components/products/product-landing";
import {
  postQuantumSigningCopy,
  productTitle,
  productContentForNetwork,
} from "@/components/products/product-content";
import { WorkspaceLanding } from "@/components/workspace/workspace-landing";
import { getAuthSession } from "@/lib/auth/server";
import { HOSTED_BRANDING, type Branding } from "@/lib/branding";
import { readWorkspacePageView } from "@/lib/dual-workspace/page-session";
import { getInstallMetadata, redirectToSetupIfNeeded } from "@/lib/install";
import { getBranding } from "@/lib/settings";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import { signuDocAppLinks } from "@/lib/signudoc-app-links";
import { isHostedMode, requiresPostQuantumSeal } from "@/lib/utils/env";

import { AppDirectory, directoryMetadata } from "./apps/directory";

export async function generateMetadata(): Promise<Metadata> {
  await connection();
  const app = currentSignuDocApp();
  if (app) {
    const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
    if (app === "issuance" && mainnet) return directoryMetadata;
    return {
      title: productTitle(app),
      description: app === "issuance"
        ? productContentForNetwork(app, mainnet).description
        : postQuantumSigningCopy(app, mainnet, requiresPostQuantumSeal()) ??
          productContentForNetwork(app, mainnet).description,
    };
  }
  return getInstallMetadata();
}

// The front door opens an active workspace. Local installs also have a
// separate document dashboard for people signed in with a local account.
export default async function Home() {
  // Decided per request, not when the app was built.
  await connection();

  const app = currentSignuDocApp();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  if (app === "issuance" && mainnet) return <AppDirectory />;
  if (app) return <ProductHome app={app} mainnet={mainnet} />;

  if (Object.keys(signuDocAppLinks()).length) redirect("/apps");
  await redirectToSetupIfNeeded();

  const hosted = isHostedMode();
  if (!hosted && (await getAuthSession())) {
    redirect("/dashboard");
  }

  const workspace = await readWorkspacePageView();

  if (workspace?.view.step === "active") {
    redirect("/workspace");
  }

  if (hosted) {
    return <LandingShell />;
  }

  if (!workspace) {
    redirect("/login");
  }

  let branding: Branding;

  try {
    branding = await getBranding();
  } catch {
    branding = HOSTED_BRANDING;
  }

  return (
    <BrandingProvider branding={branding}>
      <WorkspaceLanding
        resumeStep={
          workspace.view.step === "start" ? null : workspace.view.step
        }
      />
    </BrandingProvider>
  );
}
