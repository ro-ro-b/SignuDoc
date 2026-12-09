import { randomBytes } from "node:crypto";

import { readGuestQuote } from "../dual-contracts/guest-quote.ts";
import type { QuoteVersion } from "../dual-contracts/quote-version.ts";
import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import {
  isEnvelopeExpired,
  nextSignerLinkExpiresAt,
} from "../envelope-deadline.ts";
import { readEnvelopeSender, workspaceOwnerRef } from "../envelope-owner.ts";
import { recordEmailSent } from "../services/audit.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { buildSigningInvitationEmail } from "../services/signing-invitation-email.ts";
import { signingUrlFor } from "../services/signing-links.ts";
import { getBranding } from "../settings.ts";
import { agreementEmailService } from "./agreement-email.ts";
import { hasTenantWorkTime, type TenantContext } from "./context.ts";
import { deriveInvitationToken } from "./crypto.ts";
import {
  routingPredecessor,
  routingGroupsOf,
  routingPlanOf,
  signedStageOf,
  TenantError,
  tenantRecordOf,
  type AnyTenantStage,
  type TenantRouting,
} from "./protocol.ts";
import {
  approvalClearSql,
  insertTenantInvitation,
  latestWrite,
  leaseTenantInvitation,
  markStaleInvitationLeases,
  readTenantInvitations,
  readTenantWrites,
  requireTenantRoutingColumns,
  settleTenantInvitation,
  type TenantAgreement,
  type TenantInvitation,
  type TenantInvitationState,
  type TenantWrite,
} from "./store.ts";

// owner-update-v2: each guest's turn, and the one invitation that tells them
// (db/migrations/…_dual_tenant_variable_signers.sql: dual_tenant_invitations).
//
// A guest's turn is given in ONE transaction that holds the envelope's row:
// the envelope still out and inside its deadline, the guests exactly in
// their order with every one before this guest signed and every one after
// still waiting, the stage this turn rests on (the mint for the first guest,
// the guest before's signed_i for every other) confirmed in the journal as
// exactly the action just read back on Dual, then the invitation recorded
// and the guest activated, both or neither. A position gets one invitation,
// ever; giving the same turn again finds it and changes nothing.
//
// The invitation is sent afterwards, from that row, by whichever run leases
// it first: once from "pending", or again only from "failed" (known not to
// have reached the mail provider). The provider takes no idempotency key, so
// a send whose answer is lost is "unknown" and stays so: it is never sent
// again by itself, its link is never rotated, and no other guest's turn
// depends on it. A link is the same every time it is derived (crypto.ts), so
// a guest who did get it can sign with it.
//
// Parallel (protocol.ts, TENANT_ROUTINGS): every guest's turn is given in the
// sending transaction itself, all resting on the one issued action just read
// back; no signature ever gives anyone a turn. Their invitations are then
// drained, each on its own (drainParallelInvitations), from the activation
// receipts kept in the journal and the outbox. After Send, not from Dual
// still showing the issued stage (the signatures that arrive meanwhile move
// the object on) but from Dual showing exactly the latest stage confirmed
// since: an invitation known not to have gone out is then still sent once.

/** A lease older than this whose outcome was never recorded is "unknown". */
export const INVITATION_LEASE_STALE_MS = 5 * 60 * 1000;

/**
 * The stage a guest's turn rests on: ordered, the mint for the first and
 * signed_(i-1) after; parallel, the mint for every guest.
 */
export function predecessorStepOf(
  position: number,
  routing: TenantRouting = "ordered",
): AnyTenantStage {
  const predecessor = routingPredecessor(position, routing);
  return predecessor === 0 ? "issued" : signedStageOf(predecessor);
}

type TurnSigner = {
  email: string;
  id: string;
  name: string;
  /** signers.parallel_turn: given their turn with every other guest's. */
  parallelTurn: boolean;
  signOrder: number;
  signingTokenHash: string | null;
  status: string;
};

function turnRefused(detail: string): TenantError {
  return new TenantError(
    "mismatch",
    `No guest was given their turn: ${detail}. Nothing was sent; stop and investigate.`,
    409,
  );
}

/**
 * Gives the guest at `position` of an owner-update-v2 agreement their turn,
 * once, inside `tx`, which must already hold the envelope's row with the
 * envelope out for signature (the send's own update, or releaseTurn's).
 * "already" when this position's invitation exists and the guest holds its
 * link (or has signed with it); a refusal for anything else that is not
 * exactly as it must be.
 *
 * What the turn rests on follows the routing frozen with the agreement
 * (tenantRecordOf): ordered, the stage before this guest's; parallel, the
 * issued record, for every guest, and only while no guest has signed or
 * declined yet (the sending transaction gives them all at once).
 *
 * A parallel guest is marked as such (signers.parallel_turn), and only here,
 * on an envelope out for signature as parallel: the database keeps at most
 * one notified signer per envelope among all the others
 * (idx_signers_single_notified), an ordered agreement's guests included.
 */
export async function activateTurn(
  tx: DbExecutor,
  context: TenantContext,
  input: {
    agreement: TenantAgreement;
    envelopeExpiresAt: number | null;
    position: number;
    /** The confirmed write the turn rests on, as just read back from Dual. */
    predecessor: { actionId: string; attempt: number };
    /** Unix seconds. */
    routedAt: number;
  },
): Promise<"activated" | "already"> {
  const { agreement, position, routedAt } = input;
  const record = tenantRecordOf(agreement);

  if (
    record.version !== 2 ||
    !Number.isInteger(position) ||
    position < 1 ||
    position > record.signerCount
  ) {
    throw turnRefused("the agreement has no such guest");
  }

  if (
    typeof input.envelopeExpiresAt === "number" &&
    input.envelopeExpiresAt <= routedAt
  ) {
    throw new TenantError(
      "conflict",
      "The agreement's deadline has passed, so no guest is given a turn.",
      409,
    );
  }

  const parallel = record.routing !== "ordered";
  const groups = routingGroupsOf(record.routing, record.signerCount);
  const group = groups[position - 1]!;

  if (parallel) {
    await requireTenantRoutingColumns(tx);
  }

  const signers = await queryMany<TurnSigner>(
    tx,
    `
      SELECT id, name, email, sign_order AS "signOrder", status,
             signing_token_hash AS "signingTokenHash",
             ${parallel ? "parallel_turn" : "false"} AS "parallelTurn"
      FROM signers
      WHERE envelope_id = $1 AND role = 'signer'
      ORDER BY sign_order ASC, id ASC
      FOR NO KEY UPDATE
    `,
    [agreement.envelopeId],
  );

  if (
    signers.length !== record.signerCount ||
    signers.some((signer, index) => Number(signer.signOrder) !== index + 1)
  ) {
    throw turnRefused("the guests are not the ones recorded, in their order");
  }

  const target = signers[position - 1]!;

  if (parallel) {
    // Given together at Send: before anyone has signed or declined, and
    // every guest who has a turn already was given it here, as parallel.
    if (
      signers.some(
        (signer, i) => groups[i]! < group ? signer.status !== "signed" :
          groups[i]! > group ? signer.status !== "pending" :
          (signer.status !== "pending" && signer.status !== "notified") ||
          (signer.status === "notified" && signer.parallelTurn !== true),
      )
    ) {
      throw turnRefused(
        `guest ${String(position)}'s turn is given only when the agreement is sent, with every other guest's, before anyone signs`,
      );
    }
  } else if (
    signers.slice(0, position - 1).some((signer) => signer.status !== "signed") ||
    signers.slice(position).some((signer) => signer.status !== "pending")
  ) {
    throw turnRefused(
      `guest ${String(position)} is not next: every guest before signs first, and none after has a turn yet`,
    );
  }

  const predecessorStep = predecessorStepOf(position, record.routing);
  const confirmed = await queryMany<{ attempt: number; resultId: string | null }>(
    tx,
    `
      SELECT attempt, result_id AS "resultId"
      FROM dual_tenant_writes
      WHERE envelope_id = $1 AND step = $2 AND settled = 'confirmed'
    `,
    [agreement.envelopeId, predecessorStep],
  );

  if (
    confirmed.length !== 1 ||
    Number(confirmed[0]!.attempt) !== input.predecessor.attempt ||
    confirmed[0]!.resultId !== input.predecessor.actionId
  ) {
    throw turnRefused(
      `${predecessorStep} is not confirmed as the action just read back on Dual`,
    );
  }

  const existing = (await readTenantInvitations(tx, agreement.envelopeId)).find(
    (invitation) => invitation.position === position,
  );

  if (existing) {
    if (
      existing.signerId === target.id &&
      existing.routing === record.routing &&
      existing.predecessorStep === predecessorStep &&
      existing.predecessorActionId === input.predecessor.actionId &&
      (target.status === "signed" ||
        (target.status === "notified" &&
          target.signingTokenHash === existing.tokenSha256))
    ) {
      return "already";
    }

    throw turnRefused(
      `guest ${String(position)}'s invitation does not match their turn`,
    );
  }

  if (target.status !== "pending") {
    throw turnRefused(`guest ${String(position)} already has a turn of another kind`);
  }

  const nonce = randomBytes(32).toString("hex");
  const tokenSha256 = hashOpaqueToken(
    deriveInvitationToken(context.key, {
      envelopeId: agreement.envelopeId,
      nonce,
      position,
      signerId: target.id,
    }),
  );

  if (
    !(await insertTenantInvitation(tx, {
      envelopeId: agreement.envelopeId,
      now: context.now(),
      position,
      predecessorActionId: input.predecessor.actionId,
      predecessorStep,
      routing: record.routing,
      signerId: target.id,
      tokenNonce: nonce,
      tokenSha256,
    }))
  ) {
    throw turnRefused(`guest ${String(position)} already has an invitation`);
  }

  const activated = await tx.query(
    parallel
      ? `
          UPDATE signers
          SET status = 'notified', parallel_turn = true,
              signing_token_hash = $1, signing_token_expires_at = $2,
              turn_started_at = $3, last_notified_at = $3, updated_at = $3
          WHERE id = $4 AND envelope_id = $5 AND role = 'signer'
            AND status = 'pending'
            AND EXISTS (
              SELECT 1 FROM envelopes
              WHERE id = $5 AND status = 'sent' AND tenant_routing = $6
            )
        `
      : `
          UPDATE signers
          SET status = 'notified', signing_token_hash = $1,
              signing_token_expires_at = $2, turn_started_at = $3,
              last_notified_at = $3, updated_at = $3
          WHERE id = $4 AND envelope_id = $5 AND role = 'signer'
            AND status = 'pending'
        `,
    [
      tokenSha256,
      nextSignerLinkExpiresAt(input.envelopeExpiresAt, routedAt),
      routedAt,
      target.id,
      agreement.envelopeId,
      ...(parallel ? [record.routing] : []),
    ],
  );

  if (activated.rowCount !== 1) {
    throw turnRefused(`guest ${String(position)} could not be given their turn`);
  }

  return "activated";
}

/**
 * Gives the guest at `position` (2 or later) their turn, in a transaction of
 * its own that takes the envelope's row first, as everything else that
 * changes an envelope out for signature does. "ended" when the envelope is no
 * longer out, or its deadline has passed: no one is given a turn then.
 */
export async function releaseTurn(
  context: TenantContext,
  agreement: TenantAgreement,
  position: number,
  predecessor: { actionId: string; attempt: number },
): Promise<"activated" | "already" | "ended"> {
  return withTransaction(async (tx) => {
    const envelope = await queryOne<{ expiresAt: number | string | null }>(
      tx,
      `
        SELECT expires_at AS "expiresAt"
        FROM envelopes
        WHERE id = $1 AND workspace_id = $2 AND status = 'sent'
        FOR NO KEY UPDATE
      `,
      [agreement.envelopeId, agreement.workspaceId],
    );

    if (!envelope) {
      return "ended";
    }

    // The time is read holding the row, not before waiting for it: the
    // deadline just read is checked against now, and a deadline that passed
    // during the wait gives no one a turn.
    const routedAt = Math.floor(context.now() / 1000);
    const expiresAt =
      envelope.expiresAt === null ? null : Number(envelope.expiresAt);

    if (isEnvelopeExpired({ expiresAt, status: "sent" }, routedAt)) {
      return "ended";
    }

    await tx.query(
      `
        UPDATE envelopes
        SET updated_at = $1
        WHERE id = $2 AND workspace_id = $3
      `,
      [routedAt, agreement.envelopeId, agreement.workspaceId],
    );

    const record = tenantRecordOf(agreement);
    const groups = routingGroupsOf(record.routing, record.signerCount);
    const targets = routingPlanOf(record.routing) === undefined ? [position] :
      groups.flatMap((group, i) => group === groups[position - 1] ? [i + 1] : []);
    let outcome: "activated" | "already" = "already";
    for (const target of targets) {
      if (await activateTurn(tx, context, {
        agreement, envelopeExpiresAt: expiresAt, position: target, predecessor, routedAt,
      }) === "activated") outcome = "activated";
    }
    return outcome;
  }, context.database);
}

/** Who an invitation goes to, and on what, as just read. */
type DispatchTarget = {
  email: string;
  expiresAt: number | null;
  name: string;
  title: string;
  workspaceId: string;
};

type DispatchRow = Omit<DispatchTarget, "expiresAt" | "workspaceId"> & {
  approvalClear: boolean;
  attempts: number | string;
  expiresAt: number | string | null;
  invitationState: string;
  signerStatus: string;
  signingTokenExpiresAt: number | string | null;
  signingTokenHash: string | null;
  status: string;
  /** False once its owner's withdrawal holds it (withdrawal.ts). */
  withdrawalClear: boolean;
  workspaceId: string | null;
};

/**
 * The current invitation target. The envelope and link must still be active,
 * and the same guest must hold the link. After leasing, the attempt must
 * also match. Read this before leasing and immediately before dispatch.
 */
async function readDispatchTarget(
  database: DbExecutor,
  invitation: Pick<
    TenantInvitation,
    "envelopeId" | "position" | "signerId" | "tokenSha256"
  >,
  now: () => number,
  leasedAs: number | null,
): Promise<DispatchTarget | null> {
  const row = await queryOne<DispatchRow>(
    database,
    `
      SELECT e.status, e.title, e.expires_at AS "expiresAt",
             e.workspace_id AS "workspaceId",
             s.name, s.email, s.status AS "signerStatus",
             s.signing_token_expires_at AS "signingTokenExpiresAt",
             s.signing_token_hash AS "signingTokenHash",
             i.state AS "invitationState", i.attempts,
             ${approvalClearSql("i.envelope_id")} AS "approvalClear",
             NOT dual_tenant_withdrawal_held(i.envelope_id) AS "withdrawalClear"
      FROM dual_tenant_invitations i
      JOIN envelopes e ON e.id = i.envelope_id
      JOIN signers s ON s.id = i.signer_id AND s.envelope_id = i.envelope_id
      WHERE i.envelope_id = $1 AND i.position = $2 AND i.signer_id = $3
        AND i.token_sha256 = $4
    `,
    [
      invitation.envelopeId,
      invitation.position,
      invitation.signerId,
      invitation.tokenSha256,
    ],
  );
  const expiresAt =
    row?.expiresAt === null || row?.expiresAt === undefined
      ? null
      : Number(row.expiresAt);

  const at = Math.floor(now() / 1000);

  if (
    !row?.workspaceId ||
    row.approvalClear !== true ||
    row.withdrawalClear !== true ||
    row.status !== "sent" ||
    isEnvelopeExpired({ expiresAt, status: row.status }, at) ||
    row.signerStatus !== "notified" ||
    (row.signingTokenExpiresAt !== null && Number(row.signingTokenExpiresAt) < at) ||
    row.signingTokenHash !== invitation.tokenSha256 ||
    (leasedAs !== null &&
      (row.invitationState !== "leased" || Number(row.attempts) !== leasedAs))
  ) {
    return null;
  }

  return {
    email: row.email,
    expiresAt,
    name: row.name,
    title: row.title,
    workspaceId: row.workspaceId,
  };
}

/** What reading or sending one invitation came to. */
export type InvitationOutcome = TenantInvitationState | "ended" | "none";

/** Why an invitation was not made ready, in words of our own, safe to keep. */
class InvitationNotReady extends Error {}

/**
 * Sends the invitation of the guest at `position`, at most once: only from
 * "pending" or "failed", only while the envelope is out, inside its deadline,
 * and the guest still holds exactly this invitation's link, as read before it
 * is leased and again, at that moment, just before the provider is asked.
 * Returns where the invitation stands afterwards; "ended" when there is
 * nothing to send to now.
 */
export async function dispatchInvitation(
  context: TenantContext,
  envelopeId: string,
  position: number,
  throughPosition?: number,
): Promise<InvitationOutcome> {
  const { database } = context;
  const now = context.now();

  await markStaleInvitationLeases(
    database,
    envelopeId,
    now - INVITATION_LEASE_STALE_MS,
    now,
    throughPosition,
  );

  const invitation = (await readTenantInvitations(database, envelopeId)).find(
    (candidate) => candidate.position === position,
  );

  if (!invitation) {
    return "none";
  }

  if (invitation.state !== "pending" && invitation.state !== "failed") {
    return invitation.state;
  }
  if (!hasTenantWorkTime(context)) return invitation.state;

  const target = await readDispatchTarget(database, invitation, context.now, null);

  if (!target) {
    return "ended";
  }

  const attempt = await leaseTenantInvitation(database, invitation, now);

  if (attempt === null) {
    // Another run leased it a moment ago: that one sends it.
    return (
      (await readTenantInvitations(database, envelopeId)).find(
        (candidate) => candidate.position === position,
      )?.state ?? "none"
    );
  }

  const lease = { attempt, envelopeId, position };
  let ready: {
    branding: Awaited<ReturnType<typeof getBranding>>;
    quoteVersion: QuoteVersion | null;
    sender: NonNullable<Awaited<ReturnType<typeof readEnvelopeSender>>>;
    service: EmailService;
    token: string;
  };

  try {
    // Everything before the provider is asked. Failing here, nothing went
    // out, so the invitation may be leased again.
    const token = deriveInvitationToken(context.key, {
      envelopeId,
      nonce: invitation.tokenNonce,
      position,
      signerId: invitation.signerId,
    });

    if (hashOpaqueToken(token) !== invitation.tokenSha256) {
      throw new InvitationNotReady(
        "its link can no longer be made here (the workspace secret changed), and no other link is ever sent in its place",
      );
    }

    const sender = await readEnvelopeSender(
      workspaceOwnerRef(target.workspaceId),
      envelopeId,
      database,
    );

    if (!sender) {
      throw new InvitationNotReady("the agreement has no sender");
    }

    ready = {
      branding: await getBranding(),
      quoteVersion: await readGuestQuote(database, envelopeId, target.title, context.storage),
      sender,
      service: await agreementEmailService({
        database,
        envelopeId,
        workspaceId: target.workspaceId,
        network: workspaceNetwork(context.transport.bases),
        fallback: context.email,
      }),
      token,
    };
  } catch (error) {
    const reason = error instanceof InvitationNotReady ? error.message : null;

    await settleTenantInvitation(
      database,
      lease,
      {
        problem: `Not sent, and nothing reached the mail provider: ${reason ?? "it could not be made ready here"}.`,
        state: "failed",
      },
      context.now(),
    );

    return "failed";
  }

  // The last look and the one request, in one short transaction holding this
  // lease's row: while it is held the lease stays leased, so its owner's
  // withdrawal refuses to commit (withdrawal.ts) and the lease is not marked
  // stale under a send under way; a run resumed after either finds it no
  // longer leased, or the agreement held, and sends nothing. The look is at
  // the time it is now: the agreement may have been voided, withdrawn or
  // reached its deadline, or the guest's link changed, meanwhile.
  const handoff: { message: TransactionalEmailMessage | null; messageId?: string } = {
    message: null,
  };

  try {
    await withTransaction(async (tx) => {
      await tx.query(
        `SELECT 1 FROM dual_tenant_invitations
         WHERE envelope_id = $1 AND position = $2 FOR NO KEY UPDATE`,
        [envelopeId, position],
      );

      const current = await readDispatchTarget(tx, invitation, context.now, attempt);

      if (current?.workspaceId !== target.workspaceId) {
        return;
      }
      if (!hasTenantWorkTime(context)) {
        throw new InvitationNotReady("delivery ran out of time before the provider was asked");
      }

      const message = buildSigningInvitationEmail({
        branding: ready.branding,
        envelopeTitle: current.title,
        quoteVersion: ready.quoteVersion,
        expiresAt: current.expiresAt,
        senderName: ready.sender.name?.trim() ? ready.sender.name : ready.sender.email,
        signerEmail: current.email,
        signerName: current.name,
        signingUrl: signingUrlFor(ready.token),
      });

      handoff.message = message;
      // The one request. Never sent again, whatever the answer.
      handoff.messageId = (await ready.service.send(message)).messageId;
    }, database);
  } catch (error) {
    if (!handoff.message) {
      await settleTenantInvitation(
        database,
        lease,
        {
          problem:
            `Not sent, and nothing reached the mail provider: ${error instanceof InvitationNotReady ? error.message : "it could not be made ready here"}.`,
          state: "failed",
        },
        context.now(),
      );

      return "failed";
    }

    // Only words of our own are kept and shown: the provider's could repeat
    // the guest's address, or the link itself.
    await settleTenantInvitation(
      database,
      lease,
      {
        problem:
          "The mail provider did not confirm this invitation: it answered with an error, or not at all. It may or may not have been delivered; it is not sent again by itself, and the guest's link stays the same.",
        state: "unknown",
      },
      context.now(),
    );

    return "unknown";
  }

  const sent = handoff.message;
  const messageId = handoff.messageId;

  if (!sent) {
    // Known not to have gone out, so "failed", never "unknown": it goes out
    // once, later, only if the agreement is out and inside its deadline
    // again with this guest still holding this link.
    await settleTenantInvitation(
      database,
      lease,
      {
        problem:
          "Not sent, and nothing reached the mail provider: by the time it was ready, the agreement was no longer out for signature or inside its deadline, or the guest no longer held this invitation's link.",
        state: "failed",
      },
      context.now(),
    );

    return "ended";
  }

  if (!messageId) {
    await settleTenantInvitation(
      database,
      lease,
      {
        problem:
          "The mail provider answered without naming the message, so it is not counted as sent. It is not sent again by itself.",
        state: "unknown",
      },
      context.now(),
    );

    return "unknown";
  }

  await settleTenantInvitation(
    database,
    lease,
    { messageId, state: "sent" },
    context.now(),
  );
  await recordEmailSent(
    {
      envelopeId,
      messageId,
      recipient: sent.to,
      signerId: invitation.signerId,
      template: "signing_invitation",
    },
    database,
  );

  return "sent";
}

/** Whether an invitation still has to be sent (and may be, by a lease). */
export function isInvitationDue(invitation: TenantInvitation | undefined): boolean {
  return invitation?.state === "pending" || invitation?.state === "failed";
}

/** Where one guest's invitation stands after a drain. */
export type InvitationDelivery = { outcome: InvitationOutcome; position: number };

function receiptRefused(detail: string): TenantError {
  return new TenantError(
    "mismatch",
    `No invitation was sent: ${detail}. Stop and investigate.`,
    409,
  );
}

/**
 * After Send: whether the parallel invitations still due (`due`) may be
 * tried now. Not while a stage after the latest one confirmed here has a
 * write not settled yet (the worker settles it, and they wait for the run
 * after); not while none of them could be sent right now, and then nothing
 * is read from Dual; otherwise only if Dual, read again, shows exactly that
 * latest stage as it was confirmed (`stands`).
 */
async function parallelRecoveryMayTry(
  context: TenantContext,
  input: {
    due: readonly TenantInvitation[];
    /** Stages confirmed here, a run from the first (issued at least). */
    reached: number;
    stages: readonly AnyTenantStage[];
    stands: (stage: AnyTenantStage) => Promise<boolean>;
    writes: readonly TenantWrite[];
  },
): Promise<boolean> {
  const unsettled = input.stages.slice(input.reached).some((stage) => {
    const write = latestWrite(input.writes, stage);

    return (
      write !== null && write.settled === null && write.dispatch !== "rejected"
    );
  });

  if (unsettled) {
    return false;
  }

  let live = false;

  for (const invitation of input.due) {
    if (
      await readDispatchTarget(context.database, invitation, context.now, null)
    ) {
      live = true;
      break;
    }
  }

  return live && (await input.stands(input.stages[input.reached - 1]!));
}

/**
 * Parallel: sends every invitation still due, each on its own and at most
 * once (dispatchInvitation: a lease per guest; "unknown" never sent again;
 * the deadline and the guest's link checked again just before each send).
 * One guest's failure or lost answer holds back no other's. A lease whose
 * run stopped before it recorded the provider's answer is "unknown" before
 * anything is counted as due.
 *
 * The turns were given once, in the sending transaction, on the issued
 * action read back exactly at that moment; what is checked first is that
 * durable receipt: the agreement frozen as parallel, its issued write
 * confirmed, the stages confirmed since a run of its own stages from the
 * first (signed_i in role order, whatever order the guests signed in), and
 * one invitation per guest, in their place, resting on exactly that issued
 * action (activateTurn made each only once it was confirmed, in the same
 * transaction). Anything else sends nothing.
 *
 * At Send that is all: the issued record was read back afresh just before.
 * Every later run (the worker, Check now) gives `recovery`, and an
 * invitation still due goes out only once Dual, read again, shows exactly
 * the latest stage confirmed here (parallelRecoveryMayTry): signed_i once a
 * guest's signature is recorded, never the issued record again. Until then
 * each stays as it is, due, and is tried on a later run.
 */
export async function drainParallelInvitations(
  context: TenantContext,
  agreement: TenantAgreement,
  recovery?: {
    /**
     * Whether Dual still shows exactly `stage` as it was confirmed: the
     * object where it left it, held by the sender's account, its whole
     * history the stages confirmed so far (worker.ts, stillStands).
     */
    stands: (stage: AnyTenantStage) => Promise<boolean>;
    initialGroupOnly?: boolean;
  },
): Promise<InvitationDelivery[]> {
  const { database } = context;
  const record = tenantRecordOf(agreement);

  if (record.version !== 2 || record.routing === "ordered") {
    throw receiptRefused("the agreement is not recorded to invite its guests together");
  }

  const writes = await readTenantWrites(database, agreement.envelopeId);
  const issued = latestWrite(writes, "issued");

  if (issued?.settled !== "confirmed" || !issued.resultId) {
    // Not sent yet: no guest has a turn.
    return [];
  }

  const confirmedStages = record.stages.map(
    (stage) => latestWrite(writes, stage)?.settled === "confirmed",
  );
  const firstOpen = confirmedStages.indexOf(false);

  if (firstOpen !== -1 && confirmedStages.slice(firstOpen).some(Boolean)) {
    throw receiptRefused("the agreement's confirmed stages on record are not a run from the first");
  }

  const groups = routingGroupsOf(record.routing, record.signerCount);
  const through = recovery?.initialGroupOnly ? groups.filter((group) => group === 1).length : undefined;
  const now = context.now();

  await markStaleInvitationLeases(
    database,
    agreement.envelopeId,
    now - INVITATION_LEASE_STALE_MS,
    now,
    through,
  );

  const invitations = await readTenantInvitations(database, agreement.envelopeId);

  if (invitations.length === 0) {
    return [];
  }

  const signers = await queryMany<{ id: string; signOrder: number | string }>(
    database,
    `
      SELECT id, sign_order AS "signOrder"
      FROM signers
      WHERE envelope_id = $1 AND role = 'signer'
      ORDER BY sign_order ASC, id ASC
    `,
    [agreement.envelopeId],
  );

  const partialGroup = invitations.length < record.signerCount &&
    groups[invitations.length] === groups[invitations.length - 1];
  if (
    partialGroup ||
    (record.routing === "parallel" && invitations.length !== record.signerCount) ||
    signers.length !== record.signerCount ||
    invitations.some(
      (invitation, index) =>
        invitation.position !== index + 1 ||
        invitation.signerId !== signers[index]?.id ||
        Number(signers[index]?.signOrder) !== index + 1 ||
        invitation.routing !== record.routing ||
        invitation.predecessorStep !== predecessorStepOf(invitation.position, record.routing) ||
        latestWrite(writes, predecessorStepOf(invitation.position, record.routing))?.settled !== "confirmed" ||
        invitation.predecessorActionId !== latestWrite(writes, predecessorStepOf(invitation.position, record.routing))?.resultId,
    )
  ) {
    throw receiptRefused(
      "the guests' invitations are not one each, in their places, resting on the issued record confirmed on Dual",
    );
  }

  const group = through === undefined ? invitations : invitations.slice(0, through);
  const due = group.filter(isInvitationDue);
  const held =
    recovery !== undefined &&
    due.length > 0 &&
    !(await parallelRecoveryMayTry(context, {
      due,
      reached: firstOpen === -1 ? record.stages.length : firstOpen,
      stages: record.stages,
      stands: recovery.stands,
      writes,
    }));
  const deliveries: InvitationDelivery[] = [];

  for (const invitation of group) {
    if (!isInvitationDue(invitation) || held) {
      deliveries.push({ outcome: invitation.state, position: invitation.position });
      continue;
    }

    let outcome: InvitationOutcome;

    try {
      outcome = await dispatchInvitation(
        context,
        agreement.envelopeId,
        invitation.position,
        through,
      );
    } catch (error) {
      // Kept to this guest: whatever their row says now stands, and the
      // other guests' invitations still go.
      console.error(
        `[dual-tenant] guest ${String(invitation.position)}'s invitation for ${agreement.envelopeId} could not be sent just now:`,
        error instanceof Error ? error.message : error,
      );
      const rows = await readTenantInvitations(
        database,
        agreement.envelopeId,
      ).catch((): TenantInvitation[] => []);

      outcome =
        rows.find((row) => row.position === invitation.position)?.state ??
        "none";
    }

    deliveries.push({ outcome, position: invitation.position });
  }

  return deliveries;
}
