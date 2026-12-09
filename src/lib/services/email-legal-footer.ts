import { SIGNUDOC_NAME, type Branding } from "../branding.ts";
import { resolveAppUrl, type EnvSource } from "../utils/env.ts";
import { escapeHtml } from "../utils/html.ts";
import {
  emailWebUrl,
  renderEmailLayout,
  type EmailPresentation,
} from "./email-layout.ts";

type EmailBodyContent = {
  htmlBody: string;
  textBody: string;
};

type FooterLink = {
  label: string;
  url: string;
};

const LINK_STYLE = "color:#443a67;text-decoration:underline;";

// Links may be pages on this site ("/terms") or the organization's own
// absolute URLs. Either way the email gets an absolute URL.
function buildFooterLinks(
  branding: Branding,
  appUrl: string | undefined,
): FooterLink[] {
  const candidates: Array<[label: string, url: string | null]> = [
    ["Terms of Service", branding.termsUrl],
    // Without the organization's own policy, the notice built from the
    // install's settings.
    branding.privacyUrl || branding.hosted
      ? ["Privacy Policy", branding.privacyUrl]
      : ["Privacy notice", "/signer-privacy"],
    ["Contact", branding.contactUrl],
  ];
  return candidates.flatMap(([label, value]) => {
    const url = value && emailWebUrl(value, appUrl);
    return url ? [{ label, url }] : [];
  });
}

function resolveLogoUrl(
  branding: Branding,
  appUrl: string | undefined,
): string | null {
  if (branding.hosted || !branding.logoUrl || !appUrl) {
    return null;
  }

  const source = emailWebUrl(branding.logoUrl, appUrl);

  // Branding pictures are served by this install.
  return source && new URL(source).origin === new URL(appUrl).origin
    ? source
    : null;
}

/**
 * Formats one transactional email with the provider's letterhead and legal
 * footer. htmlBody is a trusted HTML fragment supplied by the message builder.
 */
export function withUserEmailLegalFooter(
  input: EmailBodyContent & { presentation?: EmailPresentation },
  branding: Branding,
  env: EnvSource = process.env,
): EmailBodyContent {
  const appUrl = resolveAppUrl(env);
  const links = buildFooterLinks(branding, appUrl);
  const textLines: string[] = [];
  const htmlLines: string[] = [];

  for (const link of links) {
    textLines.push("", `${link.label}:`, link.url);
  }

  if (links.length > 0) {
    const htmlLinks = links.map(
      ({ label, url }) =>
        `<a href="${escapeHtml(url)}" style="${LINK_STYLE}">${label}</a>`,
    );
    htmlLines.push(
      htmlLinks.join('<span aria-hidden="true"> &middot; </span>'),
    );
  }

  if (!branding.hosted) {
    if (branding.supportAddress) {
      const address = escapeHtml(branding.supportAddress);
      const mailto = encodeURIComponent(
        branding.supportAddress.toWellFormed(),
      ).replaceAll("%40", "@");
      textLines.push("", `Questions? Contact ${branding.supportAddress}.`);
      htmlLines.push(
        `Questions? Contact <a href="mailto:${escapeHtml(mailto)}" style="${LINK_STYLE}">${address}</a>.`,
      );
    }

    const sentBy = branding.organizationName
      ? `Sent by ${branding.organizationName} using ${SIGNUDOC_NAME}.`
      : `Sent using ${SIGNUDOC_NAME}.`;

    textLines.push("", sentBy);
    htmlLines.push(escapeHtml(sentBy));
  }

  return {
    htmlBody: renderEmailLayout({
      branding,
      footerHtml: htmlLines.map((line) => `<div>${line}</div>`).join(""),
      htmlBody: input.htmlBody,
      logoUrl: resolveLogoUrl(branding, appUrl),
      presentation: input.presentation,
    }),
    // Each entry starts with an empty line; one more newline puts that
    // empty line between the message and the footer.
    textBody:
      textLines.length > 0
        ? `${input.textBody}\n${textLines.join("\n")}`
        : input.textBody,
  };
}
