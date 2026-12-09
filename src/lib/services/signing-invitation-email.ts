import { type Branding } from "../branding.ts";
import type { QuoteVersion } from "../dual-contracts/quote-version.ts";
import {
  quoteInboxTitle,
  quoteVersionDetails,
  quoteVersionName,
} from "../dual-contracts/quote-version-display.ts";
import { formatDeadline } from "../envelope-deadline.ts";
import { escapeHtml } from "../utils/html.ts";
import { emailAction, emailDetails } from "./email-layout.ts";
import { withUserEmailLegalFooter } from "./email-legal-footer.ts";
import { type TransactionalEmailMessage } from "./email.ts";

type SigningInvitationEmailInput = {
  branding: Branding;
  envelopeTitle: string;
  quoteVersion?: QuoteVersion | null;
  /** The envelope's deadline, when it has one. */
  expiresAt?: number | null;
  senderName: string;
  signerEmail: string;
  signerName: string;
  signingUrl: string;
};

/** "This request expires on …", or nothing for an envelope with no deadline. */
export function buildDeadlineLine(
  expiresAt: number | null | undefined,
): string | null {
  return typeof expiresAt === "number"
    ? `This request expires on ${formatDeadline(expiresAt)}.`
    : null;
}

export function signingLinkNotice(version?: QuoteVersion | null): string {
  return version
    ? "If the sender replaces the link, use the newest email for this same quote version."
    : "If you receive a newer invitation or reminder link, use the newest one.";
}

/** Display the exact version and amounts the recipient is being asked to act on. */
export function agreementEmailDetails(
  title: string,
  version?: QuoteVersion | null,
): string {
  if (!version) return emailDetails([["Document", title]]);
  const rows: [string, string][] = [["Quote", quoteVersionName(version)]];
  if (version.total) {
    const revised = version.label.startsWith("Revision ");
    if (revised && version.previousTotal) {
      rows.push(["Earlier total", version.previousTotal]);
    }
    const label = revised ? "Revised total" : version.label === "Original" ? "Original total" : "Total";
    rows.push([label, version.total]);
  }
  if (version.businessRef) rows.push(["Agreement reference", version.businessRef]);
  return emailDetails(rows);
}

export function buildSigningInvitationEmail(
  input: SigningInvitationEmailInput,
): TransactionalEmailMessage {
  const { productName } = input.branding;
  const version = input.quoteVersion;
  const subject = version
    ? `${quoteInboxTitle(input.envelopeTitle, version)} — Signature requested by ${input.senderName}`
    : `${input.senderName} requested your signature on "${input.envelopeTitle}"`;
  const versionLines = version
    ? [
        `You are signing ${quoteVersionName(version)}.`,
        ...quoteVersionDetails(version, "Earlier"),
      ]
    : [];
  const introLine = version
    ? `${input.senderName} has asked you to review and sign a quote.`
    : `${input.senderName} has asked you to review and sign "${input.envelopeTitle}".`;
  const deadlineLine = buildDeadlineLine(input.expiresAt);
  const textBody = [
    `Hi ${input.signerName},`,
    "",
    introLine,
    ...versionLines,
    "",
    "Review and sign the document here:",
    input.signingUrl,
    ...(deadlineLine ? ["", deadlineLine] : []),
    "",
    `You do not need a ${productName} account to sign.`,
    signingLinkNotice(version),
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(input.signerName)},</p>`,
    `<p>${escapeHtml(input.senderName)} has asked you to review and sign the ${version ? "quote" : "document"} below.</p>`,
    agreementEmailDetails(input.envelopeTitle, version),
    emailAction(
      version ? "Review and sign quote" : "Review and sign document",
      input.signingUrl,
      input.branding,
    ),
    deadlineLine ? `<p>${escapeHtml(deadlineLine)}</p>` : "",
    `<p>You do not need a ${escapeHtml(productName)} account to sign.</p>`,
    `<p>${signingLinkNotice(version)}</p>`,
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
      presentation: {
        heading: "Your signature is requested",
        preheader: `${input.senderName} sent ${version ? quoteVersionName(version) : input.envelopeTitle} for your review.`,
      },
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "signing_invitation",
    textBody: legalFooter.textBody,
    to: input.signerEmail,
  };
}
