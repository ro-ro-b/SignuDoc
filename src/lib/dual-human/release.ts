import {
  queryMany,
  queryOne,
  withTransaction,
  type DbPool,
} from "../db/connection.ts";
import { nextSignerLinkExpiresAt } from "../envelope-deadline.ts";
import {
  ENVELOPE_OWNER_REF_SQL,
  readEnvelopeSender,
} from "../envelope-owner.ts";
import { recordEmailSent } from "../services/audit.ts";
import { type EmailService } from "../services/email.ts";
import { buildSigningInvitationEmail } from "../services/signing-invitation-email.ts";
import { readGuestQuote } from "../dual-contracts/guest-quote.ts";
import { issueSigningLink } from "../services/signing-links.ts";
import { type StorageService } from "../services/storage.ts";
import { getBranding } from "../settings.ts";
import { sendHeldCompletionEmails } from "../signing.ts";
import {
  isStageConfirmed,
  readMarker,
  writeMarker,
  type Binding,
} from "./ceremony.ts";
import {
  enroll,
  markBuyerReleased,
  markCompletionReleased,
} from "./enrollment.ts";
import { DualHumanError } from "./protocol.ts";
import { appendJournal, type Ceremony } from "./store.ts";

// What the app held back, done by the operator's command once the stage
// before it is confirmed on Dual. Each release refuses unless that stage's
// confirmation is on file, and each is safe to run again.

type ReleaseDeps = {
  database: DbPool;
  emailService: EmailService;
  now?: () => Date;
};

/**
 * Activates the envelope's second signer and sends their invitation: what
 * the app does itself when a signer signs an ordinary envelope. Used by the
 * releases of both Dual modes, which decide for themselves whether the
 * stage before is confirmed. A second signer already marked as notified
 * gets a fresh link, as a reminder would give them.
 */
export async function giveBuyerTheirTurn({
  database,
  emailService,
  envelopeId,
  now = () => new Date(),
}: ReleaseDeps & { envelopeId: string }): Promise<{
  buyer: { email: string; id: string; name: string };
  routedAt: number;
}> {
  const routedAt = Math.floor(now().getTime() / 1000);
  const link = await issueSigningLink({ issuedAt: routedAt });
  const activation = await withTransaction(async (tx) => {
    // The envelope's row first, then its signers: the order everything
    // else that changes an envelope out for signature takes them in.
    const envelope = await queryOne<{
      expiresAt: number | null;
      title: string;
      userId: string;
    }>(
      tx,
      `
        UPDATE envelopes
        SET updated_at = $1
        WHERE id = $2
          AND status = 'sent'
        RETURNING expires_at AS "expiresAt", title,
          ${ENVELOPE_OWNER_REF_SQL} AS "userId"
      `,
      [routedAt, envelopeId],
    );

    if (!envelope) {
      throw new DualHumanError(
        "ENVELOPE_NOT_OUT",
        "The envelope is no longer out for signature, so the buyer cannot be given their turn.",
      );
    }

    const signers = await queryMany<{
      id: string;
      signOrder: number;
      status: string;
    }>(
      tx,
      `
        SELECT id, sign_order AS "signOrder", status
        FROM signers
        WHERE envelope_id = $1
          AND role = 'signer'
        ORDER BY sign_order ASC, id ASC
      `,
      [envelopeId],
    );
    const [supplier, buyer] = signers;

    if (
      signers.length !== 2 ||
      supplier?.status !== "signed" ||
      !buyer ||
      (buyer.status !== "pending" && buyer.status !== "notified")
    ) {
      throw new DualHumanError(
        "ROUTING_OUT_OF_SYNC",
        "The envelope's signers are not in the state this release expects: supplier signed, buyer waiting.",
      );
    }

    // A buyer already marked as notified means an earlier run stopped
    // between this update and the invitation: they get a fresh link, as a
    // reminder would give them.
    const activated = await queryOne<{ email: string; name: string }>(
      tx,
      `
        UPDATE signers
        SET
          status = 'notified',
          signing_token_hash = $1,
          signing_token_expires_at = $2,
          turn_started_at = COALESCE(turn_started_at, $3),
          last_notified_at = $3,
          updated_at = $3
        WHERE id = $4
          AND envelope_id = $5
          AND status IN ('pending', 'notified')
        RETURNING name, email
      `,
      [
        link.tokenHash,
        nextSignerLinkExpiresAt(envelope.expiresAt, routedAt),
        routedAt,
        buyer.id,
        envelopeId,
      ],
    );

    if (!activated) {
      throw new DualHumanError(
        "ROUTING_OUT_OF_SYNC",
        "Unable to activate the buyer for this envelope.",
      );
    }

    // A local account, or a workspace (envelope-owner.ts): the same name
    // the first invitation carried.
    const sender = await readEnvelopeSender(envelope.userId, envelopeId, tx);

    if (!sender) {
      throw new DualHumanError(
        "ROUTING_OUT_OF_SYNC",
        "The envelope has no sender.",
      );
    }

    return { buyer: { ...activated, id: buyer.id }, envelope, sender };
  }, database);
  const delivery = await emailService.send(
    buildSigningInvitationEmail({
      branding: await getBranding(),
      envelopeTitle: activation.envelope.title,
      quoteVersion: await readGuestQuote(database, envelopeId, activation.envelope.title),
      expiresAt: activation.envelope.expiresAt,
      senderName: activation.sender.name?.trim()
        ? activation.sender.name
        : activation.sender.email,
      signerEmail: activation.buyer.email,
      signerName: activation.buyer.name,
      signingUrl: link.url,
    }),
  );

  await recordEmailSent(
    {
      envelopeId: envelopeId,
      messageId: delivery.messageId,
      recipient: activation.buyer.email,
      signerId: activation.buyer.id,
      template: "signing_invitation",
    },
    database,
  );

  return { buyer: activation.buyer, routedAt };
}

export type BuyerRelease = {
  buyer: { email: string; name: string } | null;
  released: "already" | "now";
};

/**
 * Gives the buyer their turn: the same activation and invitation the app
 * performs itself when a signer signs an ordinary envelope, which it
 * skipped for this one. Requires the supplier's attestation to be confirmed
 * on Dual.
 */
export async function releaseBuyerTurn(
  ceremony: Ceremony,
  binding: Binding,
  { database, emailService, now = () => new Date() }: ReleaseDeps,
): Promise<BuyerRelease> {
  if (!isStageConfirmed(ceremony, "supplier_attested")) {
    throw new DualHumanError(
      "STAGE_NOT_CONFIRMED",
      "The buyer's turn is released only after the supplier's attestation is confirmed on Dual.",
    );
  }

  // An agreement sent before enrollment was kept in the database gets its
  // row here at the latest. Without the table nothing is released.
  await enroll(database, {
    businessRef: binding.business_ref,
    envelopeId: binding.envelope_id,
    manifestSha256: binding.manifest_sha256,
  });

  if (readMarker(ceremony, "buyer-released")) {
    await markBuyerReleased(database, binding.envelope_id);

    return { buyer: null, released: "already" };
  }

  const { buyer, routedAt } = await giveBuyerTheirTurn({
    database,
    emailService,
    envelopeId: binding.envelope_id,
    now,
  });
  writeMarker(
    ceremony,
    "buyer-released",
    { envelope_id: binding.envelope_id, turn_started_at: routedAt },
    now,
  );
  await markBuyerReleased(database, binding.envelope_id);
  appendJournal(
    ceremony,
    "operator",
    "buyer_turn_released",
    { envelope_id: binding.envelope_id },
    now,
  );

  return {
    buyer: { email: buyer.email, name: buyer.name },
    released: "now",
  };
}

export type CompletionRelease = {
  downloads: "already" | "now";
  emails: "already" | "now";
};

/**
 * Opens the finished files for download and sends the completion emails
 * the app held back. Requires the completion to be confirmed on Dual.
 */
export async function releaseCompletion(
  ceremony: Ceremony,
  binding: Binding,
  {
    database,
    emailService,
    now = () => new Date(),
    storageService,
  }: ReleaseDeps & { storageService: StorageService },
): Promise<CompletionRelease> {
  if (!isStageConfirmed(ceremony, "completed")) {
    throw new DualHumanError(
      "STAGE_NOT_CONFIRMED",
      "The finished files and completion emails are released only after the completion is confirmed on Dual.",
    );
  }

  const result: CompletionRelease = { downloads: "already", emails: "already" };

  await enroll(database, {
    businessRef: binding.business_ref,
    envelopeId: binding.envelope_id,
    manifestSha256: binding.manifest_sha256,
  });

  if (
    writeMarker(
      ceremony,
      "completion-released",
      { envelope_id: binding.envelope_id },
      now,
    )
  ) {
    result.downloads = "now";
    appendJournal(
      ceremony,
      "operator",
      "completion_released",
      { envelope_id: binding.envelope_id },
      now,
    );
  }

  // The row in the database is what opens the files. Set on every run, so
  // a release that stopped after writing its record on file still opens.
  await markCompletionReleased(database, binding.envelope_id);

  if (!readMarker(ceremony, "completion-emails-sent")) {
    await sendHeldCompletionEmails(binding.envelope_id, {
      database,
      emailService,
      storageService,
    });
    writeMarker(
      ceremony,
      "completion-emails-sent",
      { envelope_id: binding.envelope_id },
      now,
    );
    appendJournal(
      ceremony,
      "operator",
      "completion_emails_sent",
      { envelope_id: binding.envelope_id },
      now,
    );
    result.emails = "now";
  }

  return result;
}
