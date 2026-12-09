import type { Branding } from "./branding.ts";
import { PERMITTED_USE_PATH } from "./permitted-uses.ts";

export const PUBLIC_COPYRIGHT_YEAR = 2026;

export const publicLegalLinks = [
  {
    href: "/terms",
    longLabel: "Terms of Service",
    shortLabel: "Terms",
  },
  {
    href: "/privacy",
    longLabel: "Privacy Policy",
    shortLabel: "Privacy",
  },
  {
    href: "/contact",
    longLabel: "Contact",
    shortLabel: "Contact",
  },
] as const;

export const publicFooterLinks = [
  publicLegalLinks[0],
  publicLegalLinks[1],
  {
    href: "/accessibility",
    longLabel: "Accessibility Statement",
    shortLabel: "Accessibility",
  },
  publicLegalLinks[2],
] as const;

type FooterLink = {
  external: boolean;
  href: string;
  label: string;
};

export function footerLinksForBrand(
  branding: Branding,
  labelVariant: "long" | "short" = "short",
): FooterLink[] {
  // The hosted service links to its own pages. Any other install links to
  // whatever terms and privacy policy its organization has published.
  const links: FooterLink[] = branding.hosted
    ? publicFooterLinks.map((link) => ({
        external: false,
        href: link.href,
        label: labelVariant === "long" ? link.longLabel : link.shortLabel,
      }))
    : [
        ...(branding.termsUrl
          ? [
              {
                external: true,
                href: branding.termsUrl,
                label: labelVariant === "long" ? "Terms of Service" : "Terms",
              },
            ]
          : []),
        // Without the organization's own policy, signers still get a
        // notice, built from the install's settings.
        branding.privacyUrl
          ? {
              external: true,
              href: branding.privacyUrl,
              label: labelVariant === "long" ? "Privacy Policy" : "Privacy",
            }
          : {
              external: false,
              href: "/signer-privacy",
              label: labelVariant === "long" ? "Privacy notice" : "Privacy",
            },
      ];

  // Which documents may be signed here: on every install.
  links.push({
    external: false,
    href: PERMITTED_USE_PATH,
    label: labelVariant === "long" ? "What this is for" : "E-signatures",
  });

  return links;
}
