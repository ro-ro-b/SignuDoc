import { signingViewDocument } from "./signed-view.ts";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";

import { type Branding } from "./branding.ts";
import { readGuestQuote } from "./dual-contracts/guest-quote.ts";
import { quoteIdFromTitle, type QuoteVersion } from "./dual-contracts/quote-version.ts";
import { quoteInboxTitle, quoteVersionDetails, quoteVersionName } from "./dual-contracts/quote-version-display.ts";
import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import {
  type AuditEventRecord,
  envelopePageSchema,
  envelopeRecordSchema,
} from "./schemas/envelope.ts";
import {
  createRecipientDownloadLink,
  sanitizeFileNameSegment,
} from "./downloads.ts";
import {
  dualHumanHoldsCompletion,
  dualHumanHoldsNextSigner,
  noteDualHumanHold,
} from "./dual-human/gates.ts";
import { DualHumanError } from "./dual-human/protocol.ts";
import { agreementEmailService } from "./dual-tenant/agreement-email.ts";
import { checkGuestClosure, captureGuestClosure, closureView } from "./dual-tenant/termination.ts";
import { tenantContextOrNull, type TenantContext } from "./dual-tenant/context.ts";
import type { TenantRouting } from "./dual-tenant/protocol.ts";
import {
  readSigningProgress,
  signingProgressAvailable,
  signingProgressInput,
  storeSigningProgress,
} from "./dual-tenant/signing-progress.ts";
import { isTenantApprovalClear } from "./dual-tenant/store.ts";
import {
  tenantV2RoutingOf,
  tenantV2TurnProblem,
} from "./dual-tenant/turn.ts";
import {
  buildWalletConsentTypedData,
  verifyWalletConsent,
  type WalletConsentReceipt,
} from "./dual-tenant/wallet-consent.ts";
import {
  participantWalletAddress,
  readWalletConsentScope,
  walletAnswersSha256,
} from "./dual-tenant/wallet-participation.ts";
import {
  ENVELOPE_OWNER_REF_SQL,
  readEnvelopeSender,
  workspaceIdOfOwner,
} from "./envelope-owner.ts";
import type { PreparedCompletionMessage } from "./dual-tenant/completion-mail.ts";
import { tenantHolderReceiptDocument } from "./dual-tenant/publish.ts";
import {
  MAX_VERIFICATION_BUNDLE_PDF_BYTES,
  MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES,
} from "./dual-tenant/verification-bundle.ts";
import {
  fieldRecordSchema,
  MAX_DRAWN_SIGNATURE_BYTES,
  signingSubmissionSchema,
  type SigningFieldSubmission,
  type SigningSubmission,
} from "./schemas/field.ts";
import {
  signerCheckRequestSchema,
  signerConsentRequestSchema,
  signingPayloadSchema,
  signingDeclineResponseSchema,
  type SigningVerificationState,
  type SigningDeclineResponse,
  type SigningPayload,
  signingCurrentFieldSchema,
  signingVisibleFieldSchema,
  signingSubmitResponseSchema,
  type SigningSubmitResponse,
  type SigningUnavailableResponse,
} from "./schemas/signing.ts";
import {
  declineEnvelopeSchema,
  signerRecordSchema,
  type CopyRecipientRecord,
} from "./schemas/signer.ts";
import { getBranding } from "./settings.ts";
import {
  checkSigningCredentials,
  MAX_SIGNING_PASSWORD_ATTEMPTS,
  type PasswordVerifier,
  SIGNATURE_MEANING_DETAILS,
} from "./part11.ts";
import {
  listAuditEventsForEnvelope,
  lockEnvelopeAuditChain,
  recordAuditEvent,
  recordEmailSent,
} from "./services/audit.ts";
import {
  createEmailService,
  fitsAsAttachments,
  type EmailAttachment,
  type EmailService,
} from "./services/email.ts";
import { withUserEmailLegalFooter } from "./services/email-legal-footer.ts";
import { hashOpaqueToken } from "./services/opaque-tokens.ts";
import {
  finalizeEnvelope,
  loadInstallSealer,
  storeEnvelopeCertificatePdf,
  storeRecipientEnvelopeCertificatePdf,
} from "./services/pdf-finalize.ts";
import { emailAction, emailCode } from "./services/email-layout.ts";
import { agreementEmailDetails, buildSigningInvitationEmail } from "./services/signing-invitation-email.ts";
import {
  issueSigningLink,
  type IssuedSigningLink,
} from "./services/signing-links.ts";
import { describeSigningProvider } from "./services/signing-providers.ts";
import {
  buildEnvelopeCertificateKey,
  buildEnvelopeSignedPdfKey,
  buildSignatureImageKey,
  getRecipientCertificateKey,
} from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import { requireConfigValue } from "./services/service-config.ts";
import {
  RECIPIENT_DOWNLOAD_LINK_TTL_SECONDS,
  type FieldType,
} from "./types/domain.ts";
import { getEnv } from "./utils/env.ts";
import { escapeHtml } from "./utils/html.ts";
import {
  isEnvelopeExpired,
  nextSignerLinkExpiresAt,
} from "./envelope-deadline.ts";
import { describeEntryProblem, judgeRadioGroups } from "./field-choices.ts";
import {
  buildElectronicRecordsDisclosure,
  CONSENT_STATEMENT,
  ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
} from "./electronic-records-disclosure.ts";
import {
  checkAccessCode,
  checkEmailCode,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_SECONDS,
  EMAIL_CODE_TTL_SECONDS,
  getSignerCheckState,
  issueEmailCode,
  maskEmailAddress,
  requiredSignerChecks,
  type SignerCheckMethod,
  type SignerCheckState,
} from "./signer-checks.ts";

export type SigningRequestMeta = {
  ipAddress?: string | null;
  userAgent?: string | null;
};

type FieldPersistenceUpdate = {
  checked: boolean | null;
  fieldId: string;
  imageKey: string | null;
  inputMethod: "auto" | "drawn" | "typed" | null;
  submittedAt: number | null;
  value: string | null;
};

type SigningEnvelopeRow = {
  completedAt: number | null;
  createdAt: number;
  declinedAt: number | null;
  evidenceKey: string | null;
  expiresAt: number | null;
  id: string;
  pageCount: number;
  part11: boolean;
  revisionKey: string | null;
  revisionSha256: string | null;
  sentAt: number | null;
  signatureLevel: "advanced" | "qualified" | "simple";
  signatureProvider: string | null;
  signedPdfKey: string | null;
  sourcePdfFilename: string;
  sourcePdfHash: string;
  sourcePdfKey: string;
  sourcePdfSizeBytes: number;
  status: "completed" | "declined" | "draft" | "sent" | "voided";
  title: string;
  updatedAt: number;
  userId: string;
  voidedAt: number | null;
};

type SigningSignerRow = {
  createdAt: number;
  declineReason: string | null;
  declinedAt: number | null;
  email: string;
  envelopeId: string;
  id: string;
  lastNotifiedAt: number | null;
  lastNudgedAt: number | null;
  name: string;
  signOrder: number;
  signatureMeaning:
    "approval" | "authorship" | "responsibility" | "review" | null;
  signedAt: number | null;
  signingTokenExpiresAt: number | null;
  signingTokenHash: string | null;
  status: "declined" | "notified" | "pending" | "signed";
  userId: string | null;
  turnStartedAt: number | null;
  updatedAt: number;
};

type SigningFieldRow = {
  checked: boolean | null;
  createdAt: number;
  envelopeId: string;
  groupId: string | null;
  height: number;
  id: string;
  imageKey: string | null;
  inputMethod: "auto" | "drawn" | "typed" | null;
  label: string | null;
  options: string[] | null;
  page: number;
  required: boolean;
  signerId: string;
  submittedAt: number | null;
  type: FieldType;
  updatedAt: number;
  value: string | null;
  width: number;
  x: number;
  y: number;
};

type SigningPageRow = {
  envelopeId: string;
  heightPt: number;
  id: string;
  pageNumber: number;
  widthPt: number;
};

type SenderRow = {
  email: string;
  name: string | null;
  /** Where the sender reviews the envelope, when not the dashboard. */
  reviewPath?: string;
};

type ResolvedSigningContext = {
  envelope: ReturnType<typeof envelopeRecordSchema.parse>;
  fields: Array<ReturnType<typeof fieldRecordSchema.parse>>;
  pages: Array<ReturnType<typeof envelopePageSchema.parse>>;
  sender: SenderRow;
  signer: ReturnType<typeof signerRecordSchema.parse>;
  signers: Array<ReturnType<typeof signerRecordSchema.parse>>;
};

/** What a signer's own certificate showed, kept in the audit trail. */
export type ProviderSignatureEvidence = {
  workspaceCertificate?: boolean;
  demoSessions?: { certificateChoice: string; signing: string };
  certificateSha256?: string;
  contentDigest?: string;
  certificateIssuer: string;
  certificateSerialNumber: string;
  certificateSubject: string;
  /** Unix seconds. */
  certificateValidTo: number;
  level: "advanced" | "qualified";
  /** How the signer identified themselves at the provider, when it says. */
  method: string | null;
  provider: string;
  /** The certificate says it is qualified, on a qualified device. */
  qualified: boolean;
  timestamped: boolean;
};

/**
 * A signature a signing provider made for the signer, in a revision of the
 * PDF of its own. See provider-signing.ts.
 */
export type ProviderSignatureCompletion = {
  /** The revision this one was added to, as it was when the signer began. */
  baseSha256: string | null;
  evidence: ProviderSignatureEvidence;
  revision: { bytes: Uint8Array; key: string; sha256: string };
  sessionId: string;
  /** When the signer submitted, which the revision's dates are from. */
  submittedAt: number;
};

type SubmitSigningOptions = {
  tenant?: TenantContext | null;
  database?: DbPool;
  emailService?: EmailService;
  /** Set when a signing provider signed: see provider-signing.ts. */
  providerSignature?: ProviderSignatureCompletion;
  requestMeta?: SigningRequestMeta;
  storageService?: StorageService;
  /** The extra checks this browser has passed for the link (from its cookie). */
  verifiedMethods?: readonly SignerCheckMethod[];
  /** Replaced in tests: checks a Part 11 signer's password. */
  verifyPassword?: PasswordVerifier;
};

const signingUnavailableStatusCodeMap: Record<
  SigningUnavailableResponse["state"],
  number
> = {
  "already-signed": 409,
  closed: 410,
  declined: 409,
  expired: 410,
  voided: 409,
};

export class SigningAccessError extends Error {
  readonly state: SigningUnavailableResponse["state"];
  readonly statusCode: number;

  constructor(
    state: SigningUnavailableResponse["state"],
    message = getSigningUnavailableMessage(state),
  ) {
    super(message);
    this.name = "SigningAccessError";
    this.state = state;
    this.statusCode = signingUnavailableStatusCodeMap[state];
  }
}

function getSigningUnavailableMessage(
  state: SigningUnavailableResponse["state"],
): string {
  switch (state) {
    case "already-signed":
      return "You've already signed.";
    case "closed":
      return "This signing link is closed. Contact the sender.";
    case "declined":
      return "This envelope has been declined.";
    case "voided":
      return "This envelope has been voided.";
    case "expired":
    default:
      return "This link has expired.";
  }
}

function getSigningDocumentUrl(token: string): string {
  return `/api/signing/${encodeURIComponent(token)}/document`;
}

function getSigningSubmitUrl(token: string): string {
  return `/api/signing/${encodeURIComponent(token)}/submit`;
}

function getSigningConsentUrl(token: string): string {
  return `/api/signing/${encodeURIComponent(token)}/consent`;
}

function getSigningDeclineUrl(token: string): string {
  return `/api/signing/${encodeURIComponent(token)}/decline`;
}

function getSigningDoneRedirectPath(
  token: string,
  envelope: Pick<SigningEnvelopeRow, "title" | "userId">,
): string {
  const done = `/sign/${encodeURIComponent(token)}/done`;
  // The completed quote page reads its own signed version from the invitation.
  if (workspaceIdOfOwner(envelope.userId) && quoteIdFromTitle(envelope.title)) return done;
  const searchParams = new URLSearchParams();

  searchParams.set("title", envelope.title);

  return `${done}?${searchParams.toString()}`;
}

function normalizeSenderName(sender: SenderRow): string {
  return sender.name?.trim() ? sender.name : sender.email;
}

function getEnvelopeUrl(envelopeId: string, reviewPath?: string): string {
  const appUrl = requireConfigValue("app", "APP_URL", getEnv().appUrl);

  return new URL(reviewPath ?? `/envelopes/${envelopeId}`, appUrl).toString();
}

const RECIPIENT_DOWNLOAD_LINK_TTL_DAYS =
  RECIPIENT_DOWNLOAD_LINK_TTL_SECONDS / (24 * 60 * 60);

function completionEmailSubject(title: string, version?: QuoteVersion | null) {
  return `"${version ? quoteVersionName(version) : title}" is fully signed`;
}

function buildCompletionSenderEmail(input: {
  branding: Branding;
  envelopeId: string;
  envelopeTitle: string;
  quoteVersion?: QuoteVersion | null;
  reviewPath?: string;
  senderEmail: string;
  senderName: string;
  verificationBundleUrl?: string;
}) {
  const completedUrl = getEnvelopeUrl(input.envelopeId, input.reviewPath);
  const version = input.quoteVersion;
  const subject = completionEmailSubject(input.envelopeTitle, version);
  const introLine = version
    ? `All parties signed ${quoteVersionName(version)}.`
    : `"${input.envelopeTitle}" has been fully signed in ${input.branding.productName}.`;
  const versionLines = version ? quoteVersionDetails(version, "Earlier") : [];
  const textBody = [
    `Hi ${input.senderName},`,
    "",
    introLine,
    ...versionLines,
    "The final signed PDF and certificate are ready in your dashboard.",
    "",
    "Review the completed envelope:",
    completedUrl,
    ...(input.verificationBundleUrl
      ? [`Download verification bundle: ${input.verificationBundleUrl}`]
      : []),
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(input.senderName)},</p>`,
    "<p>Everyone has signed. Your dashboard has the final PDF and its certificate.</p>",
    agreementEmailDetails(input.envelopeTitle, version),
    emailAction("View signed agreement", completedUrl, input.branding),
    input.verificationBundleUrl
      ? `<p><a href="${escapeHtml(input.verificationBundleUrl)}">Download verification bundle</a></p>`
      : "",
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
      presentation: { heading: "Signing is complete", preheader: "The final PDF and certificate are ready in your dashboard." },
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "completion_notification" as const,
    textBody: legalFooter.textBody,
    to: input.senderEmail,
  };
}

function buildDeclineNotificationEmail(input: {
  branding: Branding;
  declineReason?: string;
  envelopeId: string;
  envelopeTitle: string;
  reviewPath?: string;
  senderEmail: string;
  senderName: string;
  signerEmail: string;
  signerName: string;
}) {
  const envelopeUrl = getEnvelopeUrl(input.envelopeId, input.reviewPath);
  const subject = `"${input.envelopeTitle}" was declined by ${input.signerName}`;
  const reasonLine = input.declineReason?.trim()
    ? `Reason provided: ${input.declineReason.trim()}`
    : null;
  const textBody = [
    `Hi ${input.senderName},`,
    "",
    `${input.signerName} (${input.signerEmail}) declined "${input.envelopeTitle}" in ${input.branding.productName}.`,
    ...(reasonLine ? ["", reasonLine] : []),
    "",
    "Review the envelope:",
    envelopeUrl,
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(input.senderName)},</p>`,
    `<p>${escapeHtml(input.signerName)} (${escapeHtml(input.signerEmail)}) declined &ldquo;${escapeHtml(input.envelopeTitle)}&rdquo; in ${escapeHtml(input.branding.productName)}.</p>`,
    reasonLine
      ? `<p><strong>Reason provided:</strong> ${escapeHtml(input.declineReason!.trim())}</p>`
      : "",
    emailAction("Review agreement", envelopeUrl, input.branding),
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
      presentation: { heading: "Signature declined", preheader: `Review the response from ${input.signerName}.` },
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "decline_notification" as const,
    textBody: legalFooter.textBody,
    to: input.senderEmail,
  };
}

function buildCompletionSignerEmail(input: {
  attached: boolean;
  hasPrivateReceipt: boolean;
  branding: Branding;
  /** True for someone who gets a copy without having signed. */
  copyOnly?: boolean;
  evidenceDownloadUrl: string;
  envelopeId: string;
  envelopeTitle: string;
  quoteVersion?: QuoteVersion | null;
  senderName: string;
  signerEmail: string;
  signerName: string;
  signedDownloadUrl: string;
  verificationBundleUrl?: string;
}) {
  const verifierUrl = input.hasPrivateReceipt
    ? new URL("/verify/tenant", input.signedDownloadUrl).href
    : null;
  const bundleHelp = "Choose the .signudoc bundle in the verifier to check your signed PDF and holder receipt together.";
  const receiptHelp = "Keep the attached holder receipt (.json) with your signed PDF. In the verifier, select Add a holder receipt and choose the JSON file, then choose the signed PDF to check this exact version.";
  const version = input.quoteVersion;
  const subject = completionEmailSubject(input.envelopeTitle, version);
  const introLine = version
    ? `${input.copyOnly ? "All parties signed" : "You signed"} ${quoteVersionName(version)} from ${input.senderName}.`
    : `"${input.envelopeTitle}" from ${input.senderName} has been fully signed in ${input.branding.productName}.`;
  const versionLines = version ? quoteVersionDetails(version, "Earlier") : [];
  const textBody = [
    `Hi ${input.signerName},`,
    "",
    introLine,
    ...versionLines,
    ...(input.copyOnly
      ? [`${input.senderName} asked for you to receive a copy.`]
      : []),
    input.attached
      ? "The completed document and its certificate are attached. Keep them: they are your copy of the agreement."
      : "The completed document and its certificate are ready.",
    "",
    `Download links (available for ${RECIPIENT_DOWNLOAD_LINK_TTL_DAYS} days; an expired link offers to send a new one):`,
    `Signed PDF: ${input.signedDownloadUrl}`,
    `Redacted certificate: ${input.evidenceDownloadUrl}`,
    ...(input.verificationBundleUrl
      ? [`Download verification bundle: ${input.verificationBundleUrl}`, bundleHelp]
      : []),
    ...(verifierUrl ? ["", receiptHelp, "Verify the signed agreement:", verifierUrl] : []),
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(input.signerName)},</p>`,
    `<p>${escapeHtml(input.senderName)}’s ${version ? "quote" : "document"} is fully signed.</p>`,
    agreementEmailDetails(input.envelopeTitle, version),
    input.copyOnly
      ? `<p>${escapeHtml(input.senderName)} asked for you to receive a copy.</p>`
      : "",
    input.attached
      ? "<p>The completed document and its certificate are attached. Keep them: they are your copy of the agreement.</p>"
      : "<p>The completed document and its certificate are ready.</p>",
    input.verificationBundleUrl
      ? emailAction("Download verification bundle", input.verificationBundleUrl, input.branding)
      : emailAction("Download signed PDF", input.signedDownloadUrl, input.branding),
    input.verificationBundleUrl
      ? `<p>${bundleHelp} <a href="${escapeHtml(input.signedDownloadUrl)}">Download signed PDF</a></p>`
      : "",
    `<p><a href="${escapeHtml(input.evidenceDownloadUrl)}">Download redacted certificate</a></p>`,
    `<p>These links work for ${RECIPIENT_DOWNLOAD_LINK_TTL_DAYS} days. Open an expired link to request a new one.</p>`,
    verifierUrl
      ? `<p>${receiptHelp} <a href="${escapeHtml(verifierUrl)}">Verify the signed agreement</a></p>`
      : "",
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
      presentation: { heading: "Your signed copy is ready", preheader: "Keep the signed PDF and its certificate for your records." },
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "completion_notification" as const,
    textBody: legalFooter.textBody,
    to: input.signerEmail,
  };
}

function mapEnvelopeRow(row: SigningEnvelopeRow) {
  return envelopeRecordSchema.parse(row);
}

function mapSignerRow(row: SigningSignerRow) {
  return signerRecordSchema.parse(row);
}

function mapFieldRow(row: SigningFieldRow) {
  return fieldRecordSchema.parse({
    checked: row.checked,
    createdAt: row.createdAt,
    envelopeId: row.envelopeId,
    groupId: row.groupId ?? undefined,
    height: row.height,
    id: row.id,
    imageKey: row.imageKey,
    inputMethod: row.inputMethod,
    label: row.label ?? undefined,
    options: row.options ?? undefined,
    page: row.page,
    required: row.required,
    signerId: row.signerId,
    submittedAt: row.submittedAt,
    type: row.type,
    updatedAt: row.updatedAt,
    value: row.value ?? undefined,
    width: row.width,
    x: row.x,
    y: row.y,
  });
}

function mapPageRow(row: SigningPageRow) {
  return envelopePageSchema.parse(row);
}

async function getEnvelopeRow(
  envelopeId: string,
  database: DbExecutor,
): Promise<SigningEnvelopeRow | undefined> {
  return (
    (await queryOne<SigningEnvelopeRow>(
      database,
      `
        SELECT
          id,
          ${ENVELOPE_OWNER_REF_SQL} AS "userId",
          title,
          status,
          source_pdf_key AS "sourcePdfKey",
          source_pdf_filename AS "sourcePdfFilename",
          source_pdf_size_bytes AS "sourcePdfSizeBytes",
          signed_pdf_key AS "signedPdfKey",
          evidence_key AS "evidenceKey",
          source_pdf_hash AS "sourcePdfHash",
          page_count AS "pageCount",
          part11,
          signature_level AS "signatureLevel",
          signature_provider AS "signatureProvider",
          revision_key AS "revisionKey",
          revision_sha256 AS "revisionSha256",
          sent_at AS "sentAt",
          completed_at AS "completedAt",
          declined_at AS "declinedAt",
          voided_at AS "voidedAt",
          expires_at AS "expiresAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM envelopes
        WHERE id = $1
      `,
      [envelopeId],
    )) ?? undefined
  );
}

async function listSignerRows(
  envelopeId: string,
  database: DbExecutor,
): Promise<SigningSignerRow[]> {
  return queryMany<SigningSignerRow>(
    database,
    `
      SELECT
        id,
        envelope_id AS "envelopeId",
        name,
        email,
        sign_order AS "signOrder",
        status,
        signing_token_hash AS "signingTokenHash",
        signing_token_expires_at AS "signingTokenExpiresAt",
        turn_started_at AS "turnStartedAt",
        last_notified_at AS "lastNotifiedAt",
        last_nudged_at AS "lastNudgedAt",
        signed_at AS "signedAt",
        declined_at AS "declinedAt",
        decline_reason AS "declineReason",
        signature_meaning AS "signatureMeaning",
        user_id AS "userId",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM signers
      WHERE envelope_id = $1
        -- Copy recipients are not part of the signing order.
        AND role = 'signer'
      ORDER BY sign_order ASC, id ASC
    `,
    [envelopeId],
  );
}

/** The people who get the finished document without signing it. */
async function listCopyRecipientRows(
  envelopeId: string,
  database: DbExecutor,
): Promise<CopyRecipientRecord[]> {
  return queryMany<CopyRecipientRecord>(
    database,
    `
      SELECT id, name, email
      FROM signers
      WHERE envelope_id = $1
        AND role = 'cc'
      ORDER BY sign_order ASC, id ASC
    `,
    [envelopeId],
  );
}

async function getSignerRowBySigningTokenHash(
  tokenHash: string,
  database: DbExecutor,
): Promise<SigningSignerRow | null> {
  return queryOne<SigningSignerRow>(
    database,
    `
      SELECT
        id,
        envelope_id AS "envelopeId",
        name,
        email,
        sign_order AS "signOrder",
        status,
        signing_token_hash AS "signingTokenHash",
        signing_token_expires_at AS "signingTokenExpiresAt",
        turn_started_at AS "turnStartedAt",
        last_notified_at AS "lastNotifiedAt",
        last_nudged_at AS "lastNudgedAt",
        signed_at AS "signedAt",
        declined_at AS "declinedAt",
        decline_reason AS "declineReason",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM signers
      WHERE signing_token_hash = $1
      LIMIT 1
    `,
    [tokenHash],
  );
}

async function listFieldRows(
  envelopeId: string,
  database: DbExecutor,
): Promise<SigningFieldRow[]> {
  return queryMany<SigningFieldRow>(
    database,
    `
      SELECT
        id,
        envelope_id AS "envelopeId",
        signer_id AS "signerId",
        type,
        page,
        x,
        y,
        width,
        height,
        required,
        label,
        input_method AS "inputMethod",
        value,
        image_key AS "imageKey",
        checked,
        options,
        group_id AS "groupId",
        submitted_at AS "submittedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM fields
      WHERE envelope_id = $1
      ORDER BY page ASC, created_at ASC, id ASC
    `,
    [envelopeId],
  );
}

async function listPageRows(
  envelopeId: string,
  database: DbExecutor,
): Promise<SigningPageRow[]> {
  return queryMany<SigningPageRow>(
    database,
    `
      SELECT
        id,
        envelope_id AS "envelopeId",
        page_number AS "pageNumber",
        width_pt AS "widthPt",
        height_pt AS "heightPt"
      FROM envelope_pages
      WHERE envelope_id = $1
      ORDER BY page_number ASC, id ASC
    `,
    [envelopeId],
  );
}

/**
 * The envelope's sender: a local account, or a Dual workspace (its
 * organization's name, and the address it left for notices, if any). See
 * envelope-owner.ts. `userId` is the owner reference the envelope query
 * returns.
 */
async function getSenderRow(
  userId: string,
  database: DbExecutor,
  envelopeId: string,
): Promise<SenderRow | undefined> {
  return readEnvelopeSender(userId, envelopeId, database);
}

/**
 * Takes hold of an envelope that is out for signature before a signer's
 * rows are changed, and refuses when it no longer is. A new deadline, a
 * void, a reminder and the deletion of the sender's account all take the
 * envelope's row first and its signers after. The last signature and a
 * decline used to take the signer first and the envelope last, so one of
 * them and one of those could wait for each other until Postgres
 * cancelled one.
 *
 * The lock an UPDATE takes, not FOR UPDATE: the audit event stored in the
 * same transaction needs a share of this row for its foreign key.
 */
async function lockSentEnvelope(
  envelopeId: string,
  tx: DbExecutor,
): Promise<void> {
  const locked = await tx.query<{ workspaceId: string | null }>(
    `
      SELECT id, workspace_id AS "workspaceId" FROM envelopes
      WHERE id = $1 AND status = 'sent'
      FOR NO KEY UPDATE
    `,
    [envelopeId],
  );

  if (locked.rowCount !== 1) {
    // Voided, declined or deleted since the page was opened.
    throw new SigningAccessError("closed");
  }

  // Read once the row is held, so a withdrawal committed while this waited
  // is seen.
  if (
    locked.rows[0]?.workspaceId &&
    (await isWithdrawalHeld(envelopeId, tx))
  ) {
    throw new SigningAccessError("closed");
  }
}

/**
 * A workspace agreement its owner is withdrawing, or has withdrawn
 * (src/lib/dual-tenant/withdrawal.ts): its links open nothing until that
 * is resolved.
 */
async function isWithdrawalHeld(
  envelopeId: string,
  database: DbExecutor,
): Promise<boolean> {
  const row = await queryOne<{ held: boolean }>(
    database,
    `SELECT dual_tenant_withdrawal_held($1) AS held`,
    [envelopeId],
  );

  return row?.held === true;
}

/**
 * Confirms this request still holds the waiting signer's current link
 * before any of their rows are written. The token is read once when the
 * page is opened; a correction can replace the hash in the meantime and
 * leave status as notified, which the later UPDATE used to treat as enough.
 */
async function lockSignerForPresentedToken(
  tx: DbExecutor,
  {
    envelopeId,
    signerId,
    tokenHash,
  }: {
    envelopeId: string;
    signerId: string;
    tokenHash: string;
  },
): Promise<void> {
  const locked = await queryOne<{ id: string }>(
    tx,
    `
      SELECT id
      FROM signers
      WHERE id = $1
        AND envelope_id = $2
        AND status = 'notified'
        AND signing_token_hash = $3
      FOR NO KEY UPDATE
    `,
    [signerId, envelopeId, tokenHash],
  );

  if (!locked) {
    throw new SigningAccessError("closed");
  }
}

async function recordViewedEventOnce(
  context: Pick<ResolvedSigningContext, "envelope" | "signer">,
  meta: SigningRequestMeta,
  database: DbPool,
): Promise<void> {
  await withTransaction(async (tx) => {
    const existing = await queryOne<{ id: string }>(
      tx,
      `
        SELECT id
        FROM audit_events
        WHERE envelope_id = $1
          AND event = 'viewed'
          AND metadata->>'signerId' = $2
          -- A corrected signer keeps the row id, so the first view by the
          -- person now at that address is recorded too.
          AND lower(metadata->>'signerEmail') = lower($3)
        LIMIT 1
      `,
      [context.envelope.id, context.signer.id, context.signer.email],
    );

    if (existing) {
      return;
    }

    await recordAuditEvent(
      {
        actorEmail: context.signer.email,
        actorType: "signer",
        envelopeId: context.envelope.id,
        event: "viewed",
        ipAddress: meta.ipAddress ?? null,
        metadata: {
          signerEmail: context.signer.email,
          signerId: context.signer.id,
          signerName: context.signer.name,
          signerOrder: context.signer.signOrder,
        },
        userAgent: meta.userAgent ?? null,
      },
      tx,
    );
  }, database);
}

async function buildImageDataUrl(
  imageKey: string,
  storageService: StorageService,
): Promise<string> {
  const imageObject = await storageService.getObject(imageKey);

  return `data:${imageObject.contentType ?? "image/png"};base64,${Buffer.from(imageObject.body).toString("base64")}`;
}

function formatLocalSigningDate(
  submittedAt: number,
  timezoneOffsetMinutes: number,
): string {
  const localDateTime = new Date(
    submittedAt * 1000 - timezoneOffsetMinutes * 60 * 1000,
  );

  return new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
    year: "numeric",
  }).format(localDateTime);
}

function parsePngDataUrl(dataUrl: string): Uint8Array {
  const match = dataUrl
    .trim()
    .match(/^data:image\/png;base64,([a-z0-9+/=\s]+)$/i);

  if (!match?.[1]) {
    throw new SigningMutationError(
      "Drawn signatures must be submitted as PNG images.",
      400,
    );
  }

  const base64Body = match[1].replace(/\s+/g, "");
  const paddingLength = base64Body.endsWith("==")
    ? 2
    : base64Body.endsWith("=")
      ? 1
      : 0;
  const decodedByteLength =
    Math.floor((base64Body.length * 3) / 4) - paddingLength;

  if (decodedByteLength > MAX_DRAWN_SIGNATURE_BYTES) {
    throw new SigningMutationError(
      "Drawn signature image data is too large.",
      400,
    );
  }

  const imageBody = Buffer.from(base64Body, "base64");

  if (imageBody.byteLength === 0) {
    throw new SigningMutationError("Drawn signature image data is empty.", 400);
  }

  if (imageBody.byteLength > MAX_DRAWN_SIGNATURE_BYTES) {
    throw new SigningMutationError(
      "Drawn signature image data is too large.",
      400,
    );
  }

  return new Uint8Array(imageBody);
}

function isFieldSubmissionComplete(
  field: ReturnType<typeof fieldRecordSchema.parse>,
  update: FieldPersistenceUpdate,
): boolean {
  if (!field.required) {
    return true;
  }

  switch (field.type) {
    case "signature":
    case "initials":
    case "date":
      return typeof update.submittedAt === "number";
    case "text":
    case "number":
    case "dropdown":
      return typeof update.value === "string" && update.value.trim().length > 0;
    case "checkbox":
      return update.checked === true;
    case "radio":
      // One button is never the whole answer: the group is judged together,
      // once every button's value is known.
      return true;
    default:
      return false;
  }
}

/**
 * Checks the radio buttons group by group: never more than one chosen, and
 * exactly one where the group is required.
 */
function assertRadioGroupsAnswered(
  fields: ReadonlyArray<ReturnType<typeof fieldRecordSchema.parse>>,
  updates: ReadonlyMap<string, FieldPersistenceUpdate>,
) {
  const verdict = judgeRadioGroups(
    fields,
    (field) =>
      field.id !== undefined && updates.get(field.id)?.checked === true,
  );

  if (verdict === "too_many") {
    throw new SigningMutationError(
      "Choose only one option in each group of radio buttons.",
      400,
    );
  }

  if (verdict === "missing") {
    throw new SigningMutationError(
      "Complete all required fields before finishing.",
      400,
    );
  }
}

type Part11SignatureRecord = {
  /** How the signer gave both parts of their signature again. */
  credential: "account_password";
  meaning: NonNullable<SigningSignerRow["signatureMeaning"]>;
  meaningStatement: string;
  reauthenticatedAt: number;
  userId: string;
};

function buildSignedAuditEvent(input: {
  authMethods: readonly SignerCheckMethod[];
  envelopeId: string;
  part11?: Part11SignatureRecord | null;
  providerSignature?: ProviderSignatureEvidence | null;
  signatureMethods: readonly string[];
  requestMeta: SigningRequestMeta;
  signer: ReturnType<typeof signerRecordSchema.parse>;
  submittedAt: number;
  timezoneOffsetMinutes: number;
  walletConsent?: WalletConsentReceipt | null;
  presentedViewSha256?: string;
}): AuditEventRecord {
  return {
    actorEmail: input.signer.email,
    actorType: "signer",
    createdAt: input.submittedAt,
    envelopeId: input.envelopeId,
    event: "signed",
    id: randomUUID(),
    ipAddress: input.requestMeta.ipAddress ?? null,
    metadata: {
      signerEmail: input.signer.email,
      signerId: input.signer.id,
      signerName: input.signer.name,
      signerOrder: input.signer.signOrder,
      authMethods: [...input.authMethods],
      signatureMethods: [...input.signatureMethods],
      timezoneOffsetMinutes: input.timezoneOffsetMinutes,
      ...(input.part11 ? { part11: input.part11 } : {}),
      ...(input.providerSignature
        ? { providerSignature: input.providerSignature }
        : {}),
      ...(input.walletConsent ? { walletConsent: input.walletConsent } : {}),
      ...(input.presentedViewSha256 ? { presentedViewSha256: input.presentedViewSha256 } : {}),
    },
    userAgent: input.requestMeta.userAgent ?? null,
  };
}

function buildDeclinedAuditEvent(input: {
  declinedAt: number;
  envelopeId: string;
  reason?: string;
  requestMeta: SigningRequestMeta;
  signer: ReturnType<typeof signerRecordSchema.parse>;
}): AuditEventRecord {
  return {
    actorEmail: input.signer.email,
    actorType: "signer",
    createdAt: input.declinedAt,
    envelopeId: input.envelopeId,
    event: "declined",
    id: randomUUID(),
    ipAddress: input.requestMeta.ipAddress ?? null,
    metadata: {
      ...(input.reason ? { reason: input.reason } : {}),
      signerEmail: input.signer.email,
      signerId: input.signer.id,
      signerName: input.signer.name,
      signerOrder: input.signer.signOrder,
    },
    userAgent: input.requestMeta.userAgent ?? null,
  };
}

function applyFieldUpdatesToRecords(
  fields: Array<ReturnType<typeof fieldRecordSchema.parse>>,
  fieldUpdates: Map<string, FieldPersistenceUpdate>,
  updatedAt: number,
) {
  return fields.map((field) => {
    if (!field.id) {
      return field;
    }

    const update = fieldUpdates.get(field.id);

    if (!update) {
      return field;
    }

    return fieldRecordSchema.parse({
      ...field,
      checked: update.checked,
      imageKey: update.imageKey,
      inputMethod: update.inputMethod,
      submittedAt: update.submittedAt,
      updatedAt,
      value: update.value,
    });
  });
}

function applyCurrentSignerCompletion(
  signers: Array<ReturnType<typeof signerRecordSchema.parse>>,
  currentSignerId: string,
  submittedAt: number,
) {
  return signers.map((signer) => {
    if (signer.id !== currentSignerId) {
      return signer;
    }

    return signerRecordSchema.parse({
      ...signer,
      signedAt: submittedAt,
      signingTokenExpiresAt: null,
      signingTokenHash: null,
      status: "signed",
      updatedAt: submittedAt,
    });
  });
}

function applyCurrentSignerDecline(
  signers: Array<ReturnType<typeof signerRecordSchema.parse>>,
  currentSignerId: string,
  declinedAt: number,
  reason?: string,
) {
  return signers.map((signer) => {
    if (signer.id !== currentSignerId) {
      return signer;
    }

    return signerRecordSchema.parse({
      ...signer,
      declineReason: reason ?? null,
      declinedAt,
      signingTokenExpiresAt: null,
      signingTokenHash: null,
      status: "declined",
      updatedAt: declinedAt,
    });
  });
}

async function buildCompletionMessages(input: {
  attachments: {
    holderReceipt?: Uint8Array;
    recipientCertificate: Uint8Array;
    signedPdf: Uint8Array;
  };
  copyRecipients: readonly CopyRecipientRecord[];
  database?: DbExecutor;
  envelopeId: string;
  envelopeTitle: string;
  quoteVersion?: QuoteVersion | null;
  sender: SenderRow;
  signers: Array<ReturnType<typeof signerRecordSchema.parse>>;
}): Promise<PreparedCompletionMessage[]> {
  const fileNameStem =
    sanitizeFileNameSegment(quoteInboxTitle(input.envelopeTitle, input.quoteVersion)) ||
    `envelope-${input.envelopeId}`;
  const standardAttachments: EmailAttachment[] = [
    {
      content: input.attachments.signedPdf,
      contentType: "application/pdf",
      filename: `${fileNameStem} - signed.pdf`,
    },
    {
      content: input.attachments.recipientCertificate,
      contentType: "application/pdf",
      filename: `${fileNameStem} - certificate.pdf`,
    },
  ];
  const holderAttachment: EmailAttachment | undefined = input.attachments.holderReceipt
    ? {
        content: input.attachments.holderReceipt,
        contentType: "application/json",
        filename: `${fileNameStem} - holder receipt.json`,
      }
    : undefined;
  const offerVerificationBundle = Boolean(
    holderAttachment &&
      holderAttachment.content.byteLength > 0 &&
      holderAttachment.content.byteLength <= MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES &&
      input.attachments.signedPdf.byteLength > 0 &&
      input.attachments.signedPdf.byteLength <= MAX_VERIFICATION_BUNDLE_PDF_BYTES,
  );
  const senderName = normalizeSenderName(input.sender);
  const branding = await getBranding();
  const subject = completionEmailSubject(input.envelopeTitle, input.quoteVersion);
  const legacySubject = input.quoteVersion ? `"${input.envelopeTitle}" is fully signed` : undefined;
  // Signers first, then the people who only get a copy: the place in this
  // list is part of each message's idempotency key.
  const recipients = [
    ...input.signers.map((signer) => ({ ...signer, copyOnly: false })),
    ...input.copyRecipients.map((recipient) => ({
      ...recipient,
      copyOnly: true,
    })),
  ];
  const signerMessages: PreparedCompletionMessage[] = recipients.map((signer) => {
    const signerId = signer.id;
    if (!signerId) {
      throw new SigningMutationError(
        "Completed signer records must include an id.",
        500,
      );
    }

    return {
      legacySubject,
      recipient: signer.email,
      role: signer.copyOnly ? "copy" : "guest",
      signerId,
      subject,
      async createMessage(database = input.database) {
        const issuedAt = Math.floor(Date.now() / 1000);

        const [signedLink, redactedEvidenceLink] = await Promise.all([
          createRecipientDownloadLink(
            {
              envelopeId: input.envelopeId,
              fileType: "signed",
              includeVerificationBundle: !signer.copyOnly && offerVerificationBundle,
              issuedAt,
              signerId,
            },
            {
              database,
            },
          ),
          // Recipient certificate downloads resolve to the redacted certificate PDF.
          createRecipientDownloadLink(
            {
              envelopeId: input.envelopeId,
              fileType: "evidence",
              issuedAt,
              signerId,
            },
            {
              database,
            },
          ),
        ]);

        // A copy recipient receives the signed PDF and redacted certificate as
        // before, but not the private opening. Each signing guest receives the
        // same receipt as their sealed PDF in this one completion delivery.
        const attachments = signer.copyOnly || !holderAttachment
          ? standardAttachments
          : [...standardAttachments, holderAttachment];
        const attach = fitsAsAttachments(attachments);
        return {
          ...buildCompletionSignerEmail({
            attached: attach,
            hasPrivateReceipt: !signer.copyOnly && Boolean(holderAttachment),
            branding,
            copyOnly: signer.copyOnly,
            envelopeId: input.envelopeId,
            envelopeTitle: input.envelopeTitle,
            quoteVersion: input.quoteVersion,
            evidenceDownloadUrl: redactedEvidenceLink.url,
            senderName,
            signedDownloadUrl: signedLink.url,
            verificationBundleUrl: signedLink.verificationBundleUrl,
            signerEmail: signer.email,
            signerName: signer.name,
          }),
          // Keep the standalone receipt attached even when a large PDF
          // forces the PDF and certificate onto their download links.
          ...(attach
            ? { attachments }
            : !signer.copyOnly && holderAttachment
              ? { attachments: [holderAttachment] }
              : {}),
        };
      },
    };
  });
  // A workspace sender whose notice address cannot be opened here gets no
  // message (envelope-owner.ts); everyone else is told as always.
  const messages: PreparedCompletionMessage[] = [
    ...(input.sender.email
      ? [
          {
            createMessage: async () => buildCompletionSenderEmail({
              branding,
              envelopeId: input.envelopeId,
              envelopeTitle: input.envelopeTitle,
              quoteVersion: input.quoteVersion,
              reviewPath: input.sender.reviewPath,
              senderEmail: input.sender.email,
              senderName,
              verificationBundleUrl: offerVerificationBundle
                ? new URL(
                    `/api/workspace/agreements/${encodeURIComponent(input.envelopeId)}/download?file=verification-bundle`,
                    getEnvelopeUrl(input.envelopeId, input.sender.reviewPath),
                  ).href
                : undefined,
            }),
            legacySubject,
            recipient: input.sender.email,
            role: "owner" as const,
            signerId: null,
            subject,
          },
        ]
      : []),
    ...signerMessages,
  ];

  return messages;
}

async function sendCompletionEmails(
  input: Parameters<typeof buildCompletionMessages>[0] & { emailService: EmailService },
) {
  const messages = await buildCompletionMessages(input);
  await deliverCompletionMessages(messages, input);
}

async function deliverCompletionMessages(
  messages: Awaited<ReturnType<typeof buildCompletionMessages>>,
  input: { database?: DbExecutor; emailService: EmailService; envelopeId: string },
) {
  // One by one: Resend's batch endpoint does not take attachments. Each
  // message is tried even if another fails, so one bad address does not cost
  // everyone else their copy.
  const failures: unknown[] = [];

  for (const [index, { createMessage, signerId }] of messages.entries()) {
    try {
      const message = await createMessage(input.database);
      const delivery = await input.emailService.send(message, {
        idempotencyKey: `completion/${input.envelopeId}/${String(index)}`,
      });

      await recordEmailSent(
        {
          envelopeId: input.envelopeId,
          messageId: delivery.messageId,
          recipient: message.to,
          signerId,
          template: "completion_notification",
        },
        input.database,
      );
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, "Some completion emails were not sent.");
  }
}

export class SigningMutationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "SigningMutationError";
    this.statusCode = statusCode;
  }
}

/** The signer must pass the sender's extra checks before going further. */
export class SigningVerificationRequiredError extends Error {
  readonly details: SigningVerificationState;
  readonly statusCode = 401;

  constructor(details: SigningVerificationState) {
    super("Confirm your identity to open this document.");
    this.name = "SigningVerificationRequiredError";
    this.details = details;
  }
}

/**
 * Asks Dual single-agreement mode (src/lib/dual-human) whether a step is
 * held back for this envelope. False for every envelope but the one
 * agreement the mode is bound to, and always false with the mode off. When
 * the mode cannot tell, the signature is not taken: the signer is asked to
 * try again, and nothing about the operator's setup is shown to them.
 */
async function heldForDualHuman(
  isHeld: () => Promise<boolean>,
): Promise<boolean> {
  try {
    return await isHeld();
  } catch (error) {
    if (error instanceof DualHumanError) {
      console.error("[dual-human] signing refused:", error.message);
      throw new SigningMutationError(
        "This document cannot be signed right now. Try again in a little while.",
        503,
      );
    }

    throw error;
  }
}

/**
 * A Dual workspace's agreement of 1 to 10 guests (src/lib/dual-tenant/turn.ts):
 * inside the transaction that takes a guest's signature, with the envelope's
 * row held, it must still be exactly their turn, inside the envelope's and
 * their link's deadlines, and the agreement must still invite its guests the
 * way (`routing`) this submission is taken. The guest is told only that the
 * link is no longer active.
 */
async function assertTenantV2Turn(
  tx: DbExecutor,
  envelopeId: string,
  signerId: string,
  routing: TenantRouting,
): Promise<void> {
  const problem = await tenantV2TurnProblem(tx, {
    envelopeId,
    now: Math.floor(Date.now() / 1000),
    routing,
    signerId,
  });

  if (problem) {
    console.error(
      `[dual-tenant] signature not taken for envelope ${envelopeId}: ${problem}`,
    );
    throw new SigningMutationError(
      "This signing link is no longer active.",
      409,
    );
  }
}

/**
 * Sends the completion emails of a completed envelope that did not get
 * them when its last signer signed. Only Dual single-agreement mode holds
 * them back, and its operator command calls this once the completion is
 * confirmed on Dual. The files attached and linked are the stored ones,
 * exactly as sealed; nothing is rendered or sealed again.
 */
export async function sendHeldCompletionEmails(
  envelopeId: string,
  {
    database = getDb(),
    emailService = createEmailService(),
    storageService = createStorageService(),
  }: {
    database?: DbExecutor;
    emailService?: EmailService;
    storageService?: StorageService;
  } = {},
): Promise<void> {
  const messages = await prepareHeldCompletionMessages(envelopeId, database, storageService);
  await deliverCompletionMessages(messages, { database, emailService, envelopeId });
}

export async function prepareHeldCompletionMessages(
  envelopeId: string,
  database: DbExecutor,
  storageService: StorageService,
  expectedSha256?: string,
) {
  const envelope = await getEnvelopeRow(envelopeId, database);

  if (
    !envelope ||
    envelope.status !== "completed" ||
    !envelope.signedPdfKey ||
    !envelope.evidenceKey
  ) {
    throw new SigningMutationError(
      "Only a completed envelope has completion emails.",
      409,
    );
  }

  const sender = await getSenderRow(envelope.userId, database, envelope.id);

  if (!sender) {
    throw new SigningMutationError("The envelope has no sender.", 409);
  }

  const [signedPdf, recipientCertificate] = await Promise.all([
    storageService.getObject(envelope.signedPdfKey),
    storageService.getObject(getRecipientCertificateKey(envelope.evidenceKey)),
  ]);

  if (expectedSha256 !== undefined &&
      createHash("sha256").update(signedPdf.body).digest("hex") !== expectedSha256) {
    throw new SigningMutationError("The signed PDF differs from its completion record.", 409);
  }
  const workspaceId = workspaceIdOfOwner(envelope.userId);
  const holderReceipt = workspaceId
    ? await tenantHolderReceiptDocument(database, workspaceId, envelope.id)
    : null;

  return buildCompletionMessages({
    attachments: {
      ...(holderReceipt ? { holderReceipt: Buffer.from(holderReceipt, "utf8") } : {}),
      recipientCertificate: recipientCertificate.body,
      signedPdf: signedPdf.body,
    },
    copyRecipients: await listCopyRecipientRows(envelopeId, database),
    database,
    envelopeId,
    envelopeTitle: envelope.title,
    quoteVersion: await readGuestQuote(database, envelopeId, envelope.title, () => storageService),
    sender,
    signers: (await listSignerRows(envelopeId, database)).map(mapSignerRow),
  });
}

async function assertSignerChecksPassed(
  context: ResolvedSigningContext,
  verifiedMethods: readonly SignerCheckMethod[],
  database: DbExecutor,
): Promise<{ passed: SignerCheckMethod[]; state: SignerCheckState }> {
  const state = await getSignerCheckState(context.signer.id!, database);
  const required = requiredSignerChecks(state);
  const pending = required.filter(
    (method) => !verifiedMethods.includes(method),
  );

  if (pending.length > 0) {
    const title = context.envelope.title;
    throw new SigningVerificationRequiredError({
      emailCodeSentAt: state.emailCodeSentAt,
      envelopeTitle: workspaceIdOfOwner(context.envelope.userId) ? quoteIdFromTitle(title) ?? title : title,
      maskedEmail: maskEmailAddress(context.signer.email),
      pending,
      required,
      senderName: normalizeSenderName(context.sender),
    });
  }

  return { passed: required, state };
}

function signerAuditMetadata(context: ResolvedSigningContext) {
  return {
    signerEmail: context.signer.email,
    signerId: context.signer.id,
    signerName: context.signer.name,
    signerOrder: context.signer.signOrder,
  };
}

/** Emails the signer a one-time code, when the sender asked for one. */
export async function sendSignerEmailCode(
  token: string,
  {
    database = getDb(),
    emailService: givenEmailService,
  }: { database?: DbPool; emailService?: EmailService } = {},
): Promise<{ emailCodeSentAt: number; maskedEmail: string }> {
  const context = await resolveSigningContext(token, { database });
  const state = await getSignerCheckState(context.signer.id!, database);
  const now = Math.floor(Date.now() / 1000);

  if (!state.requireEmailCode) {
    throw new SigningMutationError("No code is needed for this link.", 400);
  }

  if (
    state.emailCodeSentAt !== null &&
    now - state.emailCodeSentAt < EMAIL_CODE_RESEND_SECONDS &&
    state.emailCodeHash
  ) {
    return {
      emailCodeSentAt: state.emailCodeSentAt,
      maskedEmail: maskEmailAddress(context.signer.email),
    };
  }

  const emailService = await agreementEmailService({
    database,
    envelopeId: context.envelope.id,
    workspaceId: workspaceIdOfOwner(context.envelope.userId),
    fallback: () => givenEmailService ?? createEmailService(),
  });
  const issued = issueEmailCode();
  const branding = await getBranding();
  const quoteVersion = await readGuestQuote(database, context.envelope.id, context.envelope.title);
  const emailTitle = quoteInboxTitle(context.envelope.title, quoteVersion);
  // Claim the resend window and save the code in one statement, so two
  // tabs cannot both send, leaving one emailed code already replaced.
  const presentedTokenHash = hashOpaqueToken(token);
  const claimed = await database.query(
    `
      UPDATE signers
      SET
        email_code_hash = $1,
        email_code_expires_at = $2,
        email_code_attempts = 0,
        email_code_sent_at = $3
      WHERE id = $4
        AND signing_token_hash = $6
        AND (
          email_code_hash IS NULL
          OR email_code_sent_at IS NULL
          OR email_code_sent_at <= $5
        )
    `,
    [
      issued.hash,
      now + EMAIL_CODE_TTL_SECONDS,
      now,
      context.signer.id,
      now - EMAIL_CODE_RESEND_SECONDS,
      presentedTokenHash,
    ],
  );

  if (claimed.rowCount !== 1) {
    const stillThisLink = await queryOne<{ id: string }>(
      database,
      `
        SELECT id
        FROM signers
        WHERE id = $1 AND signing_token_hash = $2
      `,
      [context.signer.id, presentedTokenHash],
    );

    if (!stillThisLink) {
      throw new SigningAccessError("closed");
    }

    const current = await getSignerCheckState(context.signer.id!, database);

    return {
      emailCodeSentAt: current.emailCodeSentAt ?? now,
      maskedEmail: maskEmailAddress(context.signer.email),
    };
  }

  const minutes = Math.round(EMAIL_CODE_TTL_SECONDS / 60);
  const textBody = [
    `Hi ${context.signer.name},`,
    "",
    `Your code to open "${emailTitle}" in ${branding.productName} is:`,
    "",
    issued.code,
    "",
    `It works for ${String(minutes)} minutes. If you did not just open a signing link, ignore this email.`,
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(context.signer.name)},</p>`,
    `<p>Your code to open &ldquo;${escapeHtml(emailTitle)}&rdquo; in ${escapeHtml(branding.productName)} is:</p>`,
    emailCode(issued.code),
    `<p>It works for ${String(minutes)} minutes. If you did not just open a signing link, ignore this email.</p>`,
  ].join("");
  const body = withUserEmailLegalFooter({
    htmlBody,
    textBody,
    presentation: { heading: "Your signing code", preheader: `Enter this code to open ${emailTitle}. It expires in ${minutes} minutes.` },
  }, branding);
  let delivery: Awaited<ReturnType<EmailService["send"]>>;

  try {
    delivery = await emailService.send({
      htmlBody: body.htmlBody,
      subject: `Your code for "${emailTitle}"`,
      template: "signing_code",
      textBody: body.textBody,
      to: context.signer.email,
    });
  } catch (error) {
    // Not sent, so the signer may ask again at once.
    await database.query(
      `
        UPDATE signers
        SET
          email_code_hash = NULL,
          email_code_expires_at = NULL,
          email_code_sent_at = NULL,
          email_code_attempts = 0
        WHERE id = $1 AND email_code_hash = $2
      `,
      [context.signer.id, issued.hash],
    );
    throw error;
  }

  await recordEmailSent(
    {
      envelopeId: context.envelope.id,
      messageId: delivery.messageId,
      recipient: context.signer.email,
      signerId: context.signer.id,
      template: "signing_code",
    },
    database,
  );

  return {
    emailCodeSentAt: now,
    maskedEmail: maskEmailAddress(context.signer.email),
  };
}

/**
 * Checks an access code or emailed code. Returns every check this browser
 * has now passed, for the caller to store in the link's cookie.
 */
function describeCredentialFailure(result: {
  attemptsLeft: number;
  identityNotConfirmed?: true;
  locked: boolean;
}): string {
  if (result.identityNotConfirmed) {
    return "Your account cannot sign this document right now: an administrator has to confirm your identity, and your email address must be confirmed. Ask the sender or an administrator.";
  }

  if (result.locked) {
    return `This account is locked for signing after ${MAX_SIGNING_PASSWORD_ATTEMPTS} wrong passwords. Ask an administrator to unlock it.`;
  }

  return `That email address or password is not right. ${result.attemptsLeft} ${result.attemptsLeft === 1 ? "try is" : "tries are"} left before the account is locked for signing.`;
}

export async function verifySignerCheck(
  token: string,
  input: unknown,
  {
    database = getDb(),
    emailService,
    requestMeta = {},
    verifiedMethods = [],
    verifyPassword,
  }: SubmitSigningOptions = {},
): Promise<SignerCheckMethod[]> {
  const parsed = signerCheckRequestSchema.parse(input);
  const context = await resolveSigningContext(token, { database });
  const state = await getSignerCheckState(context.signer.id!, database);
  const now = Math.floor(Date.now() / 1000);
  let passed = false;

  if (!requiredSignerChecks(state).includes(parsed.method)) {
    throw new SigningMutationError("This check is not needed.", 400);
  }

  if (parsed.method === "account") {
    const result = await checkSigningCredentials(
      {
        email: parsed.email,
        ipAddress: requestMeta.ipAddress ?? null,
        password: parsed.password,
        userAgent: requestMeta.userAgent ?? null,
        userId: state.accountUserId!,
      },
      { database, emailService, verifyPassword },
    );

    passed = result.ok;

    if (!result.ok) {
      await recordAuditEvent(
        {
          actorEmail: context.signer.email,
          actorType: "signer",
          envelopeId: context.envelope.id,
          event: "verification_failed",
          ipAddress: requestMeta.ipAddress ?? null,
          metadata: {
            ...signerAuditMetadata(context),
            locked: result.locked,
            method: parsed.method,
          },
          userAgent: requestMeta.userAgent ?? null,
        },
        database,
      );

      throw new SigningMutationError(describeCredentialFailure(result), 400);
    }
  } else if (parsed.method === "access_code") {
    passed = checkAccessCode(parsed.code, state.accessCodeHash!);
  } else {
    // Count the attempt and read the code in one statement, so parallel
    // guesses cannot share an attempt.
    const attempt = await database.query<{
      attempts: number;
      hash: string;
    }>(
      `
        UPDATE signers
        SET email_code_attempts = email_code_attempts + 1
        WHERE id = $1
          AND signing_token_hash = $4
          AND email_code_hash IS NOT NULL
          AND email_code_expires_at >= $2
          AND email_code_attempts < $3
        RETURNING email_code_hash AS hash, email_code_attempts AS attempts
      `,
      [context.signer.id, now, EMAIL_CODE_MAX_ATTEMPTS, hashOpaqueToken(token)],
    );
    const current = attempt.rows[0];

    if (!current) {
      throw new SigningMutationError(
        "That code has expired. Send a new one.",
        410,
      );
    }

    if (checkEmailCode(parsed.code, current.hash)) {
      // Used once: only the request that clears it passes.
      const consumed = await database.query(
        `
          UPDATE signers
          SET email_code_hash = NULL, email_code_expires_at = NULL
          WHERE id = $1 AND email_code_hash = $2
        `,
        [context.signer.id, current.hash],
      );

      passed = consumed.rowCount === 1;
    } else if (current.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
      await database.query(
        `
          UPDATE signers
          SET email_code_hash = NULL, email_code_expires_at = NULL
          WHERE id = $1 AND email_code_hash = $2
        `,
        [context.signer.id, current.hash],
      );
    }
  }

  await recordAuditEvent(
    {
      actorEmail: context.signer.email,
      actorType: "signer",
      envelopeId: context.envelope.id,
      event: passed ? "verified" : "verification_failed",
      ipAddress: requestMeta.ipAddress ?? null,
      metadata: { ...signerAuditMetadata(context), method: parsed.method },
      userAgent: requestMeta.userAgent ?? null,
    },
    database,
  );

  if (!passed) {
    throw new SigningMutationError("That code is not right.", 400);
  }

  return [...new Set([...verifiedMethods, parsed.method])];
}

/** Records that the signer agreed to use electronic records and signatures. */
export async function recordSignerConsent(
  token: string,
  input: unknown,
  {
    database = getDb(),
    requestMeta = {},
    verifiedMethods = [],
  }: SubmitSigningOptions = {},
): Promise<{ consentedAt: number }> {
  const parsed = signerConsentRequestSchema.parse(input);
  const context = await resolveSigningContext(token, { database });
  const { state } = await assertSignerChecksPassed(
    context,
    verifiedMethods,
    database,
  );

  if (parsed.disclosureVersion !== ELECTRONIC_RECORDS_DISCLOSURE_VERSION) {
    throw new SigningMutationError(
      "The disclosure has changed. Reload the page to read the current one.",
      409,
    );
  }

  if (state.consentedAt !== null) {
    return { consentedAt: state.consentedAt };
  }

  const consentedAt = Math.floor(Date.now() / 1000);
  const presentedTokenHash = hashOpaqueToken(token);

  await withTransaction(async (tx) => {
    const updated = await tx.query(
      `
        UPDATE signers
        SET consented_at = $1
        WHERE id = $2
          AND consented_at IS NULL
          AND status = 'notified'
          AND signing_token_hash = $3
      `,
      [consentedAt, context.signer.id, presentedTokenHash],
    );

    if (updated.rowCount !== 1) {
      const current = await queryOne<{
        consentedAt: number | null;
        signingTokenHash: string | null;
      }>(
        tx,
        `
          SELECT
            consented_at AS "consentedAt",
            signing_token_hash AS "signingTokenHash"
          FROM signers
          WHERE id = $1
        `,
        [context.signer.id],
      );

      if (!current || current.signingTokenHash !== presentedTokenHash) {
        throw new SigningAccessError("closed");
      }

      return;
    }

    await recordAuditEvent(
      {
        actorEmail: context.signer.email,
        actorType: "signer",
        createdAt: consentedAt,
        envelopeId: context.envelope.id,
        event: "consented",
        ipAddress: requestMeta.ipAddress ?? null,
        metadata: {
          ...signerAuditMetadata(context),
          disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
          statement: CONSENT_STATEMENT,
        },
        userAgent: requestMeta.userAgent ?? null,
      },
      tx,
    );
  }, database);

  return { consentedAt };
}

async function resolveSigningContext(
  token: string,
  {
    database = getDb(),
  }: {
    database?: DbExecutor;
  } = {},
): Promise<ResolvedSigningContext> {
  const signerRow = await getSignerRowBySigningTokenHash(
    hashOpaqueToken(token),
    database,
  );

  if (!signerRow) {
    // Withdrawal, correction and completed signatures can all remove this
    // hash. Give an unknown link the same answer without recovering its owner.
    throw new SigningAccessError("closed");
  }

  const envelopeRow = await getEnvelopeRow(signerRow.envelopeId, database);

  if (!envelopeRow) {
    throw new SigningAccessError("closed");
  }

  const workspaceId = workspaceIdOfOwner(envelopeRow.userId);
  if (envelopeRow.status === "voided") {
    throw new SigningAccessError(workspaceId ? "closed" : "voided");
  }

  if (envelopeRow.status === "declined") {
    throw new SigningAccessError("declined");
  }

  const signers = (await listSignerRows(envelopeRow.id, database)).map(
    mapSignerRow,
  );
  const signer = signers.find((entry) => entry.id === signerRow.id);

  if (!signer) {
    throw new SigningAccessError("closed");
  }

  if (signer.status === "signed") {
    throw new SigningAccessError("already-signed");
  }

  if (signer.signingTokenHash !== signerRow.signingTokenHash) {
    throw new SigningAccessError("closed");
  }

  if (typeof signer.signOrder !== "number") {
    throw new SigningAccessError("expired");
  }

  if (workspaceId && (await isWithdrawalHeld(envelopeRow.id, database))) {
    throw new SigningAccessError("closed");
  }

  const now = Math.floor(Date.now() / 1000);
  const signingTokenExpiresAt = signer.signingTokenExpiresAt ?? null;

  if (
    envelopeRow.status !== "sent" ||
    signer.status !== "notified" ||
    signer.envelopeId !== envelopeRow.id ||
    (signingTokenExpiresAt !== null && signingTokenExpiresAt < now) ||
    // The envelope's own deadline, whatever the link says.
    isEnvelopeExpired(envelopeRow, now)
  ) {
    throw new SigningAccessError("expired");
  }

  if (workspaceId && !(await isTenantApprovalClear(database, envelopeRow.id))) {
    throw new SigningAccessError("expired");
  }

  const sender = await getSenderRow(
    envelopeRow.userId,
    database,
    envelopeRow.id,
  );

  if (!sender) {
    throw new SigningAccessError("expired");
  }

  return {
    envelope: mapEnvelopeRow(envelopeRow),
    fields: (await listFieldRows(envelopeRow.id, database)).map(mapFieldRow),
    pages: (await listPageRows(envelopeRow.id, database)).map(mapPageRow),
    sender,
    signer,
    signers,
  };
}

export async function saveSigningProgressForToken(
  token: string,
  input: unknown,
  { database = getDb(), verifiedMethods = [], tenant = tenantContextOrNull() }: {
    database?: DbPool;
    verifiedMethods?: readonly SignerCheckMethod[];
    tenant?: TenantContext | null;
  } = {},
) {
  const submission = signingProgressInput.parse(input);
  const context = await resolveSigningContext(token, { database });
  const { state: checks } = await assertSignerChecksPassed(context, verifiedMethods, database);
  const routing = await tenantV2RoutingOf(context.envelope.userId, context.envelope.id, database);
  const signerId = context.signer.id;
  if (
    !tenant || !routing || !signerId || !checks.consentedAt ||
    context.envelope.part11 || context.envelope.signatureLevel === "advanced" ||
    context.envelope.signatureLevel === "qualified" || !(await signingProgressAvailable(database))
  ) {
    throw new SigningMutationError("Progress cannot be saved for this agreement.", 409);
  }
  const owned = new Map(context.fields.filter(field => field.signerId === context.signer.id)
    .map(field => [field.id, field]));
  const unique = new Set<string>();
  for (const answer of submission.fields) {
    const field = owned.get(answer.fieldId);
    if (!field || field.type !== answer.type || unique.has(answer.fieldId)) {
      throw new SigningMutationError("Save answers for your own fields only.", 400);
    }
    unique.add(answer.fieldId);
    if ("inputMethod" in answer && answer.inputMethod === "drawn") parsePngDataUrl(answer.imageDataUrl);
  }

  const { id: envelopeId } = context.envelope;
  const subject = { envelopeId, signerId, tokenHash: hashOpaqueToken(token) };
  return withTransaction(async tx => {
    await lockSentEnvelope(envelopeId, tx);
    await lockSignerForPresentedToken(tx, subject);
    await assertTenantV2Turn(tx, envelopeId, subject.signerId, routing);
    const result = await storeSigningProgress(tenant, tx, subject, submission.fields, submission.revision);
    if (result.state === "conflict")
      throw new SigningMutationError("A newer version was saved. Reopen the invitation to continue from that version.", 409);
    if (result.state === "unavailable")
      throw new SigningMutationError("The agreement’s current Dual record could not be confirmed. Try saving again shortly.", 503);
    return { revision: result.revision, savedAt: result.savedAt };
  }, database);
}

async function signingFieldView(context: ResolvedSigningContext, peersHidden: boolean, storageService: StorageService) {
  const signerNamesById = new Map(
    context.signers.map((signer) => [signer.id, signer.name] as const),
  );
  const signerOrdersById = new Map(
    context.signers.map((signer) => [signer.id, signer.signOrder] as const),
  );
  const currentSignerOrder = context.signer.signOrder ?? 0;

  const currentSignerFields = context.fields
    .filter((field) => field.signerId === context.signer.id)
    .map((field) => ({
      groupId: field.groupId,
      height: field.height,
      id: field.id,
      label: field.label,
      options: field.options,
      page: field.page,
      required: field.required,
      signerId: field.signerId,
      signerName: context.signer.name,
      type: field.type,
      width: field.width,
      x: field.x,
      y: field.y,
    }));

  const visibleFields = await Promise.all(
    context.fields
      .filter((field) => {
        const signerOrder = signerOrdersById.get(field.signerId);

        return (
          !peersHidden &&
          typeof signerOrder === "number" &&
          signerOrder < currentSignerOrder &&
          typeof field.submittedAt === "number"
        );
      })
      .map(async (field) => ({
        checked: field.checked ?? null,
        height: field.height,
        id: field.id,
        imageDataUrl: field.imageKey
          ? await buildImageDataUrl(field.imageKey, storageService)
          : null,
        inputMethod: field.inputMethod ?? null,
        label: field.label,
        page: field.page,
        required: field.required,
        signerId: field.signerId,
        signerName: signerNamesById.get(field.signerId) ?? "Signed field",
        submittedAt: field.submittedAt!,
        type: field.type,
        value: field.value ?? null,
        width: field.width,
        x: field.x,
        y: field.y,
      })),
  );

  return {
    currentSignerFields: currentSignerFields.map(field => signingCurrentFieldSchema.parse(field)),
    visibleFields: visibleFields.map(field => signingVisibleFieldSchema.parse(field)),
  };
}

async function expectedSigningView(
  context: ResolvedSigningContext,
  peersHidden: boolean,
  storage: StorageService,
  reported?: string,
) {
  const source = context.envelope.sourcePdfHash;
  if (!source || !/^[a-f0-9]{64}$/.test(source))
    throw new SigningMutationError("The signing document fingerprint is unavailable.", 409);
  const view = await signingFieldView(context, peersHidden, storage);
  const digest = createHash("sha256").update(signingViewDocument(source, view)).digest("hex");
  if (reported !== undefined && reported !== digest)
    throw new SigningMutationError("The document or its signing fields changed. Reopen it and review the displayed version.", 409);
  return digest;
}

export async function getSigningPayloadForToken(
  token: string,
  {
    database = getDb(),
    requestMeta = {},
    tenant,
    verifiedMethods = [],
  }: {
    database?: DbPool;
    requestMeta?: SigningRequestMeta;
    tenant?: TenantContext | null;
    verifiedMethods?: readonly SignerCheckMethod[];
  } = {},
): Promise<SigningPayload> {
  const context = await resolveSigningContext(token, { database });
  const { state: checkState } = await assertSignerChecksPassed(
    context,
    verifiedMethods,
    database,
  );
  const storageService = createStorageService();
  const branding = await getBranding();

  await recordViewedEventOnce(context, requestMeta, database);

  // A Dual workspace's parallel agreement: its guests sign in any order, so
  // each sees the document with their own fields only, never what another
  // guest entered, whoever happened to sign first. The sealed document has
  // everyone's.
  const peerRouting = await tenantV2RoutingOf(
    context.envelope.userId,
    context.envelope.id,
    database,
  );
  const peersHidden = peerRouting !== null && peerRouting !== "ordered";
  const progressContext = peerRouting !== null && !context.envelope.part11 &&
    context.envelope.signatureLevel !== "advanced" && context.envelope.signatureLevel !== "qualified"
    ? tenant !== undefined ? tenant : tenantContextOrNull()
    : null;
  const progressEnabled = progressContext !== null && await signingProgressAvailable(database);
  const progressSignerId = context.signer.id;
  const savedProgress = progressEnabled && checkState.consentedAt && progressSignerId
    ? await readSigningProgress(progressContext, database, {
        envelopeId: context.envelope.id, signerId: progressSignerId, tokenHash: hashOpaqueToken(token),
      })
    : undefined;

  const { currentSignerFields, visibleFields } = await signingFieldView(context, peersHidden, storageService);

  const priorVersion = peerRouting
    ? (
        await database.query(
          "SELECT metadata->'priorVersion' AS prior FROM audit_events WHERE envelope_id=$1 AND event='created' AND metadata ? 'priorVersion'",
          [context.envelope.id],
        )
      ).rows[0]?.prior
    : undefined;
  const quoteVersion = await readGuestQuote(database, context.envelope.id, context.envelope.title, tenant?.storage ?? (() => storageService));
  const walletAddress =
    peerRouting === "ordered" && context.signer.id
      ? await participantWalletAddress(database, context.signer.id)
      : null;
  return signingPayloadSchema.parse({
    ...(quoteVersion ? { quoteVersion } : {}),
    ...(peerRouting && context.envelope.sourcePdfHash && context.envelope.signatureLevel === "simple" ? { verifyPresentedView: true } : {}),
    priorVersion,
    ...(walletAddress
      ? { walletConsent: { address: walletAddress, prepareUrl: `${getSigningSubmitUrl(token)}?prepare=wallet` } }
      : {}),
    ...(progressEnabled ? { progressUrl: `/api/signing/${encodeURIComponent(token)}/progress`, savedProgress } : {}),
    consentUrl: getSigningConsentUrl(token),
    consentedAt: checkState.consentedAt,
    currentSignerFields,
    disclosure: {
      sections: buildElectronicRecordsDisclosure({
        contactAddress: branding.supportAddress ?? context.sender.email,
        senderName: normalizeSenderName(context.sender),
      }),
      statement: CONSENT_STATEMENT,
      version: ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
    },
    declineUrl: getSigningDeclineUrl(token),
    documentUrl: getSigningDocumentUrl(token),
    envelopeId: context.envelope.id,
    envelopeTitle: context.envelope.title,
    pageCount: context.envelope.pageCount,
    pages: context.pages,
    part11:
      context.envelope.part11 && context.signer.signatureMeaning
        ? {
            meaning: context.signer.signatureMeaning,
            meaningLabel:
              SIGNATURE_MEANING_DETAILS[context.signer.signatureMeaning].label,
            meaningStatement:
              SIGNATURE_MEANING_DETAILS[context.signer.signatureMeaning]
                .statement,
          }
        : null,
    providerSignature:
      context.envelope.signatureLevel === "advanced" ||
      context.envelope.signatureLevel === "qualified"
        ? {
            ...(peerRouting ? { workspaceCertificate: true } : {}),
            ...(describeSigningProvider(context.envelope.signatureProvider) ?? {
              providerName: "the signing provider",
            }),
            level: context.envelope.signatureLevel,
            startUrl: `/api/signing/${encodeURIComponent(token)}/provider/start`,
          }
        : null,
    senderName: normalizeSenderName(context.sender),
    signer: {
      email: context.signer.email,
      id: context.signer.id,
      name: context.signer.name,
      order: context.signer.signOrder,
    },
    state: "ready",
    submitUrl: getSigningSubmitUrl(token),
    visibleFields,
  });
}

/**
 * For a Part 11 envelope: checks the signer's email address and password
 * again for this signature, and that they confirmed what it means. Returns
 * what goes in the "signed" audit event, or null for other envelopes.
 */
async function reauthenticatePart11Signer(
  context: ResolvedSigningContext,
  state: SignerCheckState,
  reauthentication:
    { email: string; meaningConfirmed: true; password: string } | undefined,
  {
    database,
    emailService,
    requestMeta,
    verifyPassword,
  }: {
    database: DbPool;
    emailService: () => EmailService;
    requestMeta: SigningRequestMeta;
    verifyPassword?: PasswordVerifier;
  },
): Promise<Part11SignatureRecord | null> {
  if (!context.envelope.part11 && !state.accountUserId) {
    return null;
  }

  const meaning = context.signer.signatureMeaning;

  if (!state.accountUserId || !meaning) {
    throw new SigningMutationError(
      "This document was sent for Part 11 signatures but has no account or meaning for you. Ask the sender to send it again.",
      409,
    );
  }

  if (!reauthentication) {
    throw new SigningMutationError(
      "Enter your email address and password to sign.",
      400,
    );
  }

  const result = await checkSigningCredentials(
    {
      email: reauthentication.email,
      ipAddress: requestMeta.ipAddress ?? null,
      password: reauthentication.password,
      userAgent: requestMeta.userAgent ?? null,
      userId: state.accountUserId,
    },
    { database, emailService: emailService(), verifyPassword },
  );

  if (!result.ok) {
    await recordAuditEvent(
      {
        actorEmail: context.signer.email,
        actorType: "signer",
        envelopeId: context.envelope.id,
        event: "reauthentication_failed",
        ipAddress: requestMeta.ipAddress ?? null,
        metadata: { ...signerAuditMetadata(context), locked: result.locked },
        userAgent: requestMeta.userAgent ?? null,
      },
      database,
    );

    throw new SigningMutationError(describeCredentialFailure(result), 400);
  }

  return {
    credential: "account_password",
    meaning,
    meaningStatement: SIGNATURE_MEANING_DETAILS[meaning].statement,
    reauthenticatedAt: Math.floor(Date.now() / 1000),
    userId: state.accountUserId,
  };
}

/**
 * Makes a provider-signed revision the envelope's current one, within the
 * transaction that records the signature. Refused when another revision was
 * committed since this signer began, so no signature is ever built on a
 * revision that is no longer the latest. Returns the storage key of the
 * revision it replaces (null when it was built on the source PDF), which the
 * new one contains and which can go once the transaction commits.
 */
async function commitProviderRevision(
  tx: DbExecutor,
  envelopeId: string,
  completion: ProviderSignatureCompletion,
  now: number,
): Promise<string | null> {
  // Locked, so the revision read here is the one the update below replaces.
  // The lock an UPDATE takes, as in lockSentEnvelope: a stronger one would
  // also stop audit events being added to this envelope meanwhile.
  const current = await queryOne<{ revisionKey: string | null }>(
    tx,
    `
      SELECT revision_key AS "revisionKey"
      FROM envelopes
      WHERE id = $1
        AND revision_sha256 IS NOT DISTINCT FROM $2
      FOR NO KEY UPDATE
    `,
    [envelopeId, completion.baseSha256],
  );

  if (!current) {
    throw new SigningMutationError(
      "The document changed while you were signing. Open your signing link again.",
      409,
    );
  }

  await tx.query(
    `
      UPDATE envelopes
      SET revision_key = $1, revision_sha256 = $2
      WHERE id = $3
    `,
    [completion.revision.key, completion.revision.sha256, envelopeId],
  );

  const session = await tx.query(
    `
      UPDATE provider_signing_sessions
      SET state = 'completed', completed_at = $1, secret_data = ''
      WHERE id = $2 AND envelope_id = $3 AND state = 'signing'
    `,
    [now, completion.sessionId, envelopeId],
  );

  if (session.rowCount !== 1) {
    throw new SigningMutationError("This signing session has ended.", 409);
  }

  return current.revisionKey === completion.revision.key
    ? null
    : current.revisionKey;
}

async function deleteReplacedRevision(
  key: string | null,
  storageService: StorageService,
) {
  if (key) {
    await storageService.deleteObject(key).catch(() => undefined);
  }
}

/**
 * Refuses a submission once the signer has signed, read while the envelope
 * is locked. The last signer's submission makes the envelope's final files,
 * which have fixed keys, only after this, under that lock. So of two by the
 * same signer at once (a double click, or two returns from a signing
 * provider), the second waits and stops here: it never writes over, or
 * deletes, the files the first one saved.
 */
async function assertStillSignersTurn(
  envelopeId: string,
  signerId: string,
  tx: DbExecutor,
) {
  const turn = await tx.query(
    `
      SELECT 1 FROM signers
      WHERE id = $1 AND envelope_id = $2 AND status = 'notified'
    `,
    [signerId, envelopeId],
  );

  if (turn.rowCount !== 1) {
    throw new SigningMutationError(
      "This signing link is no longer active.",
      409,
    );
  }
}

type SigningContext = Awaited<ReturnType<typeof resolveSigningContext>>;

/** What a finished envelope's sealed document and certificate are made of. */
type SealingState = {
  auditEvents: AuditEventRecord[];
  copyRecipients: CopyRecipientRecord[];
  fields: Array<ReturnType<typeof fieldRecordSchema.parse>>;
  signers: Array<ReturnType<typeof signerRecordSchema.parse>>;
};

/**
 * A Dual workspace's parallel agreement, where every guest was invited at
 * once and any may sign first (src/lib/dual-tenant/turn.ts): inside the
 * transaction that takes a guest's signature, holding the envelope's row,
 * whether this is the last signature still to come, and if so what the
 * sealed document is made of. Every other guest's committed fields, the
 * signers and the audit chain are read here, under the lock, never from
 * before it; this guest's own submission is applied on top. Null while
 * another guest has still to sign: their signature is stored, and nothing is
 * sealed.
 */
async function parallelSealingState(
  tx: DbExecutor,
  input: {
    envelopeId: string;
    fieldUpdates: Map<string, FieldPersistenceUpdate>;
    signedAuditEvent: AuditEventRecord;
    signerId: string;
    submittedAt: number;
  },
): Promise<SealingState | null> {
  const signers = (await listSignerRows(input.envelopeId, tx)).map(
    mapSignerRow,
  );

  if (
    signers.some(
      (signer) => signer.id !== input.signerId && signer.status !== "signed",
    )
  ) {
    return null;
  }

  // Nothing joins the audit chain until this transaction ends, so the
  // certificate lists every event before this signature.
  await lockEnvelopeAuditChain(input.envelopeId, tx);

  return {
    auditEvents: [
      ...(await listAuditEventsForEnvelope(input.envelopeId, tx)),
      input.signedAuditEvent,
    ],
    copyRecipients: await listCopyRecipientRows(input.envelopeId, tx),
    fields: applyFieldUpdatesToRecords(
      (await listFieldRows(input.envelopeId, tx)).map(mapFieldRow),
      input.fieldUpdates,
      input.submittedAt,
    ),
    signers: applyCurrentSignerCompletion(
      signers,
      input.signerId,
      input.submittedAt,
    ),
  };
}

/**
 * A Dual workspace's parallel agreement, once the transaction that took a
 * guest's signature has failed: removes the files it stored that nothing
 * committed uses, as read holding the envelope's row. That transaction may
 * have committed after all (its COMMIT went through and the answer was
 * lost), and once it ended the envelope was free: another submission, the
 * last signature remaining, may have sealed into the same fixed keys and
 * committed since. Holding the row waits for whichever submission holds it
 * now, and keeps the next one from sealing until the files are gone.
 *
 * The sealed document and its certificates (fixed keys) are kept once the
 * envelope shows them sealed, whoever sealed them; a drawn signature (a key
 * of this submission's own) while a field uses it. When that cannot be read,
 * every file is kept: an unused file costs less than a completed envelope
 * without its sealed PDF, and a seal that commits later writes its own over
 * the fixed keys.
 */
async function removeUncommittedParallelFiles(
  database: DbPool,
  storageService: StorageService,
  input: {
    envelopeId: string;
    /** The sealed files' keys, when this submission may have stored them. */
    finalKeys: readonly string[];
    imageKeys: readonly string[];
  },
): Promise<void> {
  if (input.finalKeys.length === 0 && input.imageKeys.length === 0) {
    return;
  }

  try {
    await withTransaction(async (tx) => {
      // A submission whose COMMIT is still on its way holds the row. One
      // that cannot be waited out for long keeps the files.
      await tx.query("SET LOCAL lock_timeout = '10s'");

      const envelope = await queryOne<{ sealed: boolean }>(
        tx,
        `
          SELECT (
            status = 'completed'
            OR signed_pdf_key IS NOT NULL
            OR evidence_key IS NOT NULL
          ) AS sealed
          FROM envelopes
          WHERE id = $1
          FOR NO KEY UPDATE
        `,
        [input.envelopeId],
      );
      const used = new Set(
        (
          await queryMany<{ imageKey: string }>(
            tx,
            `
              SELECT image_key AS "imageKey"
              FROM fields
              WHERE envelope_id = $1 AND image_key = ANY($2::text[])
            `,
            [input.envelopeId, [...input.imageKeys]],
          )
        ).map((row) => row.imageKey),
      );
      const unused = [
        ...(envelope?.sealed ? [] : input.finalKeys),
        ...input.imageKeys.filter((key) => !used.has(key)),
      ];

      await Promise.all(
        unused.map((key) =>
          storageService.deleteObject(key).catch(() => undefined),
        ),
      );
    }, database);
  } catch (error) {
    console.error(
      `Failed to settle the files a failed signature stored for envelope ${input.envelopeId}; whatever was not removed is kept:`,
      error,
    );
  }
}

/**
 * What the signer's submission changes: each of their fields' new value,
 * checked against what the field accepts, and the drawn signatures to store.
 */
function buildSignerSubmission(
  context: SigningContext,
  parsedInput: SigningSubmission,
  submittedAt: number,
) {
  const currentSignerId = context.signer.id;

  if (!currentSignerId) {
    throw new SigningMutationError(
      "This signing link is no longer active.",
      409,
    );
  }

  const currentSignerFields = context.fields.filter(
    (
      field,
    ): field is ReturnType<typeof fieldRecordSchema.parse> & { id: string } =>
      field.signerId === currentSignerId && typeof field.id === "string",
  );

  if (currentSignerFields.length === 0) {
    throw new SigningMutationError(
      "No signable fields are assigned to this signer.",
      400,
    );
  }

  const currentSignerFieldsById = new Map(
    currentSignerFields.map((field) => [field.id, field] as const),
  );
  const relevantSubmissions = new Map<string, SigningFieldSubmission>();

  for (const submission of parsedInput.fields) {
    const matchingField = currentSignerFieldsById.get(submission.fieldId);

    if (!matchingField || matchingField.type !== submission.type) {
      continue;
    }

    if (relevantSubmissions.has(submission.fieldId)) {
      throw new SigningMutationError(
        "Each field can only be submitted once.",
        400,
      );
    }

    relevantSubmissions.set(submission.fieldId, submission);
  }

  // Names this submission's drawn signatures apart from any other's.
  const submissionId = randomUUID();
  const localDateValue = formatLocalSigningDate(
    submittedAt,
    parsedInput.clientTimezoneOffsetMinutes,
  );
  const drawnSignatureUploads: Array<{
    body: Uint8Array;
    imageKey: string;
  }> = [];
  const fieldUpdates = new Map<string, FieldPersistenceUpdate>();

  for (const field of currentSignerFields) {
    const submission = relevantSubmissions.get(field.id);

    if (field.type === "signature" || field.type === "initials") {
      if (!submission) {
        fieldUpdates.set(field.id, {
          checked: null,
          fieldId: field.id,
          imageKey: null,
          inputMethod: null,
          submittedAt: null,
          value: null,
        });
        continue;
      }

      if (submission.type !== field.type) {
        continue;
      }

      if (submission.inputMethod === "typed") {
        fieldUpdates.set(field.id, {
          checked: null,
          fieldId: field.id,
          imageKey: null,
          inputMethod: "typed",
          submittedAt,
          value: submission.value,
        });
        continue;
      }

      const imageKey = buildSignatureImageKey({
        envelopeId: context.envelope.id,
        fieldId: field.id,
        submissionId,
        userId: context.envelope.userId,
      });

      drawnSignatureUploads.push({
        body: parsePngDataUrl(submission.imageDataUrl),
        imageKey,
      });
      fieldUpdates.set(field.id, {
        checked: null,
        fieldId: field.id,
        imageKey,
        inputMethod: "drawn",
        submittedAt,
        value: null,
      });
      continue;
    }

    if (field.type === "date") {
      fieldUpdates.set(field.id, {
        checked: null,
        fieldId: field.id,
        imageKey: null,
        inputMethod: "auto",
        submittedAt,
        value: localDateValue,
      });
      continue;
    }

    if (
      field.type === "text" ||
      field.type === "number" ||
      field.type === "dropdown"
    ) {
      const trimmedValue =
        submission?.type === field.type ? submission.value.trim() : null;

      // What goes on the document is exactly what the signer entered, so a
      // number must be one and a choice must be one the sender offered.
      const entryProblem = trimmedValue
        ? describeEntryProblem(field, trimmedValue)
        : null;

      if (entryProblem) {
        throw new SigningMutationError(entryProblem, 400);
      }

      fieldUpdates.set(field.id, {
        checked: null,
        fieldId: field.id,
        imageKey: null,
        inputMethod: null,
        submittedAt: trimmedValue ? submittedAt : null,
        value: trimmedValue,
      });
      continue;
    }

    const checkedValue =
      submission?.type === "checkbox" || submission?.type === "radio"
        ? submission.checked
        : false;

    fieldUpdates.set(field.id, {
      checked: checkedValue,
      fieldId: field.id,
      imageKey: null,
      inputMethod: null,
      submittedAt,
      value: null,
    });
  }

  const missingRequiredField = currentSignerFields.find((field) => {
    const update = fieldUpdates.get(field.id);

    return !update || !isFieldSubmissionComplete(field, update);
  });

  if (missingRequiredField) {
    throw new SigningMutationError(
      "Complete all required fields before finishing.",
      400,
    );
  }

  assertRadioGroupsAnswered(currentSignerFields, fieldUpdates);

  return {
    currentSignerFields,
    currentSignerId,
    drawnSignatureUploads,
    fieldUpdates,
  };
}

type WalletTarget = Parameters<typeof readWalletConsentScope>[1];

async function walletScope(database: DbExecutor, target: WalletTarget) {
  try {
    return await readWalletConsentScope(database, target);
  } catch {
    throw new SigningMutationError(
      "The wallet assignment could not be confirmed for this invitation.",
      409,
    );
  }
}

async function verifyParticipantConsent(
  database: DbExecutor,
  target: WalletTarget,
  signature: string | undefined,
) {
  const scope = await walletScope(database, target);
  if (scope && !signature)
    throw new SigningMutationError("Confirm the agreement with your assigned wallet.", 409);
  if (!scope && !signature) return null;
  if (!scope || !signature)
    throw new SigningMutationError("This agreement does not use wallet consent.", 409);
  try {
    return verifyWalletConsent(scope, signature);
  } catch {
    throw new SigningMutationError(
      "The wallet signature does not match the current agreement and answers.",
      409,
    );
  }
}

export async function prepareWalletConsentForToken(
  token: string,
  input: unknown,
  { database = getDb(), verifiedMethods = [] }: {
    database?: DbPool;
    verifiedMethods?: readonly SignerCheckMethod[];
  } = {},
) {
  const parsed = signingSubmissionSchema.parse(input);
  const context = await resolveSigningContext(token, { database });
  const routing = await tenantV2RoutingOf(context.envelope.userId, context.envelope.id, database);
  if (
    routing !== "ordered" || !context.signer.id ||
    context.envelope.part11 || context.envelope.signatureLevel !== "simple" ||
    parsed.walletConsentSignature || parsed.reauthentication
  ) throw new SigningMutationError("This agreement does not use wallet consent.", 409);
  const checks = await assertSignerChecksPassed(context, verifiedMethods, database);
  if (checks.state.consentedAt === null)
    throw new SigningMutationError("Agree to use electronic records and signatures before signing.", 409);
  const now = Math.floor(Date.now() / 1000);
  buildSignerSubmission(context, parsed, now);
  await assertTenantV2Turn(database, context.envelope.id, context.signer.id, routing);
  const scope = await walletScope(database, {
    envelopeId: context.envelope.id,
    signerId: context.signer.id,
    tokenSha256: hashOpaqueToken(token),
    answersSha256: walletAnswersSha256(parsed.fields),
    viewSha256: await expectedSigningView(context, false, createStorageService(), parsed.presentedViewSha256),
  });
  if (!scope || scope.expiresAt <= now || scope.documentSha256 !== context.envelope.sourcePdfHash)
    throw new SigningMutationError("This invitation has no current wallet assignment.", 409);
  return { typedData: buildWalletConsentTypedData(scope) };
}

export async function submitSigningForToken(
  token: string,
  input: unknown,
  {
    database = getDb(),
    emailService: givenEmailService,
    providerSignature,
    requestMeta = {},
    storageService: givenStorageService,
    verifiedMethods = [],
    verifyPassword,
  }: SubmitSigningOptions = {},
): Promise<SigningSubmitResponse> {
  const parsedInput = signingSubmissionSchema.parse(input);
  const context = await resolveSigningContext(token, { database });

  // A document sent for advanced or qualified signatures is signed by each
  // signer's provider, never by a plain submit, and the other way round.
  if ((context.envelope.signatureLevel ?? "simple") === "simple") {
    if (providerSignature) {
      throw new SigningMutationError(
        "This document is not signed through a signing provider.",
        409,
      );
    }
  } else if (!providerSignature) {
    throw new SigningMutationError(
      "This document is signed with a certificate in your own name. Continue from the signing page.",
      409,
    );
  }

  const signerChecks = await assertSignerChecksPassed(
    context,
    verifiedMethods,
    database,
  );

  if (signerChecks.state.consentedAt === null) {
    throw new SigningMutationError(
      "Agree to use electronic records and signatures before signing.",
      409,
    );
  }

  let resolvedEmailService = givenEmailService;
  const emailService = () => (resolvedEmailService ??= createEmailService());
  const part11Signature = await reauthenticatePart11Signer(
    context,
    signerChecks.state,
    parsedInput.reauthentication,
    { database, emailService, requestMeta, verifyPassword },
  );
  const storageService = givenStorageService ?? createStorageService();
  // When the signer signed. Through a provider, that is when they left for
  // it, the time the signed revision itself states. The next signer's turn
  // starts now, however long the provider took.
  const routedAt = Math.floor(Date.now() / 1000);
  const submittedAt = providerSignature?.submittedAt ?? routedAt;
  // The revision this signer's replaces, deleted once the change is saved.
  let replacedRevisionKey: string | null = null;
  const {
    currentSignerFields,
    currentSignerId,
    drawnSignatureUploads,
    fieldUpdates,
  } = buildSignerSubmission(context, parsedInput, submittedAt);
  const presentedTokenHash = hashOpaqueToken(token);
  // A Dual workspace's agreement of 1 to 10 guests: the next guest's turn
  // and the completion emails wait for Dual whatever else holds them, and
  // the guest's turn is checked again under the envelope's lock. Null for
  // every other envelope. A parallel one has no next guest: every guest has
  // their turn already, and whichever signature is the last one remaining,
  // as seen under the envelope's lock, seals the document.
  const tenantRouting = await tenantV2RoutingOf(
    context.envelope.userId,
    context.envelope.id,
    database,
  );
  const tenantV2 = tenantRouting !== null;
  const parallel = tenantRouting !== null && tenantRouting !== "ordered";
  const assignedWallet = tenantRouting === "ordered" && await participantWalletAddress(database, currentSignerId);
  const viewSha256 = tenantV2 && (assignedWallet || parsedInput.presentedViewSha256)
    ? await expectedSigningView(context, parallel, storageService, parsedInput.presentedViewSha256)
    : undefined;
  const walletTarget = tenantRouting === "ordered"
    ? {
        envelopeId: context.envelope.id,
        signerId: currentSignerId,
        tokenSha256: presentedTokenHash,
        answersSha256: walletAnswersSha256(parsedInput.fields),
        viewSha256,
      }
    : null;
  if (!walletTarget && parsedInput.walletConsentSignature)
    throw new SigningMutationError("This agreement does not use wallet consent.", 409);
  const walletConsent = walletTarget
    ? await verifyParticipantConsent(database, walletTarget, parsedInput.walletConsentSignature)
    : null;
  if (walletConsent) {
    const source = await storageService.getObject(context.envelope.sourcePdfKey);
    if (
      walletConsent.scope.documentSha256 !== context.envelope.sourcePdfHash ||
      createHash("sha256").update(source.body).digest("hex") !== walletConsent.scope.documentSha256
    )
      throw new SigningMutationError("The PDF no longer matches the agreement recorded on Dual.", 409);
  }

  async function assertWalletConsentUnchanged(tx: DbExecutor) {
    if (!walletTarget || !walletConsent) return;
    const current = await verifyParticipantConsent(tx, walletTarget, walletConsent.signature);
    if (current?.proofSha256 !== walletConsent.proofSha256)
      throw new SigningMutationError("The wallet assignment changed before signing.", 409);
  }

  let signingStatePersisted = false;
  // Set once a parallel agreement's failed submission has settled what
  // becomes of its drawn signatures (removeUncommittedParallelFiles).
  let drawnSignaturesSettled = false;

  try {
    const currentSignerIndex = context.signers.findIndex(
      (signer) => signer.id === context.signer.id,
    );
    const nextSigner =
      currentSignerIndex >= 0 && !parallel
        ? context.signers[currentSignerIndex + 1]
        : undefined;
    let nextSignerLink: IssuedSigningLink | undefined;
    let nextSignerDelivery:
      { email: string; id: string; name: string } | undefined;
    const nextSignerId = nextSigner?.id;

    if (nextSigner) {
      if (nextSigner.status !== "pending") {
        throw new SigningMutationError(
          "Envelope routing is out of sync for the next signer.",
          409,
        );
      }

      if (!nextSignerId) {
        throw new SigningMutationError(
          "Envelope routing is out of sync for the next signer.",
          500,
        );
      }

      // Only the link itself. When it ends is settled further down, from
      // the deadline as it stands once the envelope is locked.
      nextSignerLink = await issueSigningLink({ issuedAt: routedAt });
    }

    for (const upload of drawnSignatureUploads) {
      await storageService.putObject({
        body: upload.body,
        contentType: "image/png",
        key: upload.imageKey,
      });
    }

    const signedAuditEvent = buildSignedAuditEvent({
      authMethods: signerChecks.passed,
      envelopeId: context.envelope.id,
      part11: part11Signature,
      providerSignature: providerSignature?.evidence ?? null,
      signatureMethods: [
        ...new Set(
          [...fieldUpdates.values()]
            .filter((update) =>
              currentSignerFields.some(
                (field) =>
                  field.id === update.fieldId &&
                  (field.type === "signature" || field.type === "initials"),
              ),
            )
            .map((update) => update.inputMethod)
            .filter(
              (method): method is "typed" | "drawn" =>
                method === "typed" || method === "drawn",
            ),
        ),
      ],
      requestMeta,
      signer: context.signer,
      submittedAt,
      timezoneOffsetMinutes: parsedInput.clientTimezoneOffsetMinutes,
      presentedViewSha256: parsedInput.presentedViewSha256 ? viewSha256 : undefined,
      walletConsent,
    });

    if (nextSigner && nextSignerLink) {
      if (!nextSignerId) {
        throw new SigningMutationError(
          "Envelope routing is out of sync for the next signer.",
          500,
        );
      }

      // The deadline the next signer is given. The sender can move it while
      // this signer submits, and moving it only reaches the signer whose
      // turn it is then. So it is read here, where this update holds the
      // envelope's row and a change of deadline has to wait its turn.
      let nextSignerDeadline = context.envelope.expiresAt ?? null;
      // In Dual single-agreement mode the next signer stays pending and is
      // not invited here: the operator's command gives them their turn once
      // this signature is confirmed on Dual. False for every other envelope.
      const nextSignerHeld =
        (await heldForDualHuman(() =>
          dualHumanHoldsNextSigner(context.envelope, database),
        )) || tenantV2;

      await withTransaction(async (tx) => {
        const lockedEnvelope = await queryOne<{
          expiresAt: number | null;
          workspaceId: string | null;
        }>(
          tx,
          `
            UPDATE envelopes
            SET updated_at = $1
            WHERE id = $2
              AND status = 'sent'
            RETURNING expires_at AS "expiresAt", workspace_id AS "workspaceId"
          `,
          [routedAt, context.envelope.id],
        );

        if (
          !lockedEnvelope ||
          // Withdrawn by its owner since the page was opened.
          (lockedEnvelope.workspaceId !== null &&
            (await isWithdrawalHeld(context.envelope.id, tx)))
        ) {
          throw new SigningAccessError("closed");
        }

        nextSignerDeadline = lockedEnvelope.expiresAt;

        if (providerSignature) {
          replacedRevisionKey = await commitProviderRevision(
            tx,
            context.envelope.id,
            providerSignature,
            routedAt,
          );
        }

        await lockSignerForPresentedToken(tx, {
          envelopeId: context.envelope.id,
          signerId: currentSignerId,
          tokenHash: presentedTokenHash,
        });

        if (tenantRouting) {
          await assertTenantV2Turn(
            tx,
            context.envelope.id,
            currentSignerId,
            tenantRouting,
          );
        }

        await assertWalletConsentUnchanged(tx);
        for (const update of fieldUpdates.values()) {
          const result = await tx.query(
            `
              UPDATE fields
              SET
                input_method = $1,
                value = $2,
                image_key = $3,
                checked = $4,
                submitted_at = $5,
                updated_at = $6
              WHERE id = $7
                AND envelope_id = $8
                AND signer_id = $9
            `,
            [
              update.inputMethod,
              update.value,
              update.imageKey,
              update.checked,
              update.submittedAt,
              submittedAt,
              update.fieldId,
              context.envelope.id,
              currentSignerId,
            ],
          );

          if (result.rowCount !== 1) {
            throw new SigningMutationError(
              "Unable to save one or more field values.",
              500,
            );
          }
        }

        const signedSignerResult = await tx.query(
          `
            UPDATE signers
            SET
              status = 'signed',
              signing_token_hash = NULL,
              signing_token_expires_at = NULL,
              signed_at = $1,
              updated_at = $2${walletConsent ? ", wallet_consent_sha256 = $6" : ""}
            WHERE id = $3
              AND envelope_id = $4
              AND status = 'notified'
              AND signing_token_hash = $5
          `,
          [
            submittedAt,
            submittedAt,
            currentSignerId,
            context.envelope.id,
            presentedTokenHash,
            ...(walletConsent ? [walletConsent.proofSha256] : []),
          ],
        );

        if (signedSignerResult.rowCount !== 1) {
          throw new SigningMutationError(
            "This signing link is no longer active.",
            409,
          );
        }

        if (!nextSignerHeld) {
          const activatedNextSigner = await queryOne<{
            email: string;
            name: string;
          }>(
            tx,
            `
              UPDATE signers
              SET
                status = 'notified',
                signing_token_hash = $1,
                signing_token_expires_at = $2,
                turn_started_at = $3,
                last_notified_at = $4,
                updated_at = $5
              WHERE id = $6
                AND envelope_id = $7
                AND status = 'pending'
              RETURNING name, email
            `,
            [
              nextSignerLink.tokenHash,
              nextSignerLinkExpiresAt(lockedEnvelope.expiresAt, routedAt),
              routedAt,
              routedAt,
              routedAt,
              nextSignerId,
              context.envelope.id,
            ],
          );

          if (!activatedNextSigner) {
            throw new SigningMutationError(
              "Unable to activate the next signer for this envelope.",
              500,
            );
          }

          nextSignerDelivery = {
            email: activatedNextSigner.email,
            id: nextSignerId,
            name: activatedNextSigner.name,
          };
        }

        await recordAuditEvent(
          {
            actorEmail: signedAuditEvent.actorEmail,
            actorType: signedAuditEvent.actorType,
            id: signedAuditEvent.id,
            createdAt: signedAuditEvent.createdAt,
            envelopeId: signedAuditEvent.envelopeId,
            event: signedAuditEvent.event,
            ipAddress: signedAuditEvent.ipAddress,
            metadata: signedAuditEvent.metadata,
            userAgent: signedAuditEvent.userAgent,
          },
          tx,
        );
      }, database);
      signingStatePersisted = true;
      await deleteReplacedRevision(replacedRevisionKey, storageService);

      if (nextSignerHeld) {
        noteDualHumanHold(context.envelope, "buyer_turn_held");

        return signingSubmitResponseSchema.parse({
          envelopeId: context.envelope.id,
          redirectPath: getSigningDoneRedirectPath(
            token,
            context.envelope,
          ),
          submittedAt,
        });
      }

      if (!nextSignerDelivery) {
        throw new SigningMutationError(
          "Unable to activate the next signer for this envelope.",
          500,
        );
      }

      try {
        const delivery = await emailService().send(
          buildSigningInvitationEmail({
            branding: await getBranding(),
            envelopeTitle: context.envelope.title,
            quoteVersion: await readGuestQuote(database, context.envelope.id, context.envelope.title, () => storageService),
            expiresAt: nextSignerDeadline,
            senderName: normalizeSenderName(context.sender),
            signerEmail: nextSignerDelivery.email,
            signerName: nextSignerDelivery.name,
            signingUrl: nextSignerLink.url,
          }),
        );

        await recordEmailSent(
          {
            envelopeId: context.envelope.id,
            messageId: delivery.messageId,
            recipient: nextSignerDelivery.email,
            signerId: nextSignerDelivery.id,
            template: "signing_invitation",
          },
          database,
        );
      } catch (error) {
        console.error(
          `Failed to send next signer invitation for envelope ${context.envelope.id} to ${nextSignerDelivery.email}:`,
          error,
        );
      }

      return signingSubmitResponseSchema.parse({
        envelopeId: context.envelope.id,
        redirectPath: getSigningDoneRedirectPath(token, context.envelope),
        submittedAt,
      });
    }

    const completedFields = applyFieldUpdatesToRecords(
      context.fields,
      fieldUpdates,
      submittedAt,
    );
    const completedSigners = applyCurrentSignerCompletion(
      context.signers,
      currentSignerId,
      submittedAt,
    );
    const sourcePdfHead = await storageService.headObject(
      context.envelope.sourcePdfKey,
    );

    if (!sourcePdfHead.exists) {
      throw new SigningMutationError(
        "The source document for this envelope could not be found.",
        500,
      );
    }

    const copyRecipients = await listCopyRecipientRows(
      context.envelope.id,
      database,
    );
    const auditEvents = [
      ...(await listAuditEventsForEnvelope(context.envelope.id, database)),
      signedAuditEvent,
    ];
    const storageIdentity = {
      envelopeId: context.envelope.id,
      userId: context.envelope.userId,
    };
    const storedArtifactKeys = [
      buildEnvelopeSignedPdfKey(storageIdentity),
      buildEnvelopeCertificateKey({
        ...storageIdentity,
        audience: "internal",
      }),
      buildEnvelopeCertificateKey({
        ...storageIdentity,
        audience: "recipient",
      }),
    ];

    // In Dual single-agreement mode the completion emails, with the sealed
    // files and the links to them, wait for the operator's command: it
    // sends them once the completion is confirmed on Dual. Asked before
    // anything is stored. False for every other envelope.
    const completionHeld =
      (await heldForDualHuman(() =>
        dualHumanHoldsCompletion(context.envelope, database),
      )) || tenantV2;
    // The seal's key and the install's name, read before the transaction:
    // sealing inside it then needs no second connection from the pool.
    const { seal, certificateSha256, identity } = await loadInstallSealer(tenantV2);
    // Set once this submission may have stored the final files.
    let finalArtifactsStored = false;
    // Null only for a parallel guest whose signature was not the last one
    // remaining: it is stored, and nothing is sealed.
    let finalArtifacts: Awaited<ReturnType<typeof finalizeEnvelope>> | null;
    // What the sealed document is made of. In signing order, the last
    // signer's own submission on top of what was read when their link was
    // opened, as every envelope always was. A parallel agreement's comes
    // from under the lock instead (parallelSealingState), or is null.
    let sealing: SealingState | null = {
      auditEvents,
      copyRecipients,
      fields: completedFields,
      signers: completedSigners,
    };

    try {
      finalArtifacts = await withTransaction(async (tx) => {
        await lockSentEnvelope(context.envelope.id, tx);
        await assertStillSignersTurn(context.envelope.id, currentSignerId, tx);
        await lockSignerForPresentedToken(tx, {
          envelopeId: context.envelope.id,
          signerId: currentSignerId,
          tokenHash: presentedTokenHash,
        });

        if (tenantRouting) {
          await assertTenantV2Turn(
            tx,
            context.envelope.id,
            currentSignerId,
            tenantRouting,
          );
        }

        await assertWalletConsentUnchanged(tx);
        if (parallel) {
          // Any guest may sign first, and several at once: whether this
          // signature is the last one remaining is known only here, holding
          // the envelope, and so is everything the seal is made of.
          sealing = await parallelSealingState(tx, {
            envelopeId: context.envelope.id,
            fieldUpdates,
            signedAuditEvent,
            signerId: currentSignerId,
            submittedAt,
          });
        }

        let artifacts: Awaited<ReturnType<typeof finalizeEnvelope>> | null =
          null;

        if (sealing) {
          // Made while the envelope is locked: the files have fixed keys,
          // and a second submission at the same time waits, then stops
          // above.
          finalArtifactsStored = true;

          artifacts = await finalizeEnvelope(
            {
              auditEvents: sealing.auditEvents,
              copyRecipients: sealing.copyRecipients,
              envelope: context.envelope,
              fields: sealing.fields,
              signers: sealing.signers,
              sourcePdf: {
                bucketName: sourcePdfHead.bucketName,
                key: context.envelope.sourcePdfKey,
              },
            },
            {
              seal,
              signedRevision: providerSignature?.revision.bytes,
              sealCertificateRevisions: tenantV2 && Boolean(providerSignature),
              workspaceSealIdentity: tenantV2 ? identity : undefined,
              storageService,
            },
          );
        }

        if (providerSignature) {
          replacedRevisionKey = await commitProviderRevision(
            tx,
            context.envelope.id,
            providerSignature,
            routedAt,
          );
        }

        for (const update of fieldUpdates.values()) {
          const result = await tx.query(
            `
              UPDATE fields
              SET
                input_method = $1,
                value = $2,
                image_key = $3,
                checked = $4,
                submitted_at = $5,
                updated_at = $6
              WHERE id = $7
                AND envelope_id = $8
                AND signer_id = $9
            `,
            [
              update.inputMethod,
              update.value,
              update.imageKey,
              update.checked,
              update.submittedAt,
              submittedAt,
              update.fieldId,
              context.envelope.id,
              currentSignerId,
            ],
          );

          if (result.rowCount !== 1) {
            throw new SigningMutationError(
              "Unable to save one or more field values.",
              500,
            );
          }
        }

        const signedSignerResult = await tx.query(
          `
            UPDATE signers
            SET
              status = 'signed',
              signing_token_hash = NULL,
              signing_token_expires_at = NULL,
              signed_at = $1,
              updated_at = $2${walletConsent ? ", wallet_consent_sha256 = $6" : ""}
            WHERE id = $3
              AND envelope_id = $4
              AND status = 'notified'
              AND signing_token_hash = $5
          `,
          [
            submittedAt,
            submittedAt,
            currentSignerId,
            context.envelope.id,
            presentedTokenHash,
            ...(walletConsent ? [walletConsent.proofSha256] : []),
          ],
        );

        if (signedSignerResult.rowCount !== 1) {
          throw new SigningMutationError(
            "This signing link is no longer active.",
            409,
          );
        }

        if (artifacts) {
          const completedEnvelopeResult = await tx.query(
            `
              UPDATE envelopes
              SET
                status = 'completed',
                signed_pdf_key = $1,
                evidence_key = $2,
                completed_at = $3,
                updated_at = $4,
                signed_pdf_sha256 = $6,
                evidence_sha256 = $7,
                recipient_evidence_sha256 = $8
              WHERE id = $5
                AND status = 'sent'
            `,
            [
              artifacts.signedPdf.key,
              artifacts.certificate.key,
              artifacts.generatedAt,
              artifacts.generatedAt,
              context.envelope.id,
              artifacts.signedPdf.sha256,
              artifacts.certificate.sha256,
              artifacts.recipientCertificate.sha256,
            ],
          );

          if (completedEnvelopeResult.rowCount !== 1) {
            throw new SigningMutationError(
              "Unable to finalize this completed envelope.",
              500,
            );
          }
        }

        await recordAuditEvent(
          {
            actorEmail: signedAuditEvent.actorEmail,
            actorType: signedAuditEvent.actorType,
            id: signedAuditEvent.id,
            createdAt: signedAuditEvent.createdAt,
            envelopeId: signedAuditEvent.envelopeId,
            event: signedAuditEvent.event,
            ipAddress: signedAuditEvent.ipAddress,
            metadata: signedAuditEvent.metadata,
            userAgent: signedAuditEvent.userAgent,
          },
          tx,
        );

        if (artifacts) {
          await recordAuditEvent(
            {
              actorEmail: null,
              actorType: "system",
              createdAt: artifacts.generatedAt,
              envelopeId: context.envelope.id,
              event: "completed",
              metadata: {
                // Classic provider-signed PDFs carry their guests' signatures.
                // Both audit certificates always use the installation identity.
                sealCertificateSha256: certificateSha256,
                signedPdfSha256: artifacts.signedPdf.sha256,
                certificateSha256: artifacts.certificate.sha256,
                recipientCertificateSha256: artifacts.recipientCertificate.sha256,
                signedPdfInstallationSeal: tenantV2 || !providerSignature,
                installationSealGuestCount: tenantV2 && providerSignature ? context.signers.length : 0,
              },
            },
            tx,
          );
        }

        return artifacts;
      }, database);
      signingStatePersisted = true;
      await deleteReplacedRevision(replacedRevisionKey, storageService);
    } catch (error) {
      if (parallel) {
        // Whether the transaction committed is not always known here, and
        // the envelope is no longer held: only what the database, read under
        // its lock again, shows unused is removed, the drawn signatures with
        // the sealed files (so they are not removed again below).
        await removeUncommittedParallelFiles(database, storageService, {
          envelopeId: context.envelope.id,
          finalKeys: finalArtifactsStored ? storedArtifactKeys : [],
          imageKeys: drawnSignatureUploads.map((upload) => upload.imageKey),
        });
        drawnSignaturesSettled = true;
      } else if (finalArtifactsStored) {
        await Promise.all(
          storedArtifactKeys.map((key) =>
            storageService.deleteObject(key).catch(() => undefined),
          ),
        );
      }

      throw error;
    }

    if (!finalArtifacts || !sealing) {
      // A parallel guest whose signature was not the last one remaining:
      // stored, and nothing sealed or sent until the last guest signs.
      return signingSubmitResponseSchema.parse({
        envelopeId: context.envelope.id,
        redirectPath: getSigningDoneRedirectPath(token, context.envelope),
        submittedAt,
      });
    }

    try {
      if (completionHeld) {
        noteDualHumanHold(context.envelope, "completion_held");
      } else {
        await sendCompletionEmails({
          attachments: {
            recipientCertificate: finalArtifacts.recipientCertificate.body,
            signedPdf: finalArtifacts.signedPdf.body,
          },
          copyRecipients: sealing.copyRecipients,
          database,
          emailService: emailService(),
          envelopeId: context.envelope.id,
          envelopeTitle: context.envelope.title,
          quoteVersion: await readGuestQuote(database, context.envelope.id, context.envelope.title, () => storageService),
          sender: context.sender,
          signers: sealing.signers,
        });
      }
    } catch (error) {
      console.error(
        `Failed to send completion emails for envelope ${context.envelope.id}:`,
        error,
      );
    }

    return signingSubmitResponseSchema.parse({
      envelopeId: context.envelope.id,
      redirectPath: getSigningDoneRedirectPath(token, context.envelope),
      submittedAt,
    });
  } catch (error) {
    if (!signingStatePersisted && !drawnSignaturesSettled) {
      await Promise.all(
        drawnSignatureUploads.map((upload) =>
          storageService.deleteObject(upload.imageKey).catch(() => undefined),
        ),
      );
    }

    throw error;
  }
}

export type PreparedSignerSubmission = {
  context: SigningContext;
  /** Drawn signatures by the key they will be stored under. */
  images: Map<string, Uint8Array>;
  /** The signer's fields with the submitted values, for their revision. */
  signerFields: ReturnType<typeof fieldRecordSchema.parse>[];
  /** Where the signer is in the signing order, from 0. */
  signerIndex: number;
  submittedAt: number;
};

/**
 * Checks a submission the way submitting does, without saving anything: for
 * a signer who signs through a signing provider, whose signature is made
 * before their submission is saved. See provider-signing.ts.
 */
export async function prepareSignerSubmission(
  token: string,
  input: unknown,
  {
    database = getDb(),
    submittedAt = Math.floor(Date.now() / 1000),
    verifiedMethods = [],
  }: {
    database?: DbPool;
    submittedAt?: number;
    verifiedMethods?: readonly SignerCheckMethod[];
  } = {},
): Promise<PreparedSignerSubmission> {
  const parsedInput = signingSubmissionSchema.parse(input);
  const context = await resolveSigningContext(token, { database });

  if ((context.envelope.signatureLevel ?? "simple") === "simple") {
    throw new SigningMutationError(
      "This document is not signed through a signing provider.",
      409,
    );
  }

  const routing = await tenantV2RoutingOf(context.envelope.userId, context.envelope.id, database);
  if (routing) await assertTenantV2Turn(database, context.envelope.id, context.signer.id!, routing);

  const signerChecks = await assertSignerChecksPassed(
    context,
    verifiedMethods,
    database,
  );

  if (signerChecks.state.consentedAt === null) {
    throw new SigningMutationError(
      "Agree to use electronic records and signatures before signing.",
      409,
    );
  }

  const { currentSignerId, drawnSignatureUploads, fieldUpdates } =
    buildSignerSubmission(context, parsedInput, submittedAt);

  return {
    context,
    images: new Map(
      drawnSignatureUploads.map((upload) => [upload.imageKey, upload.body]),
    ),
    signerFields: applyFieldUpdatesToRecords(
      context.fields,
      fieldUpdates,
      submittedAt,
    ).filter((field) => field.signerId === currentSignerId),
    signerIndex: context.signers.findIndex(
      (signer) => signer.id === currentSignerId,
    ),
    submittedAt,
  };
}

export async function declineSigningForToken(
  token: string,
  input: unknown,
  {
    database = getDb(),
    emailService = createEmailService(), storageService = createStorageService(),
    tenant = tenantContextOrNull(),
    requestMeta = {},
    verifiedMethods = [],
  }: SubmitSigningOptions = {},
): Promise<SigningDeclineResponse> {
  const parsedInput = declineEnvelopeSchema.parse(input);
  const context = await resolveSigningContext(token, { database });

  await assertSignerChecksPassed(context, verifiedMethods, database);
  let nativeClosure: false | "held" | "verified" = false;
  const currentSignerId = context.signer.id;
  const presentedTokenHash = hashOpaqueToken(token);

  if (!currentSignerId) {
    throw new SigningMutationError(
      "This signing link is no longer active.",
      409,
    );
  }

  const declinedAt = Math.floor(Date.now() / 1000);
  const declineReason = parsedInput.reason?.trim() || undefined;
  // A Dual workspace's parallel agreement: another guest may sign while this
  // one declines, which the certificates made below would not show.
  const peerRouting = await tenantV2RoutingOf(
    context.envelope.userId,
    context.envelope.id,
    database,
  );
  const peersActive = peerRouting !== null && peerRouting !== "ordered";
  const sourcePdfHead = await storageService.headObject(
    context.envelope.sourcePdfKey,
  );

  if (!sourcePdfHead.exists) {
    throw new SigningMutationError(
      "The source document for this envelope could not be found.",
      500,
    );
  }

  const declinedAuditEvent = buildDeclinedAuditEvent({
    declinedAt,
    envelopeId: context.envelope.id,
    reason: declineReason,
    requestMeta,
    signer: context.signer,
  });
  const nativeCandidate = peerRouting !== null && Boolean(await closureView(database, context.envelope.id));
  const storageIdentity = {
    ...(nativeCandidate ? { declineAttempt: declinedAuditEvent.id } : {}),
    envelopeId: context.envelope.id,
    userId: context.envelope.userId,
  };
  const canonicalCertificate = {
    bucketName: sourcePdfHead.bucketName,
    key: buildEnvelopeCertificateKey({
      ...storageIdentity,
      audience: "internal",
    }),
  };
  const declinedEnvelope = envelopeRecordSchema.parse({
    ...context.envelope,
    declinedAt,
    evidenceKey: canonicalCertificate.key,
    status: "declined",
    updatedAt: declinedAt,
  });
  const declinedSigners = applyCurrentSignerDecline(
    context.signers,
    currentSignerId,
    declinedAt,
    declineReason,
  );
  const auditEvents = [
    ...(await listAuditEventsForEnvelope(context.envelope.id, database)),
    declinedAuditEvent,
  ];
  const storedCertificateKeys: string[] = [];
  let certificate: { key: string; sha256: string };
  let recipientCertificateSha256: string;

  try {
    certificate = await storeEnvelopeCertificatePdf(
      {
        auditEvents,
        certificate: canonicalCertificate,
        envelope: declinedEnvelope,
        signers: declinedSigners,
      },
      {
        storageService,
      },
    );
    storedCertificateKeys.push(certificate.key);

    const recipientCertificate = await storeRecipientEnvelopeCertificatePdf(
      {
        auditEvents,
        certificate: {
          bucketName: sourcePdfHead.bucketName,
          key: buildEnvelopeCertificateKey({
            ...storageIdentity,
            audience: "recipient",
          }),
        },
        envelope: declinedEnvelope,
        signers: declinedSigners,
      },
      {
        storageService,
      },
    );
    storedCertificateKeys.push(recipientCertificate.key);
    recipientCertificateSha256 = recipientCertificate.sha256;
  } catch (error) {
    await Promise.all(
      storedCertificateKeys.map((key) =>
        storageService.deleteObject(key).catch(() => undefined),
      ),
    );
    throw error;
  }

  try {
    await withTransaction(async (tx) => {
      await lockSentEnvelope(context.envelope.id, tx);
      await lockSignerForPresentedToken(tx, {
        envelopeId: context.envelope.id,
        signerId: currentSignerId,
        tokenHash: presentedTokenHash,
      });

      if (peerRouting !== null) {
        nativeClosure = await checkGuestClosure(tenant, tx, context.envelope.id, currentSignerId,
          presentedTokenHash, verifiedMethods.includes("email_code"), Math.floor(Date.now()/1000));
        if(nativeClosure) await assertTenantV2Turn(tx, context.envelope.id, currentSignerId, peerRouting);
      }

      // The certificates above were made before the envelope lock, from the
      // recipients read when the link was opened. If the sender corrected one
      // of them since, they name the old person and leave the correction
      // out, so they must not be kept. A correction cannot commit while this
      // lock is held, so comparing here covers the whole window. In a
      // parallel agreement, so does another guest's signature.
      const recipientsNow = await tx.query<{
        email: string;
        id: string;
        name: string;
        status: string;
      }>(
        `
          SELECT id, name, email, status FROM signers
          WHERE envelope_id = $1 AND id = ANY($2::text[])
        `,
        [context.envelope.id, context.signers.map((signer) => signer.id)],
      );
      const recipientsChanged =
        recipientsNow.rows.length !== context.signers.length ||
        recipientsNow.rows.some((row) => {
          const seen = context.signers.find((signer) => signer.id === row.id);

          return (
            !seen ||
            seen.name !== row.name ||
            seen.email !== row.email ||
            (peersActive && seen.status !== row.status)
          );
        });

      if (recipientsChanged) {
        throw new SigningMutationError(
          "This envelope changed while you were declining. Open your signing link again.",
          409,
        );
      }

      const declinedSignerResult = await tx.query(
        `
          UPDATE signers
          SET
            status = 'declined',
            signing_token_hash = NULL,
            signing_token_expires_at = NULL,
            declined_at = $1,
            decline_reason = $2,
            updated_at = $3
          WHERE id = $4
            AND envelope_id = $5
            AND status = 'notified'
            AND signing_token_hash = $6
        `,
        [
          declinedAt,
          declineReason ?? null,
          declinedAt,
          currentSignerId,
          context.envelope.id,
          presentedTokenHash,
        ],
      );

      if (declinedSignerResult.rowCount !== 1) {
        throw new SigningMutationError(
          "This signing link is no longer active.",
          409,
        );
      }

      const declinedEnvelopeResult = await tx.query(
        `
          UPDATE envelopes
          SET
            status = 'declined',
            evidence_key = $1,
            declined_at = $2,
            updated_at = $3,
            evidence_sha256 = $5,
            recipient_evidence_sha256 = $6
          WHERE id = $4
            AND status = 'sent'
        `,
        [
          certificate.key,
          declinedAt,
          declinedAt,
          context.envelope.id,
          certificate.sha256,
          recipientCertificateSha256,
        ],
      );

      if (declinedEnvelopeResult.rowCount !== 1) {
        throw new SigningMutationError(
          "This signing link is no longer active.",
          409,
        );
      }

      await recordAuditEvent(
        {
          actorEmail: declinedAuditEvent.actorEmail,
          actorType: declinedAuditEvent.actorType,
          id: declinedAuditEvent.id,
          createdAt: declinedAuditEvent.createdAt,
          envelopeId: declinedAuditEvent.envelopeId,
          event: declinedAuditEvent.event,
          ipAddress: declinedAuditEvent.ipAddress,
          metadata: declinedAuditEvent.metadata,
          userAgent: declinedAuditEvent.userAgent,
        },
        tx,
      );
      if (nativeClosure) {
        await captureGuestClosure(tx,context.envelope.id,currentSignerId,Number(context.signer.signOrder),
          declineReason ?? "",declinedAuditEvent.id,declinedAt,nativeClosure==="held");
      }
    }, database);
  } catch (error) {
    if (nativeCandidate) {
      const committed = await withTransaction(async tx=>{
        await tx.query("select id from envelopes where id=$1 for no key update",[context.envelope.id]);
        const row=await queryOne<{evidence_key:string; audit:string}>(tx,
          "select e.evidence_key,p.intent->>'audit' as audit from envelopes e join dual_tenant_closure_policies p on p.envelope_id=e.id where e.id=$1 and e.status='declined'",[context.envelope.id]);
        return row?.audit === declinedAuditEvent.id && row.evidence_key === canonicalCertificate.key;
      },database).catch(()=>null);
      if (committed === true) return signingDeclineResponseSchema.parse({declinedAt,envelopeId:context.envelope.id,state:"declined"});
      if (committed === null) throw error; // Preserve the attempt's PDF until its commit can be read.
    }
    await Promise.all(
      storedCertificateKeys.map((key) =>
        storageService.deleteObject(key).catch(() => undefined),
      ),
    );
    throw error;
  }

  if (nativeClosure) {
    return signingDeclineResponseSchema.parse({declinedAt,envelopeId:context.envelope.id,state:"declined"});
  }

  try {
    // A workspace sender with no notice address on file here is not told
    // by email; their workspace shows the decline (envelope-owner.ts).
    if (!context.sender.email) {
      throw new Error("The sender left no address for notices.");
    }

    const delivery = await emailService.send(
      buildDeclineNotificationEmail({
        branding: await getBranding(),
        declineReason,
        envelopeId: context.envelope.id,
        envelopeTitle: context.envelope.title,
        reviewPath: context.sender.reviewPath,
        senderEmail: context.sender.email,
        senderName: normalizeSenderName(context.sender),
        signerEmail: context.signer.email,
        signerName: context.signer.name,
      }),
    );

    await recordEmailSent(
      {
        envelopeId: context.envelope.id,
        messageId: delivery.messageId,
        recipient: context.sender.email,
        template: "decline_notification",
      },
      database,
    );
  } catch (error) {
    console.error(
      `Failed to send decline notification for envelope ${context.envelope.id}:`,
      error,
    );
  }

  return signingDeclineResponseSchema.parse({
    declinedAt,
    envelopeId: context.envelope.id,
    state: "declined",
  });
}

export async function getSigningDocumentForToken(
  token: string,
  {
    database = getDb(),
    verifiedMethods = [],
  }: {
    database?: DbPool;
    verifiedMethods?: readonly SignerCheckMethod[];
  } = {},
) {
  const context = await resolveSigningContext(token, { database });

  await assertSignerChecksPassed(context, verifiedMethods, database);
  const storageService = createStorageService();

  const document = await storageService.getObject(context.envelope.sourcePdfKey);
  if (
    workspaceIdOfOwner(context.envelope.userId) && context.envelope.sourcePdfHash &&
    createHash("sha256").update(document.body).digest("hex") !== context.envelope.sourcePdfHash
  )
    throw new SigningMutationError("The PDF no longer matches the agreement recorded on Dual.", 409);
  return document;
}

/** Only the freshly proved native decision releases the owner's ordinary
 * notification. A lost mail acknowledgment never repeats the notice. */
export async function sendConfirmedTenantDeclineNotice(c:TenantContext, id:string) {
  const envelope = await getEnvelopeRow(id,c.database);
  if (!envelope || envelope.status !== "declined") return;
  const sender = await getSenderRow(envelope.userId,c.database,id);
  if (!sender?.email) return;
  const signer = (await listSignerRows(id,c.database)).find(s=>s.status==="declined");
  if (!signer) return;
  const message=buildDeclineNotificationEmail({branding:await getBranding(),declineReason:signer.declineReason??undefined,
    envelopeId:id,envelopeTitle:envelope.title,reviewPath:sender.reviewPath,senderEmail:sender.email,senderName:normalizeSenderName(sender),
    signerEmail:signer.email,signerName:signer.name});
  const claimed=await c.database.query("update dual_tenant_closure_policies set notice_claimed_at=$2 where envelope_id=$1 and confirmed_at is not null and intent->>'kind'='declined' and notice_claimed_at is null returning id",[id,c.now()]);
  if(!claimed.rowCount)return;
  const delivery=await c.email().send(message,{idempotencyKey:"closure-decline/"+id});
  await recordEmailSent({envelopeId:id,recipient:sender.email,messageId:delivery.messageId,template:"decline_notification"},c.database);
}
