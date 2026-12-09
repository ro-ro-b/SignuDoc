import { authorizedAgreementContext } from "./mainnet-authority.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { closureView, prepareClosurePolicy } from "./termination.ts";
import { assertSuccessorDraft, freshPredecessor, freshPredecessorForKickoff } from "../dual-contracts/successors.ts";
import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { withTransaction } from "../db/connection.ts";
import { readAgreementFacts } from "../dual-human/agreement.ts";
import { enroll } from "../dual-human/enrollment.ts";
import { DualHumanError } from "../dual-human/protocol.ts";
import {
  SANDBOX_CLOSURE_REHEARSAL,
  deadlineFromDays,
  isClosureDeadlinePreviewCurrent,
} from "../envelope-deadline.ts";
import { PERMITTED_USE_VERSION } from "../permitted-uses.ts";
import {
  lockEnvelopeAuditChain,
  recordAuditEvent,
  recordEmailSent,
} from "../services/audit.ts";
import { getSealIdentity } from "../services/seal-identity.ts";
import { buildSigningInvitationEmail } from "../services/signing-invitation-email.ts";
import { readGuestQuote } from "../dual-contracts/guest-quote.ts";
import { issueSigningLink } from "../services/signing-links.ts";
import { getBranding, readStoredSettings } from "../settings.ts";
import {
  ensureAuthority,
  hasConfirmedAuthority,
  openLiveAuthority,
  proveSender,
  retireAuthority,
  type SenderPresence,
} from "./authority.ts";
import { hasTenantWorkTime, type TenantContext } from "./context.ts";
import {
  assertManifestUnchanged,
  readFacts,
  verifiedSourceSha256,
} from "./agreement.ts";
import {
  assertApprovalUnchanged,
  requireApprovalForSend,
  type ApprovalProof,
} from "./approval.ts";
import {
  listTenantParties,
  requireTenantEnvelope,
  type TenantEnvelopeRow,
  type TenantParty,
} from "./draft.ts";
import {
  activateTurn,
  dispatchInvitation,
  drainParallelInvitations,
  type InvitationDelivery,
  type InvitationOutcome,
} from "./invitations.ts";
import { readAgreementKickoff, type AgreementKickoff } from "./kickoff-store.ts";
import { prepareExplicit, updateAction } from "./ledger.ts";
import {
  routingGroupsOf,
  type TenantRouting,
  TENANT_DEADLINE_DAYS,
  TenantError,
  tenantRecordOf,
} from "./protocol.ts";
import { freshCorrectionLink, verifyCorrectionDraft } from "./correction.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { issuedSnapshotFor, readIssuedNow } from "./record.ts";
import {
  latestWrite,
  noteTenantReleaseProblem,
  readOwnTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
  requireTenantTables,
  requireTenantV2Tables,
  setTenantOnce,
  type TenantAgreement,
} from "./store.ts";

// Sending a recorded agreement to its first guest, while the sender is
// signed in. Nothing goes out unless, at this moment:
//
//   - the sender is proved again (same custodial owner account, same
//     organization, the role allows it);
//   - the draft is byte for byte what was recorded, and the stored document
//     is the one recorded;
//   - Dual shows, read back afresh, exactly the issued snapshot on this
//     agreement's object, minted by the sender's account from this
//     agreement's template, settled;
//   - the agreement holds a live key for the writes to come, read back from
//     Dual, and that key acts as the sender's account (Dual prepares an
//     action for it at the account's own action number, which changes
//     nothing);
//   - the install can seal.
//
// The envelope is then sent in one transaction that also enrolls it in the
// release gates the app already has (src/lib/dual-human/gates.ts): from that
// moment the second guest's turn, the completion emails and the finished
// files are held until the stage before is confirmed on Dual.
//
// An owner-update-v2 agreement is sent the same way, after the same checks,
// except for its first guest's invitation: their turn and its invitation are
// made in the sending transaction (invitations.ts), resting on the mint just
// read back, and the invitation is sent from there once. Once the mail
// provider has been asked, the agreement stays sent whatever it answered: an
// answer lost is shown, never sent again, and Send cannot be pressed twice.
//
// A parallel one (its routing frozen in its manifest) gives every guest
// their turn in that same transaction, each resting on that same mint, and
// then sends their invitations one by one, each once: one that does not go
// out, or whose answer is lost, is shown for that guest alone and holds back
// no other.

export type TenantSendInput = {
  confirm: unknown;
  expiresInDays?: unknown;
  closureDeadline?: unknown;
  closureWindow?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
};

function deadlineDays(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return TENANT_DEADLINE_DAYS.default;
  }

  const days = Number(value);

  if (
    !Number.isInteger(days) ||
    days < TENANT_DEADLINE_DAYS.min ||
    days > TENANT_DEADLINE_DAYS.max
  ) {
    throw new TenantError(
      "invalid_request",
      `Give the guests between ${String(TENANT_DEADLINE_DAYS.min)} and ${String(TENANT_DEADLINE_DAYS.max)} days.`,
      400,
    );
  }

  return days;
}

export type TenantSendResult = {
  /**
   * owner-update-v2 only: where the first guest's invitation stands
   * ("sent"; "failed": not sent yet, sent again shortly; "unknown": the mail
   * provider did not confirm it, and it is not sent again).
   */
  delivery?: InvitationOutcome;
  /**
   * Parallel only: where each guest's invitation stands, by position, each
   * as `delivery` says it. Every guest has their turn whatever these say.
   */
  deliveries?: Array<InvitationDelivery & { guest: string }>;
  envelopeId: string;
  expiresAt: number;
  /** The guest invited; for a parallel agreement, every guest, by name. */
  notifiedGuest: string;
  /** Parallel only: every guest was invited together. */
  routing?: TenantRouting;
};

export async function sendAgreement(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  input: TenantSendInput,
): Promise<TenantSendResult> {
  return sendPreparedAgreement(context, presence.workspace.id, envelopeId, input, presence);
}

/** Accept only the durable authorization bound to this exact manifest. */
export async function sendAuthorizedAgreementKickoff(
  context: TenantContext,
  agreement: TenantAgreement,
  kickoff: AgreementKickoff,
  presence: SenderPresence | undefined,
  meta: Pick<TenantSendInput, "ipAddress" | "userAgent">,
): Promise<TenantSendResult> {
  return sendPreparedAgreement(
    context, agreement.workspaceId, agreement.envelopeId,
    { ...meta, confirm: true, expiresInDays: kickoff.expiresInDays,
      closureDeadline: kickoff.closureDeadline, closureWindow: kickoff.closureWindow },
    presence, kickoff,
  );
}

async function sendPreparedAgreement(
  context: TenantContext,
  workspaceId: string,
  envelopeId: string,
  input: TenantSendInput,
  presence?: SenderPresence,
  kickoff?: AgreementKickoff,
): Promise<TenantSendResult> {
  if (input.confirm !== true) {
    throw new TenantError(
      "invalid_request",
      "Confirm that this document may be signed electronically before sending it.",
      400,
    );
  }

  const days = deadlineDays(input.expiresInDays);
  const { database } = context;

  await requireTenantTables(database);

  const envelope = await requireTenantEnvelope(
    database,
    workspaceId,
    envelopeId,
  );

  if (envelope.status !== "draft") {
    throw new TenantError("conflict", "This agreement was already sent.", 409);
  }
  if (!kickoff && await readAgreementKickoff(database, envelopeId)) {
    throw new TenantError("conflict", "This agreement already has owner-approved signing terms. Resume its kickoff.", 409);
  }

  if ((await readStoredSettings(database))?.part11Mode) {
    throw new TenantError(
      "not_ready",
      "This install is in Part 11 mode, where every signer signs with an account of this install. Workspace agreements are not sent in that mode.",
      409,
    );
  }

  const proved = presence
    ? await proveSender(context, presence, { allowLegacyMainnetOwner: true })
    : null;
  let agreement = await readOwnTenantAgreement(
    database,
    workspaceId,
    envelopeId,
  );

  if (!agreement) {
    throw new TenantError(
      "not_ready",
      "Record this agreement on Dual before sending it.",
      409,
    );
  }

  // Before the key is made, renewed or retired: never for an agreement this
  // version cannot account for.
  context = await authorizedAgreementContext(context, agreement);
  if (workspaceNetwork(context.transport.bases) === "mainnet" && input.closureWindow !== undefined) {
    throw new TenantError("invalid_request", "The five-minute rehearsal window is available only in Sandbox.", 400);
  }
  const record = tenantRecordOf(agreement);

  if (record.version === 2) {
    await requireTenantV2Tables(database);
  }

  if (kickoff && (record.version !== 2 ||
      kickoff.network !== workspaceNetwork(context.transport.bases) ||
      kickoff.manifestSha256 !== agreement.manifestSha256)) {
    throw new TenantError("mismatch", "The saved kickoff differs from this exact agreement.", 409);
  }

  if (presence && (presence.workspace.id !== workspaceId || !proved ||
      agreement.organizationId !== proved.organizationId ||
      agreement.ownerAddress !== proved.address ||
      agreement.walletId !== proved.walletId)) {
    throw new TenantError(
      "mismatch",
      "This agreement was recorded for a different Dual account or organization. Nothing was sent.",
      409,
    );
  }

  const facts = await readFacts(database, envelopeId);

  assertManifestUnchanged(agreement, facts);
  const predecessor = presence
    ? await freshPredecessor(context, presence, envelopeId)
    : await freshPredecessorForKickoff(context, agreement);
  if (predecessor !== predecessorOf(agreement.manifest)) {
    throw new TenantError("mismatch", "The recorded predecessor differs.", 409);
  }
  await assertSuccessorDraft(database, workspaceId, facts, predecessor);
  const correction = await freshCorrectionLink(context, workspaceId, envelopeId);
  if (frozenCorrectionOf(agreement.manifest) !== correction) throw new TenantError("mismatch", "Dual cannot confirm the recorded correction link.", 409);
  if (correction) await verifyCorrectionDraft(database, workspaceId, facts);

  if ((await verifiedSourceSha256(context.storage(), facts)) !== agreement.sourceSha256) {
    throw new TenantError(
      "mismatch",
      "The stored document is not the one recorded on Dual. Nothing was sent.",
      409,
    );
  }

  const issued = await readIssuedNow(context, agreement);

  if (!issued.ok) {
    throw new TenantError(
      "not_ready",
      `Dual does not show this agreement's issued record right now (${issued.problems.join("; ")}). Nothing was sent. Check again in a moment.`,
      409,
    );
  }

  // Before any key, link or mail: an agreement from an approval template
  // goes out only with the owner's approval read back from Dual afresh.
  const approved = await requireApprovalForSend(context, agreement);

  try {
    await getSealIdentity({ database });
  } catch {
    throw new TenantError(
      "not_ready",
      "This install cannot seal finished documents right now, so nothing was sent.",
      503,
    );
  }

  const sentAt = Math.floor(context.now() / 1000);
  const hasClosure = input.closureDeadline !== undefined;
  const rehearsal = input.closureWindow === SANDBOX_CLOSURE_REHEARSAL;
  if (input.closureWindow !== undefined &&
      (!rehearsal || !hasClosure || input.expiresInDays !== undefined ||
       record.version !== 2 || agreement.nativeMode !== "private-fingerprint-v1")) {
    throw new TenantError("invalid_request", "The five-minute Sandbox window requires a private agreement and its reviewed closure deadline.", 400);
  }
  const expiresAt = hasClosure ? Number(input.closureDeadline) : deadlineFromDays(sentAt, days);
  if (hasClosure && (record.version !== 2 || typeof input.closureDeadline !== "number" ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= sentAt || expiresAt > deadlineFromDays(sentAt, TENANT_DEADLINE_DAYS.max) + 60)) {
    throw new TenantError("invalid_request", "Review a future closure deadline within the permitted signing period.", 400);
  }

  if (hasClosure) {
    const existing = await closureView(database, envelopeId);
    const matches = existing
      ? existing.deadline === expiresAt
      : kickoff !== undefined || isClosureDeadlinePreviewCurrent(expiresAt, sentAt, rehearsal ? SANDBOX_CLOSURE_REHEARSAL : days);
    if (!matches) {
      throw new TenantError(
        "invalid_request",
        existing
          ? "Resume the exact deadline already authorized for this draft."
          : "The deadline preview is out of date. Refresh and review it before sending.",
        409,
      );
    }
  }

  if (presence) {
    agreement = await ensureAuthority(context, presence, agreement, { deadlineMs: expiresAt * 1000 });
  } else if (!(await hasConfirmedAuthority(context, agreement, expiresAt * 1000))) {
    throw new TenantError("authority_unavailable", "The agreement needs its owner to renew its Dual signing authority.", 409);
  }

  const recorded = agreement;

  // The key must act as the sender's own account. Preparing changes
  // nothing and costs nothing; a key that cannot prepare, or that prepares
  // at another account's number, is retired and nothing is sent.
  try {
    const authority = openLiveAuthority(context, recorded);

    await prepareExplicit(
      context,
      {
        kind: "authority",
        organizationId: recorded.organizationId,
        secret: authority.secret,
      },
      updateAction({
        objectId: recorded.objectId!,
        snapshot: issuedSnapshotFor(recorded),
      }),
      recorded.ownerAddress,
    );
  } catch (error) {
    if (
      error instanceof TenantError &&
      presence && (error.code === "mismatch" || error.code === "authority_unavailable")
    ) {
      await retireAuthority(context, presence, recorded);
    }
    if (kickoff && !presence && error instanceof TenantError && error.code === "mismatch") {
      throw new TenantError("authority_unavailable", "Review this agreement's key with its owner before sending.");
    }

    throw error;
  }

  const parties = await listTenantParties(database, envelopeId);
  const first = parties[0];

  if (!first || parties.length !== record.signerCount) {
    throw new TenantError(
      "not_ready",
      record.version === 2
        ? "The agreement needs every guest it was recorded with."
        : "The agreement needs its two guests.",
      409,
    );
  }

  if (record.version === 2) {
    if (!presence && (hasClosure || await closureView(database, envelopeId))) {
      throw new TenantError("not_ready", "The owner must authorize this closure policy.", 409);
    }
    if (kickoff && !hasTenantWorkTime(context)) {
      throw new TenantError("not_ready", "The saved kickoff will need another check before it can start.", 409);
    }
    if (presence) await prepareClosurePolicy(context, presence, recorded, expiresAt, hasClosure);
    return (record.routing !== "ordered" ? sendParallel : sendV2)(
      context,
      {
        approved,
        envelope,
        expiresAt,
        first,
        input,
        parties,
        recorded,
        sentAt,
        kickoff,
      },
    );
  }

  if (!presence) throw new TenantError("forbidden", "Only the owner can send a legacy agreement.", 403);

  const link = await issueSigningLink({
    expiresInSeconds: expiresAt - sentAt,
    issuedAt: sentAt,
  });
  const sentAuditAt = Math.max(sentAt, envelope.createdAt + 1);

  {
    await withTransaction(async (tx) => {
      const updated = await tx.query(
        `
          UPDATE envelopes
          SET status = 'sent', sent_at = $1, updated_at = $1, expires_at = $4,
              expiry_notified_at = NULL, reminder_interval_days = NULL
          WHERE id = $2 AND workspace_id = $3 AND status = 'draft'
        `,
        [sentAt, envelopeId, workspaceId, expiresAt],
      );

      if (updated.rowCount !== 1) {
        throw new TenantError("conflict", "This agreement was already sent.", 409);
      }

      // Under the envelope's lock: what goes out is the recorded agreement.
      const locked = await readAgreementFacts(envelopeId, tx);

      if (!locked) {
        throw new TenantError("not_found", "No such agreement.", 404);
      }

      assertManifestUnchanged(recorded, locked);
      await assertApprovalUnchanged(tx, recorded, approved);

      try {
        await enroll(tx, {
          businessRef: recorded.businessRef,
          envelopeId,
          manifestSha256: recorded.manifestSha256,
        });
      } catch (error) {
        if (error instanceof DualHumanError) {
          throw new TenantError("conflict", error.message, error.statusCode);
        }

        throw error;
      }

      await tx.query(
        `
          UPDATE signers
          SET status = 'pending', signing_token_hash = NULL,
              signing_token_expires_at = NULL, turn_started_at = NULL,
              last_notified_at = NULL, last_nudged_at = NULL, signed_at = NULL,
              declined_at = NULL, decline_reason = NULL, user_id = NULL,
              updated_at = $1
          WHERE envelope_id = $2
        `,
        [sentAt, envelopeId],
      );

      const activated = await tx.query(
        `
          UPDATE signers
          SET status = 'notified', signing_token_hash = $1,
              signing_token_expires_at = $2, turn_started_at = $3,
              last_notified_at = $3, updated_at = $3
          WHERE id = $4 AND envelope_id = $5 AND role = 'signer' AND sign_order = 1
        `,
        [link.tokenHash, link.exp, sentAt, first.id, envelopeId],
      );

      if (activated.rowCount !== 1) {
        throw new TenantError(
          "conflict",
          "The first guest could not be given their turn.",
          500,
        );
      }

      await recordAuditEvent(
        {
          actorEmail: null,
          actorType: "sender",
          createdAt: sentAuditAt,
          envelopeId,
          event: "sent",
          ipAddress: input.ipAddress ?? null,
          metadata: {
            dualRecord: {
              business_ref: recorded.businessRef,
              object_id: recorded.objectId,
              organization_id: recorded.organizationId,
            },
            expiresAt,
            permittedUseConfirmed: true,
            permittedUseVersion: PERMITTED_USE_VERSION,
            reminderIntervalDays: null,
            signerEmail: first.email,
            signerId: first.id,
            signerName: first.name,
          },
          userAgent: input.userAgent ?? null,
        },
        tx,
      );
    }, database);
  }

  let messageId: string | undefined;

  try {
    messageId = (
      await context.email().send(
        buildSigningInvitationEmail({
          branding: await getBranding(),
          envelopeTitle: envelope.title,
          quoteVersion: await readGuestQuote(context.database, envelopeId, envelope.title, context.storage),
          expiresAt,
          senderName: presence.workspace.organizationName,
          signerEmail: first.email,
          signerName: first.name,
          signingUrl: link.url,
        }),
      )
    ).messageId;
  } catch {
    // Not sent after all: the draft is put back exactly as it was, and its
    // enrollment with it. The record on Dual is unchanged and is used again.
    await withTransaction(async (tx) => {
      await tx.query(
        `
          UPDATE envelopes
          SET status = 'draft', sent_at = NULL, expires_at = NULL,
              updated_at = $1
          WHERE id = $2 AND workspace_id = $3 AND status = 'sent'
        `,
        [envelope.updatedAt, envelopeId, workspaceId],
      );
      await tx.query(
        `
          UPDATE signers
          SET status = 'pending', signing_token_hash = NULL,
              signing_token_expires_at = NULL, turn_started_at = NULL,
              last_notified_at = NULL, updated_at = $1
          WHERE envelope_id = $2
        `,
        [envelope.updatedAt, envelopeId],
      );
      await tx.query(
        `
          DELETE FROM dual_human_enrollments
          WHERE envelope_id = $1 AND business_ref = $2
            AND buyer_released_at IS NULL AND completion_released_at IS NULL
        `,
        [envelopeId, recorded.businessRef],
      );
      await lockEnvelopeAuditChain(envelopeId, tx);
      await tx.query(
        `
          DELETE FROM audit_events
          WHERE envelope_id = $1 AND event = 'sent' AND created_at = $2
            AND actor_type = 'sender' AND actor_email IS NULL
            AND sequence = (
              SELECT max(sequence) FROM audit_events WHERE envelope_id = $1
            )
        `,
        [envelopeId, sentAuditAt],
      );
    }, database).catch((rollbackError) => {
      console.error(
        `[dual-tenant] could not put back agreement ${envelopeId} after its invitation failed:`,
        rollbackError,
      );
    });

    throw new TenantError(
      "dual_unavailable",
      "The first guest's invitation could not be sent, so the agreement was not sent. Try again.",
      502,
    );
  }

  await recordEmailSent(
    {
      envelopeId,
      messageId,
      recipient: first.email,
      signerId: first.id,
      template: "signing_invitation",
    },
    database,
  );

  await setTenantOnce(
    database,
    envelopeId,
    "sent_at",
    context.now(),
    context.now(),
  );

  return { envelopeId, expiresAt, notifiedGuest: first.name };
}

type SendV2Input = {
  /** The approval just read back (every step, for a route), for an agreement that needs one. */
  approved: ApprovalProof | null;
  envelope: TenantEnvelopeRow;
  expiresAt: number;
  first: TenantParty;
  input: TenantSendInput;
  /** Every guest, in their places. */
  parties: TenantParty[];
  recorded: TenantAgreement;
  sentAt: number;
  kickoff?: AgreementKickoff;
};

/**
 * owner-update-v2, once every check above has passed: the envelope goes out,
 * is enrolled, and its first guest is given their turn (resting on the mint
 * just read back), all in one transaction; then their invitation is sent
 * once from the outbox.
 */
/** The key may have been cleared by another request after prepare. */
async function assertKickoffUnchanged(
  database: Pick<TenantContext["database"], "query">,
  agreement: TenantAgreement,
  kickoff: AgreementKickoff | undefined,
  expiresAt: number,
  sentAt: number,
) {
  const saved = await readAgreementKickoff(database, agreement.envelopeId);
  if (!saved && !kickoff) return;
  if (!saved || !kickoff ||
      saved.consentedAt !== kickoff.consentedAt || saved.permittedUseVersion !== kickoff.permittedUseVersion ||
      saved.manifestSha256 !== kickoff.manifestSha256 || saved.network !== kickoff.network ||
      saved.expiresInDays !== kickoff.expiresInDays || saved.closureDeadline !== kickoff.closureDeadline ||
      saved.closureWindow !== kickoff.closureWindow) {
    throw new TenantError("conflict", "This agreement's saved signing terms differ.", 409);
  }
  const current = await database.query(
    `SELECT 1 FROM dual_tenant_agreements WHERE envelope_id = $1 AND authority_key_id = $2
     AND authority_sealed IS NOT NULL AND authority_destroyed_at IS NULL AND authority_expires_at > $3 FOR UPDATE`,
    [agreement.envelopeId, agreement.authorityKeyId, expiresAt * 1000],
  );
  if (!current.rowCount) throw new TenantError("authority_unavailable", "The agreement's signing authority changed. Resume it as the owner.");
  const started = await database.query(
    "UPDATE public.dual_tenant_agreement_kickoffs SET started_at=$2 WHERE envelope_id=$1 AND started_at IS NULL",
    [agreement.envelopeId, sentAt * 1000],
  );
  if (!started.rowCount) throw new TenantError("conflict", "This agreement's kickoff was already started.", 409);
}

async function sendV2(
  context: TenantContext,
  { approved, envelope, expiresAt, first, input, recorded, sentAt, kickoff }: SendV2Input,
): Promise<TenantSendResult> {
  const { database } = context;
  const envelopeId = recorded.envelopeId;
  const issued = latestWrite(await readTenantWrites(database, envelopeId), "issued");

  if (issued?.settled !== "confirmed" || !issued.resultId) {
    throw new TenantError(
      "not_ready",
      "Dual does not show this agreement's issued record right now. Nothing was sent. Check again in a moment.",
      409,
    );
  }

  const predecessor = { actionId: issued.resultId, attempt: issued.attempt };
  const sentAuditAt = Math.max(sentAt, envelope.createdAt + 1);

  await withTransaction(async (tx) => {
    const updated = await tx.query(
      `
        UPDATE envelopes
        SET status = 'sent', sent_at = $1, updated_at = $1, expires_at = $4,
            expiry_notified_at = NULL, reminder_interval_days = NULL
        WHERE id = $2 AND workspace_id = $3 AND status = 'draft'
          AND tenant_record_version = 2
      `,
      [sentAt, envelopeId, recorded.workspaceId, expiresAt],
    );

    if (updated.rowCount !== 1) {
      throw new TenantError("conflict", "This agreement was already sent.", 409);
    }

    // Under the envelope's lock: what goes out is the recorded agreement.
    const locked = await readAgreementFacts(envelopeId, tx);

    if (!locked) {
      throw new TenantError("not_found", "No such agreement.", 404);
    }

    assertManifestUnchanged(recorded, locked);
    await assertKickoffUnchanged(tx, recorded, kickoff, expiresAt, sentAt);
    await assertApprovalUnchanged(tx, recorded, approved);

    try {
      await enroll(tx, {
        businessRef: recorded.businessRef,
        envelopeId,
        manifestSha256: recorded.manifestSha256,
      });
    } catch (error) {
      if (error instanceof DualHumanError) {
        throw new TenantError("conflict", error.message, error.statusCode);
      }

      throw error;
    }

    await tx.query(
      `
        UPDATE signers
        SET status = 'pending', signing_token_hash = NULL,
            signing_token_expires_at = NULL, turn_started_at = NULL,
            last_notified_at = NULL, last_nudged_at = NULL, signed_at = NULL,
            declined_at = NULL, decline_reason = NULL, user_id = NULL,
            updated_at = $1
        WHERE envelope_id = $2
      `,
      [sentAt, envelopeId],
    );

    await activateTurn(tx, context, {
      agreement: recorded,
      envelopeExpiresAt: expiresAt,
      position: 1,
      predecessor,
      routedAt: sentAt,
    });

    await recordAuditEvent(
      {
        actorEmail: null,
        actorType: "sender",
        createdAt: sentAuditAt,
        envelopeId,
        event: "sent",
        ipAddress: input.ipAddress ?? null,
        metadata: {
          dualRecord: {
            business_ref: recorded.businessRef,
            manifest_sha256: recorded.manifestSha256,
            object_id: recorded.objectId,
            organization_id: recorded.organizationId,
            policy: recorded.policy,
            signer_count: recorded.signerCount,
          },
          expiresAt,
          permittedUseConfirmed: true,
          permittedUseVersion: kickoff?.permittedUseVersion ?? PERMITTED_USE_VERSION,
          ...(kickoff ? { kickoffConsent: { confirmedAt: kickoff.consentedAt, owner: recorded.ownerAddress } } : {}),
          reminderIntervalDays: null,
          signerEmail: first.email,
          signerId: first.id,
          signerName: first.name,
        },
        userAgent: input.userAgent ?? null,
      },
      tx,
    );
  }, database);

  // Sent from here on. The invitation goes once; whatever comes of it is
  // kept with it and shown, and only a send known not to have reached the
  // mail provider is tried again (by the worker, or Check now).
  const delivery = await dispatchInvitation(context, envelopeId, 1);

  if (delivery === "sent") {
    await setTenantOnce(database, envelopeId, "sent_at", context.now(), context.now());
  } else if (delivery === "failed" || delivery === "unknown") {
    const invitation = (await readTenantInvitations(database, envelopeId)).find(
      (candidate) => candidate.position === 1,
    );

    await noteTenantReleaseProblem(
      database,
      envelopeId,
      `guest 1's invitation ${delivery === "failed" ? "was not sent yet" : "may not have been delivered"}: ${invitation?.lastProblem ?? "no reason recorded"}`,
      context.now(),
    );
  }

  return { delivery, envelopeId, expiresAt, notifiedGuest: first.name };
}

/**
 * Parallel, once every check above has passed: in ONE transaction holding
 * the envelope, the envelope goes out, is enrolled, and every guest is given
 * their turn, in their place, each resting on the same mint just read back
 * exactly, against the manifest frozen as parallel. Then each invitation is
 * sent once from the outbox, on its own: which of them went out is reported
 * guest by guest, never as one delivery.
 */
async function sendParallel(
  context: TenantContext,
  { approved, envelope, expiresAt, input, parties, recorded, sentAt, kickoff }: SendV2Input,
): Promise<TenantSendResult> {
  const { database } = context;
  const envelopeId = recorded.envelopeId;
  const issued = latestWrite(await readTenantWrites(database, envelopeId), "issued");

  if (issued?.settled !== "confirmed" || !issued.resultId) {
    throw new TenantError(
      "not_ready",
      "Dual does not show this agreement's issued record right now. Nothing was sent. Check again in a moment.",
      409,
    );
  }

  const predecessor = { actionId: issued.resultId, attempt: issued.attempt };
  const routing = tenantRecordOf(recorded).routing;
  const groups = routingGroupsOf(routing, parties.length);
  const sentAuditAt = Math.max(sentAt, envelope.createdAt + 1);

  await withTransaction(async (tx) => {
    // Only a draft still marked as recorded: version 2, parallel.
    const updated = await tx.query(
      `
        UPDATE envelopes
        SET status = 'sent', sent_at = $1, updated_at = $1, expires_at = $4,
            expiry_notified_at = NULL, reminder_interval_days = NULL
        WHERE id = $2 AND workspace_id = $3 AND status = 'draft'
          AND tenant_record_version = 2 AND tenant_routing = $5
      `,
      [sentAt, envelopeId, recorded.workspaceId, expiresAt, routing],
    );

    if (updated.rowCount !== 1) {
      throw new TenantError("conflict", "This agreement was already sent.", 409);
    }

    // Under the envelope's lock: what goes out is the recorded agreement,
    // its guests and their fields in their places.
    const locked = await readAgreementFacts(envelopeId, tx);

    if (!locked) {
      throw new TenantError("not_found", "No such agreement.", 404);
    }

    assertManifestUnchanged(recorded, locked);
    await assertKickoffUnchanged(tx, recorded, kickoff, expiresAt, sentAt);
    await assertApprovalUnchanged(tx, recorded, approved);

    try {
      await enroll(tx, {
        businessRef: recorded.businessRef,
        envelopeId,
        manifestSha256: recorded.manifestSha256,
      });
    } catch (error) {
      if (error instanceof DualHumanError) {
        throw new TenantError("conflict", error.message, error.statusCode);
      }

      throw error;
    }

    // Every guest's turn is given just below, each marked parallel there
    // (activateTurn), and by nothing else.
    await tx.query(
      `
        UPDATE signers
        SET status = 'pending', signing_token_hash = NULL,
            signing_token_expires_at = NULL, turn_started_at = NULL,
            last_notified_at = NULL, last_nudged_at = NULL, signed_at = NULL,
            declined_at = NULL, decline_reason = NULL, user_id = NULL,
            parallel_turn = false, updated_at = $1
        WHERE envelope_id = $2
      `,
      [sentAt, envelopeId],
    );

    for (let position = 1; position <= locked.signers.length && groups[position - 1] === 1; position += 1) {
      await activateTurn(tx, context, {
        agreement: recorded,
        envelopeExpiresAt: expiresAt,
        position,
        predecessor,
        routedAt: sentAt,
      });
    }

    await recordAuditEvent(
      {
        actorEmail: null,
        actorType: "sender",
        createdAt: sentAuditAt,
        envelopeId,
        event: "sent",
        ipAddress: input.ipAddress ?? null,
        metadata: {
          dualRecord: {
            business_ref: recorded.businessRef,
            manifest_sha256: recorded.manifestSha256,
            object_id: recorded.objectId,
            organization_id: recorded.organizationId,
            policy: recorded.policy,
            signer_count: recorded.signerCount,
          },
          expiresAt,
          // Every guest at once, each to sign in any order.
          invitedSignerIds: locked.signers.filter((_, i) => groups[i] === 1).map((signer) => signer.id),
          permittedUseConfirmed: true,
          permittedUseVersion: kickoff?.permittedUseVersion ?? PERMITTED_USE_VERSION,
          ...(kickoff ? { kickoffConsent: { confirmedAt: kickoff.consentedAt, owner: recorded.ownerAddress } } : {}),
          reminderIntervalDays: null,
          routing,
        },
        userAgent: input.userAgent ?? null,
      },
      tx,
    );
  }, database);

  // Sent from here on, every guest with their turn. Each invitation goes
  // once; whatever comes of each is kept with it and shown for that guest,
  // and only one known not to have reached the mail provider is tried again
  // (by the worker, or Check now).
  const deliveries = await drainParallelInvitations(context, recorded);

  if (deliveries.some((delivery) => delivery.outcome === "sent")) {
    await setTenantOnce(database, envelopeId, "sent_at", context.now(), context.now());
  }

  return {
    deliveries: deliveries.map((delivery) => ({
      ...delivery,
      guest: parties[delivery.position - 1]?.name ?? `Guest ${String(delivery.position)}`,
    })),
    envelopeId,
    expiresAt,
    notifiedGuest: parties.filter((_, i) => groups[i] === 1).map((party) => party.name).join(", "),
    routing,
  };
}
