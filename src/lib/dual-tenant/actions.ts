import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { emailSchema } from "../schemas/common.ts";
import { agreementOperationIntent, withdrawalFeeIntent } from "./mainnet-operations.ts";
import { authorizedAgreementContext, authorizeMainnetOperation, mainnetOperationDigest, recordedMainnetApproval } from "./mainnet-authority.ts";
import { closureView, settleClosure } from "./termination.ts";
import { sendConfirmedTenantDeclineNotice } from "../signing.ts";
import { decideApproval, reconcileApproval } from "./approval.ts";
import {
  retireAuthority,
  revokeClearedAuthorities,
  type SenderPresence,
} from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { deleteTenantDraft, requireTenantEnvelope } from "./draft.ts";
import { checkAgreementKickoff } from "./kickoff.ts";
import { parseKickoffTerms, readAgreementKickoff } from "./kickoff-store.ts";
import { TenantError, tenantRecordOf } from "./protocol.ts";
import { recordAgreement, settleWithin } from "./record.ts";
import { sendAgreement, type TenantSendResult } from "./send.ts";
import {
  latestWrite,
  readOwnTenantAgreement,
  readTenantWrites,
  tenantTablesExist,
} from "./store.ts";
import { correctRecipient } from "./correction.ts";
import { withdrawAgreement } from "./withdrawal.ts";
import { advanceForSender, type SenderCheckOptions } from "./worker.ts";

// The buttons on an agreement's page, each for the signed-in sender of the
// workspace that owns it.

/**
 * "Check now": reads Dual and moves on as far as possible. Sends only what is
 * due. `submitHeld` is the owner's own press (never the page's polling): it
 * may submit a stage held after Dual refused the agreement's key.
 */
export async function checkAgreement(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  options: SenderCheckOptions = {},
): Promise<void> {
  const envelope = await requireTenantEnvelope(
    context.database,
    presence.workspace.id,
    envelopeId,
  );
  const agreement = (await tenantTablesExist(context.database))
    ? await readOwnTenantAgreement(
        context.database,
        presence.workspace.id,
        envelopeId,
      )
    : null;

  if (!agreement) {
    return;
  }

  // Nothing is settled, renewed or revoked for an agreement this version
  // cannot account for.
  tenantRecordOf(agreement);

  if (envelope.status === "draft") {
    // Before sending, only the mint can be open: it is read back, never
    // sent again.
    const issued = latestWrite(
      await readTenantWrites(context.database, envelopeId),
      "issued",
    );

    if (issued && issued.settled === null && issued.dispatch !== "rejected") {
      await settleWithin(context, agreement, "issued");
    }

    // An approval or rejection already sent is only read back.
    await reconcileApproval(context, envelopeId);
    await revokeClearedAuthorities(
      context, presence, options.revocationScope === "agreement" ? envelopeId : undefined,
    );
    return;
  }

  await advanceForSender(context, presence, envelopeId, options);
}

/** Deletes a draft that was never sent, retiring its key first if it has one. */
export async function removeAgreement(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
): Promise<void> {
  const agreement = (await tenantTablesExist(context.database))
    ? await readOwnTenantAgreement(
        context.database,
        presence.workspace.id,
        envelopeId,
      )
    : null;

  if (agreement) {
    // Its key is not retired, nor the draft deleted, by a version that
    // cannot account for its record.
    tenantRecordOf(agreement);
  }

  if (agreement?.authorityKeyId && !agreement.authorityRevokedAt) {
    await retireAuthority(context, presence, agreement);

    const after = await readOwnTenantAgreement(
      context.database,
      presence.workspace.id,
      envelopeId,
    );

    if (after?.authorityKeyId && !after.authorityRevokedAt) {
      throw new TenantError(
        "dual_unavailable",
        "This agreement's Dual key could not be revoked just now, so the draft was kept. Try again in a moment.",
        503,
      );
    }
  }

  await deleteTenantDraft(context, presence, envelopeId);
}

export type MainnetActionFeeReview = {
  digest: string;
  operation: string;
  organizationId: string;
  organizationName: string;
  envelopeId: string;
  label: string;
  details: unknown;
  maximumActions: number;
};

/** Read-only preview of an optional paid operation. Ordinary signing's grant
 * does not cover these operations and can never bypass their core guards. */
async function optionalFeeReview(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  body: Record<string, unknown>,
) {
  const action = String(body.action);
  const kickoff = action === "resume_kickoff"
    ? await readAgreementKickoff(context.database, envelopeId) : null;
  if (!["correct", "resume_correction", "withdraw", "attest_closure"].includes(action) &&
      !(action === "send" && body.closureDeadline !== undefined) &&
      !(kickoff?.closureDeadline !== undefined && kickoff.hold === "closure")) return null;
  const agreement = await readOwnTenantAgreement(context.database, presence.workspace.id, envelopeId);
  if (!agreement) throw new TenantError("not_found", "No recorded agreement in this workspace.", 404);
  let operation: string;
  let intent: unknown;
  let label: string;
  if (["withdraw", "correct", "resume_correction"].includes(action)) {
    let target: { position: number; email: string } | undefined;
    if (action === "correct") {
      const email = emailSchema.safeParse(body.email);
      if (!Number.isInteger(body.position) || !email.success) throw new TenantError("invalid_request", "Review the corrected guest position and email.", 400);
      target = { position: body.position as number, email: email.data };
    }
    operation = "withdrawal";
    intent = await withdrawalFeeIntent(context.database, agreement, target);
    label = action === "withdraw" ? "Withdraw this agreement" : "Withdraw the original and prepare the corrected draft";
  } else if (action === "send" || action === "resume_kickoff") {
    const deadline = kickoff?.closureDeadline ?? body.closureDeadline;
    if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || body.closureWindow !== undefined ||
        (kickoff && (!agreement.objectId || deadline <= Math.floor(context.now() / 1000))))
      throw new TenantError("invalid_request", "Review a valid signing deadline. The five-minute rehearsal is Sandbox only.", 400);
    operation = "closure_policy";
    intent = agreementOperationIntent(agreement, { deadline, maximumActions: 1 });
    label = kickoff ? "Authorize the reviewed closure policy" : "Record a closure policy and send this agreement";
  } else {
    const closure = await closureView(context.database, envelopeId, true);
    if (!closure?.review || closure.review !== body.review) throw new TenantError("conflict", "Refresh and review the current captured closure.", 409);
    operation = "closure_attestation";
    intent = agreementOperationIntent(agreement, { review: closure.review, maximumActions: 1 });
    label = "Attest this captured agreement closure";
  }
  const review: MainnetActionFeeReview = {
    digest: mainnetOperationDigest(agreement, operation, intent),
    operation,
    organizationId: agreement.organizationId,
    organizationName: presence.workspace.organizationName,
    envelopeId,
    label,
    details: intent,
    maximumActions: 1,
  };
  return { agreement, operation, intent, review };
}

function sentResult(sent: TenantSendResult | undefined) {
  if (!sent) return {};
  return {
    sent: {
      ...(sent.delivery ? { delivery: sent.delivery } : {}),
      ...(sent.routing && sent.routing !== "ordered"
        ? { deliveries: sent.deliveries ?? [], routing: sent.routing } : {}),
      expiresAt: sent.expiresAt,
      notifiedGuest: sent.notifiedGuest,
    },
  };
}

export async function runAgreementAction(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  body: Record<string, unknown>,
  meta: { ipAddress: string | null; userAgent: string | null },
  deferKickoff?: () => void,
): Promise<{
  deleted?: true;
  feeReview?: MainnetActionFeeReview;
  sent?: Pick<
    TenantSendResult,
    "deliveries" | "delivery" | "expiresAt" | "notifiedGuest" | "routing"
  >;
}> {
  const mainnet = workspaceNetwork(context.transport.bases) === "mainnet";
  if (mainnet && body.action === "review_fees") {
    const target = body.request;
    if (!target || typeof target !== "object" || Array.isArray(target)) throw new TenantError("invalid_request", "Choose the operation to review.", 400);
    const prepared = await optionalFeeReview(context, presence, envelopeId, target as Record<string, unknown>);
    if (!prepared) throw new TenantError("invalid_request", "This action has no separate fee review.", 400);
    return { feeReview: prepared.review };
  }
  let closureAuthorized = false;
  if (mainnet) {
    const prepared = await optionalFeeReview(context, presence, envelopeId, body);
    if (prepared) {
      // A new operation needs explicit consent; a repeated identical operation
      // can continue under its saved consent and its own native journal.
      context = await authorizeMainnetOperation(context, prepared.agreement, prepared.operation, prepared.intent,
        typeof body.mainnetReviewSha256 === "string" && body.confirm === true
          ? { presence, digest: body.mainnetReviewSha256 } : undefined);
      closureAuthorized = prepared.operation === "closure_policy";
    }
  }
  if (mainnet && (body.action === "delete" || body.action === "check")) {
    const agreement = await readOwnTenantAgreement(context.database, presence.workspace.id, envelopeId);
    if (agreement) context = await authorizedAgreementContext(context, agreement);
  }
  switch (body.action) {
    case "attest_closure": {
      const agreement = await readOwnTenantAgreement(context.database, presence.workspace.id, envelopeId);
      if (!agreement || body.confirm !== true || typeof body.review !== "string") throw new TenantError("invalid_request", "Review the captured closure first.", 400);
      await settleClosure(context, agreement, {presence, digest:body.review});
      await sendConfirmedTenantDeclineNotice(context, envelopeId);
      return {};
    }
    case "record": {
      const digest = mainnet ? body.mainnetReviewSha256 : body.draftReviewSha256;
      const kickoff = body.kickoff === undefined
        ? undefined : parseKickoffTerms(body.kickoff, mainnet ? "mainnet" : "sandbox");
      const recordWork = kickoff && deferKickoff ? { ...context, settleDelaysMs: [] } : context;
      const recorded = await recordAgreement(recordWork, presence, envelopeId,
        typeof digest === "string" ? digest : undefined, kickoff);
      if (!kickoff) return {};
      if (deferKickoff && (kickoff.closureDeadline === undefined || recorded.issued !== "confirmed")) {
        deferKickoff();
        return {};
      }
      return recorded.issued === "confirmed"
        ? sentResult(await checkAgreementKickoff(context, envelopeId, { presence, ...meta })) : {};
    }
    case "resume_kickoff": {
      if (body.confirm !== true) throw new TenantError("invalid_request", "Confirm that you want to resume this agreement.", 400);
      const envelope = await requireTenantEnvelope(context.database, presence.workspace.id, envelopeId);
      const kickoff = await readAgreementKickoff(context.database, envelopeId);
      if (!kickoff) throw new TenantError("not_ready", "This agreement has no saved kickoff.", 409);
      if (kickoff.hold === "proof" || kickoff.hold === "deadline" || kickoff.hold === "rejected")
        throw new TenantError("conflict", "The saved kickoff cannot be resumed. Review the agreement's current status.", 409);
      if (envelope.status === "draft") {
        const issued = latestWrite(await readTenantWrites(context.database, envelopeId), "issued");
        if (issued?.settled !== "confirmed") {
          const digest = mainnet
            ? await recordedMainnetApproval(context.database, envelopeId, presence.workspace.id, presence.workspace.organizationId)
            : undefined;
          const recordWork = deferKickoff ? { ...context, settleDelaysMs: [] } : context;
          const recorded = await recordAgreement(recordWork, presence, envelopeId, digest, kickoff);
          if (recorded.issued !== "confirmed") {
            deferKickoff?.();
            return {};
          }
        }
      }
      return sentResult(await checkAgreementKickoff(context, envelopeId, { presence, closureAuthorized, ...meta }));
    }
    case "check": {
      // Return the current journal after reading Dual once per stage. Pending
      // actions can settle on the scheduled worker's longer polling window.
      const work = { ...context, settleDelaysMs: [] };
      await checkAgreement(work, presence, envelopeId, {
        submitHeld: body.submitHeld === true,
        ...(mainnet ? {revocationScope: "agreement"} : {}),
      });
      return sentResult(await checkAgreementKickoff(work, envelopeId));
    }
    case "send":
      return sentResult(await sendAgreement(context, presence, envelopeId, {
        confirm: body.confirm,
        expiresInDays: body.expiresInDays,
        closureDeadline: body.closureDeadline,
        closureWindow: body.closureWindow,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      }));
    case "approve":
    case "reject":
      // The owner's decision on the exact recorded agreement, minted once.
      await decideApproval(context, presence, envelopeId, {
        confirm: body.confirm,
        decision: body.action === "approve" ? "approved" : "rejected",
      });
      return body.action === "approve"
        ? sentResult(await checkAgreementKickoff(context, envelopeId, { presence, ...meta }))
        : {};
    case "correct":
    case "resume_correction":
      await correctRecipient(context, presence, envelopeId, body);
      await checkAgreement(context, presence, envelopeId, { revocationScope: "agreement" });
      return {};
    case "withdraw":
      // The owner's withdrawal of a sent agreement, minted once on Dual;
      // then its key is cleared and revoked the usual way once it is final.
      await withdrawAgreement(context, presence, envelopeId, {
        confirm: body.confirm,
      });
      await checkAgreement(context, presence, envelopeId, { revocationScope: "agreement" });
      return {};
    case "delete":
      await removeAgreement(context, presence, envelopeId);
      return { deleted: true };
    default:
      throw new TenantError("invalid_request", "Unknown action.", 400);
  }
}
