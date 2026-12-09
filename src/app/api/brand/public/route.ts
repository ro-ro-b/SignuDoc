import { productTitle } from "@/components/products/product-content";
import { brandPaletteVariables, buildBrandPalette } from "@/lib/brand-color";
import { buildBranding, SIGNUDOC_NAME, SIGNUDOC_URL } from "@/lib/branding";
import { footerLinksForBrand, PUBLIC_COPYRIGHT_YEAR } from "@/lib/legal";
import { getBranding, resolveSettings } from "@/lib/settings";
import { currentSignuDocApp, signuDocNetworkName } from "@/lib/signudoc-app";

// Public display settings for the standalone verifier, without its own copy of
// the application's operator settings or access to a visitor's session.
export async function GET() {
  const brand = await getBranding().catch(() =>
    buildBranding(resolveSettings(null)),
  );
  const palette = brand.brandColor && buildBrandPalette(brand.brandColor);
  const app = currentSignuDocApp();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  return Response.json(
    {
      appName: app ? productTitle(app) : null,
      colors: palette ? brandPaletteVariables(palette) : null,
      copyright: `© ${PUBLIC_COPYRIGHT_YEAR} ${brand.productName}`,
      footerLinks: footerLinksForBrand(brand),
      logoUrl: brand.logoUrl,
      network: app || mainnet ? signuDocNetworkName(mainnet) : null,
      poweredBy: brand.hosted
        ? null
        : { href: SIGNUDOC_URL, label: `Powered by ${SIGNUDOC_NAME}` },
      productName: brand.productName,
    },
    { headers: { "Cache-Control": "public, max-age=60" } },
  );
}
