import type { Metadata } from "next";
import type { ReactNode } from "react";
import { connection } from "next/server";

import { AuthShell } from "@/components/layout/auth-shell";
import { BrandingProvider } from "@/components/layout/branding-provider";
import { productTitle } from "@/components/products/product-content";
import { SIGNUDOC_NAME } from "@/lib/branding";
import { getInstallMetadata, redirectToSetupIfNeeded } from "@/lib/install";
import { getBranding } from "@/lib/settings";
import { currentSignuDocApp, signuDocNetworkName } from "@/lib/signudoc-app";
import { signuDocAppLinks } from "@/lib/signudoc-app-links";

export async function generateMetadata(): Promise<Metadata> {
  await connection();

  const app = currentSignuDocApp();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  if (app) return { title: productTitle(app) };
  const metadata = await getInstallMetadata();
  if (!mainnet) return metadata;
  const productName =
    typeof metadata.title === "string" ? metadata.title : SIGNUDOC_NAME;
  return {
    ...metadata,
    title: `${productName} | ${signuDocNetworkName(mainnet)}`,
  };
}

export default async function UnauthenticatedLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  await connection();
  await redirectToSetupIfNeeded();
  const app = currentSignuDocApp();

  return (
    <BrandingProvider branding={await getBranding()}>
      <AuthShell
        app={app}
        mainnet={process.env.DUAL_WORKSPACE_NETWORK === "mainnet"}
        showApps={Boolean(app) || Object.keys(signuDocAppLinks()).length > 0}
      >
        {children}
      </AuthShell>
    </BrandingProvider>
  );
}
