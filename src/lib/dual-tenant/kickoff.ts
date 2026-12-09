import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { readWorkspace } from "../dual-workspace/store.ts";
import type { SenderPresence } from "./authority.ts";
import { assertManifestUnchanged, readFacts } from "./agreement.ts";
import { reconcileApproval, requireApprovalForSend, tenantApprovalView } from "./approval.ts";
import { hasTenantWorkTime, withTenantWorkDeadline, type TenantContext } from "./context.ts";
import { requireTenantEnvelope } from "./draft.ts";
import {
  dispatchInvitation,
  drainParallelInvitations,
  INVITATION_LEASE_STALE_MS,
  isInvitationDue,
} from "./invitations.ts";
import {
  listPendingKickoffs,
  readAgreementKickoff,
  touchAgreementKickoff,
  updateAgreementKickoff,
  type AgreementKickoff,
} from "./kickoff-store.ts";
import { authorizedAgreementContext, recordedMainnetApproval } from "./mainnet-authority.ts";
import {
  configuredMainnetSingleAgreement,
  mainnetDeliveryEnabled,
  mainnetInvitationSenderConfigured,
  mainnetPilotOrganizationAllowed,
} from "./mainnet-review.ts";
import { TenantError, tenantRecordOf } from "./protocol.ts";
import { readIssuedNow, recheckStage, settleWithin } from "./record.ts";
import { sendAuthorizedAgreementKickoff, type TenantSendResult } from "./send.ts";
import {
  latestWrite,
  noteTenantReleaseProblem,
  readTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
  setTenantOnce,
  type TenantAgreement,
} from "./store.ts";

type KickoffOwner = {
  presence: SenderPresence;
  closureAuthorized?: boolean;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export async function checkAgreementKickoff(
  context: TenantContext,
  envelopeId: string,
  owner?: KickoffOwner,
): Promise<TenantSendResult | undefined> {
  if (!hasTenantWorkTime(context)) return;
  const kickoff = await readAgreementKickoff(context.database, envelopeId);
  if (!kickoff || (kickoff.hold && !owner)) return;
  const agreement = await readTenantAgreement(context.database, envelopeId);
  if (!agreement) return;
  const network = workspaceNetwork(context.transport.bases);
  const hold = (reason: Parameters<typeof updateAgreementKickoff>[2]) =>
    updateAgreementKickoff(context.database, envelopeId, reason, context.now());

  if (owner && owner.presence.workspace.id !== agreement.workspaceId) {
    throw new TenantError("not_found", "No such agreement.", 404);
  }
  if (kickoff.network !== network || kickoff.manifestSha256 !== agreement.manifestSha256 ||
      tenantRecordOf(agreement).version !== 2) {
    await hold("proof");
    return;
  }

  const workspace = await readWorkspace(context.database, agreement.workspaceId);
  if (workspace?.status !== "active" || workspace.organizationId !== agreement.organizationId ||
      workspace.walletId !== agreement.walletId ||
      workspace.walletAddress?.toLowerCase() !== agreement.ownerAddress.toLowerCase()) {
    await hold("proof");
    return;
  }
  if (network === "mainnet") {
    const scope = configuredMainnetSingleAgreement();
    const singleAgreementAllowed =
      scope?.envelopeId === envelopeId &&
      scope.organizationId === agreement.organizationId &&
      scope.reviewSha256 === (await recordedMainnetApproval(
        context.database,
        envelopeId,
        agreement.workspaceId,
        agreement.organizationId,
      ));
    if (
      !singleAgreementAllowed &&
      (!mainnetPilotOrganizationAllowed(agreement.organizationId) || !mainnetDeliveryEnabled())
    ) return;
    if (!(await mainnetInvitationSenderConfigured(singleAgreementAllowed))) return;
  }
  context = await authorizedAgreementContext(context, agreement);

  const envelope = await requireTenantEnvelope(context.database, agreement.workspaceId, envelopeId);
  if (envelope.status === "sent") {
    await recoverKickoffInvitations(context, agreement, kickoff);
    return;
  }
  if (envelope.status !== "draft") return;

  const issued = latestWrite(await readTenantWrites(context.database, envelopeId), "issued");
  if (issued?.settled !== "confirmed") {
    // Only the authenticated owner can dispatch issuance. A worker only settles
    // the already journalled request, including an unknown dispatch outcome.
    if (issued && issued.settled === null && issued.dispatch !== "rejected" && issued.dispatch !== "none") {
      if (owner && kickoff.hold === "issuance") await hold(null);
      const settlement = await settleWithin(context, agreement, "issued");
      if (settlement === "confirmed") {
        return checkAgreementKickoff(context, envelopeId, owner);
      }
      if (settlement === "not_applied") await hold("issuance");
      if (settlement === "mismatch") await hold("proof");
      return;
    }
    // A simultaneous first Start may still be making the template or key.
    // Keep its pending page stable until that window passes.
    if (issued?.dispatch === "rejected" || issued?.settled === "not_applied" ||
        kickoff.consentedAt + 120_000 <= context.now()) {
      await hold("issuance");
    }
    return;
  }

  await reconcileApproval(context, envelopeId);
  const approval = await tenantApprovalView(context.database, envelopeId, agreement);
  if (approval?.state === "rejected") {
    await hold("rejected");
    return;
  }
  if (approval && approval.state !== "approved") return;

  if (kickoff.closureDeadline !== undefined) {
    if (kickoff.closureDeadline <= Math.floor(context.now() / 1000)) {
      await hold("deadline");
      return;
    }
    if (!owner || (network === "mainnet" && !owner.closureAuthorized)) {
      await hold("closure");
      return;
    }
  }

  if (!hasTenantWorkTime(context)) return;
  try {
    const sent = await sendAuthorizedAgreementKickoff(context, agreement, kickoff, owner?.presence, {
      ipAddress: owner?.ipAddress,
      userAgent: owner?.userAgent,
    });
    return sent;
  } catch (error) {
    // A concurrent owner may already have started it. Its transactional
    // outbox decides the delivery outcome for both callers.
    const current = await requireTenantEnvelope(context.database, agreement.workspaceId, envelopeId);
    if (current.status !== "draft") return;
    if (error instanceof TenantError) {
      if (error.code === "authority_unavailable" || (!owner && error.code === "forbidden")) {
        await hold("authority");
        return;
      }
      if (error.code === "mismatch") {
        await hold("proof");
        return;
      }
      if (error.code === "not_ready" || error.code === "dual_unavailable" || error.code === "dual_uncertain") {
        await hold(kickoff.closureDeadline === undefined ? null : "closure");
        return;
      }
    }
    throw error;
  }
}

async function recoverKickoffInvitations(
  context: TenantContext,
  agreement: TenantAgreement,
  kickoff: AgreementKickoff,
): Promise<void> {
  const record = tenantRecordOf(agreement);
  const { database } = context;
  const envelopeId = agreement.envelopeId;
  if (kickoff.hold === "proof" || kickoff.startedAt === null) return;
  assertManifestUnchanged(agreement, await readFacts(database, envelopeId));
  await requireApprovalForSend(context, agreement);
  if (record.routing !== "ordered") {
    const deliveries = await drainParallelInvitations(context, agreement, {
      initialGroupOnly: true,
      stands: async (stage) => (await recheckStage(context, agreement, stage)).ok,
    });
    if (deliveries.some(({ outcome }) => outcome === "sent")) {
      await setTenantOnce(database, envelopeId, "sent_at", context.now(), context.now());
    }
    return;
  }

  const first = (await readTenantInvitations(database, envelopeId))[0];
  const issued = latestWrite(await readTenantWrites(database, envelopeId), "issued");
  if (first?.position !== 1 || first.routing !== "ordered" || first.predecessorStep !== "issued" ||
      first.predecessorActionId !== issued?.resultId ||
      (!isInvitationDue(first) && !(first.state === "leased" && first.leasedAt !== null &&
        first.leasedAt < context.now() - INVITATION_LEASE_STALE_MS)) ||
      !(await readIssuedNow(context, agreement)).ok) return;

  const outcome = await dispatchInvitation(context, envelopeId, 1, 1);
  if (outcome === "sent") {
    await setTenantOnce(database, envelopeId, "sent_at", context.now(), context.now());
    if (agreement.releaseProblem?.startsWith("guest 1's invitation")) {
      await noteTenantReleaseProblem(database, envelopeId, null, context.now());
    }
  }
}

/** Only saved kickoffs, and delivery recovery for their initial guest group. */
export async function runKickoffWorker(
  context: TenantContext,
  limit = 5,
  deadlineMs?: number,
): Promise<Array<{ envelope_id: string; problem?: string }>> {
  const work = withTenantWorkDeadline(context, deadlineMs);
  const results: Array<{ envelope_id: string; problem?: string }> = [];
  if (!hasTenantWorkTime(work)) return results;
  for (const envelopeId of await listPendingKickoffs(work.database, limit, work.now(), INVITATION_LEASE_STALE_MS)) {
    if (!hasTenantWorkTime(work)) break;
    try {
      await checkAgreementKickoff(work, envelopeId);
      results.push({ envelope_id: envelopeId });
    } catch (error) {
      results.push({ envelope_id: envelopeId, problem: error instanceof TenantError ? error.message : "unexpected error" });
    } finally {
      await touchAgreementKickoff(work.database, envelopeId, work.now());
    }
  }
  return results;
}
