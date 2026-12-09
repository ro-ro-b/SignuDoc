import { z } from "zod";
import { ARCHIVE_MAX_REVISION } from "../dual-archive/proof.ts";
import { captureArchiveRecordEvidence } from "../dual-archive/evidence.ts";
import {
  agreementArchiveEncryptedCopy,
  agreementArchiveRecoveryExport,
  changeAgreementArchive,
  readAgreementArchive,
  type ArchiveView,
} from "../dual-archive/service.ts";
import {
  archiveStorageConfirmationSchema,
  MAX_ARCHIVE_STORAGE_OPERATORS,
} from "../dual-archive/storage-terms.ts";
import { delegationView, manageDelegation } from "../dual-tenant/delegation.ts";
import { requireTenantEnvelope } from "../dual-tenant/draft.ts";
import {
  controlInvitation,
  invitationControlView,
} from "../dual-tenant/link-controls.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { lookupTimerDelivery } from "../dual-tenant/reminder-timer-worker.ts";
import {
  manageReminderTimer,
  timedReminderView,
} from "../dual-tenant/timed-reminders.ts";
import {
  configured,
  draftReview,
  owner as provePaymentOwner,
  paymentStatus,
  recordPayment,
  setTerms,
} from "../payments/flow.ts";
import {
  archiveEvidenceChunk,
  byteRange,
  fileChunk,
} from "./workspace-files.ts";
import { currency, paymentForEnvelope } from "../payments/terms.ts";
import {
  agreementPage,
  asOwnerViewer,
  command,
  confirmed,
  digest,
  id,
  params,
  type WorkspaceRegistrar,
} from "./workspace-command.ts";

const read = "workspace:read",
  operate = "workspace:operate";
const target = { agreementId: id };
const position = z.number().int().min(1).max(10);
const sandbox = { sandboxPage: agreementPage };
const positiveTime = z.number().int().positive();

function archiveSummary(a: ArchiveView) {
  if (a.state === "available")
    return {
      state: a.state,
      workspaceEncryptionAvailable: !!a.ownerEncryption,
    };
  if (a.state === "pending")
    return { state: a.state, revision: a.revision, keyCustody: a.keyCustody };
  const { receipt } = a;
  return {
    state: a.state,
    keyCustody: a.keyCustody,
    filebaseRecovery: a.filebaseRecovery,
    storageOperators: a.storageOperators,
    revision: receipt.snapshot.revision,
    objectId: receipt.objectId,
    actionId: receipt.actionId,
    templateId: receipt.templateId,
    feeWei: receipt.feeWei,
    stateHash: receipt.stateHash,
    renewal: a.renewal,
  };
}

export function registerAgreementOperations(
  register: WorkspaceRegistrar,
  origin: string,
) {
  register(
    "get_invitation_controls",
    read,
    "Read eligible guest positions and the results of prior invitation resends and replacements. Signing links stay private.",
    params(target),
    ({ context, presence }, { agreementId }) =>
      invitationControlView(context, presence, agreementId),
  );
  register(
    "deliver_guest_invitation",
    operate,
    "Resend the existing invitation or replace it and invalidate the old link. Confirm the guest position. The provider delivers the invitation directly.",
    command({
      ...target,
      action: z.enum(["resend", "replace"]),
      position,
      confirm: confirmed,
    }),
    ({ context, presence }, { agreementId, ...input }) =>
      controlInvitation(context, presence, agreementId, input),
    { ...sandbox, destructive: true },
  );
  register(
    "get_reminder_delegation",
    read,
    "Read this agreement’s delegated reminder, eligible positions, grant status and Dual receipts.",
    params(target),
    (owner, { agreementId }) =>
      delegationView(owner.context, asOwnerViewer(owner), agreementId),
  );
  register(
    "grant_reminder_delegation",
    operate,
    "Grant one accepted workspace member the right to remind one eligible guest. The member must use their own account to exercise the delegation.",
    command({
      ...target,
      walletId: z.string().min(1).max(128),
      position,
      confirm: confirmed,
    }),
    async (
      { context, presence },
      { agreementId, walletId, position, requestId, confirm },
    ) => {
      await manageDelegation(context, presence, agreementId, {
        action: "grant",
        grantId: requestId,
        walletId,
        position,
        confirm,
      });
      return { agreementId, grantId: requestId };
    },
    sandbox,
  );
  register(
    "revoke_reminder_delegation",
    operate,
    "Revoke the named agreement reminder delegation, subject to its current Dual record.",
    command({ ...target, grantId: id, confirm: confirmed }),
    async ({ context, presence }, { agreementId, grantId, confirm }) => {
      await manageDelegation(context, presence, agreementId, {
        action: "revoke",
        grantId,
        confirm,
      });
      return { agreementId, grantId };
    },
    { ...sandbox, destructive: true },
  );
  register(
    "get_reminder_timers",
    read,
    "Read eligible recipients, exact review digests and existing reminder times in Unix seconds.",
    params(target),
    async (owner, { agreementId }) => {
      const view = await timedReminderView(
        owner.context,
        asOwnerViewer(owner),
        agreementId,
      );
      return {
        ...view,
        timers: view.timers.map(
          ({
            id,
            position,
            dueAt,
            expiresAt,
            state,
            revoked,
            canLookUp,
            grant,
            revocation,
          }) => ({
            id,
            position,
            dueAt,
            expiresAt,
            state,
            revoked,
            canLookUp,
            grant,
            revocation,
          }),
        ),
      };
    },
  );
  register(
    "schedule_agreement_reminder",
    operate,
    "Schedule a single reminder for the exact reviewed invitation turn. Supply the current target digest and Unix seconds for dueAt and expiresAt.",
    command({
      ...target,
      position,
      review: digest,
      dueAt: positiveTime,
      expiresAt: positiveTime,
      confirm: confirmed,
    }),
    async ({ context, presence }, { agreementId, requestId, ...input }) => {
      await manageReminderTimer(context, presence, agreementId, {
        ...input,
        id: requestId,
        action: "schedule",
      });
      return { agreementId, timerId: requestId };
    },
    sandbox,
  );
  register(
    "manage_agreement_reminder",
    operate,
    "Revoke or reconcile a specific existing reminder. Lookup asks the original provider for a delivery receipt.",
    command({
      ...target,
      timerId: id,
      action: z.enum(["revoke", "check", "lookup"]),
      confirm: confirmed,
    }),
    async (
      { context, presence },
      { agreementId, timerId, action, confirm },
    ) => {
      const body = { action, id: timerId, confirm };
      if (action === "lookup")
        await lookupTimerDelivery(context, presence, agreementId, body);
      else await manageReminderTimer(context, presence, agreementId, body);
      return { agreementId, timerId };
    },
    { ...sandbox, destructive: true },
  );

  register(
    "get_agreement_archive",
    read,
    "Check a completed agreement’s archive availability, verified receipt, revision and renewal requirements.",
    params(target),
    async (owner, { agreementId }) =>
      archiveSummary(
        await readAgreementArchive({ ...owner, envelopeId: agreementId }),
      ),
  );
  register(
    "archive_agreement",
    operate,
    "Create or reconcile the service-managed encrypted archive. If owner-held encryption is available the owner prepares it in their browser.",
    command({
      ...target,
      action: z.enum(["archive", "check"]),
      revision: z.number().int().min(0).max(ARCHIVE_MAX_REVISION),
      retainedUntil: positiveTime.optional(),
      confirm: confirmed,
    }),
    async (owner, { agreementId, action, revision, retainedUntil }) => {
      const source = { ...owner, envelopeId: agreementId };
      const view = await readAgreementArchive(source);
      if (view.state === "available" && view.ownerEncryption)
        return {
          state: "owner_encryption_required",
          reviewUrl: new URL(agreementPage({ agreementId }), origin).href,
        };
      return archiveSummary(
        await changeAgreementArchive(source, {
          action,
          revision,
          retainedUntil,
        }),
      );
    },
    sandbox,
  );
  register(
    "renew_agreement_archive",
    operate,
    "Renew the verified archive revision using the signed storage confirmations issued for its exact renewal target.",
    command({
      ...target,
      revision: z.number().int().min(1).max(ARCHIVE_MAX_REVISION),
      retainedUntil: positiveTime,
      storageConfirmations: z
        .array(archiveStorageConfirmationSchema)
        .min(2)
        .max(MAX_ARCHIVE_STORAGE_OPERATORS),
      confirm: confirmed,
    }),
    async (
      owner,
      { agreementId, revision, retainedUntil, storageConfirmations },
    ) =>
      archiveSummary(
        await changeAgreementArchive(
          { ...owner, envelopeId: agreementId },
          { action: "renew", revision, retainedUntil, storageConfirmations },
        ),
      ),
    sandbox,
  );
  register(
    "get_archive_recovery",
    read,
    "Verify the archive manifest is available and return receipt identifiers. The owner retrieves encrypted copies, evidence and recovery material in the authenticated workspace.",
    params(target),
    async (owner, { agreementId }) => {
      // Never open or return the legacy recovery key through the MCP.
      const { manifest } = await agreementArchiveRecoveryExport(
        { ...owner, envelopeId: agreementId },
        false,
      );
      if (!manifest)
        throw new TenantError(
          "not_ready",
          "The archive manifest is unavailable.",
          409,
        );
      return {
        agreementId,
        revision: manifest.receipt.snapshot.revision,
        objectId: manifest.receipt.objectId,
        actionId: manifest.receipt.actionId,
        ownerWorkspaceUrl: new URL(agreementPage({ agreementId }), origin).href,
      };
    },
  );
  register(
    "read_verified_archive_file",
    read,
    "Read verified archive evidence JSON or verified ciphertext from Dual or Filebase. For the evidence JSON, pass its first chunk's sha256 as expectedSha256 on each subsequent call within ten minutes. Recovery keys stay with their holder.",
    params({
      ...target,
      file: z.enum(["evidence", "encrypted", "filebase"]),
      ...byteRange,
      expectedSha256: digest.optional(),
    }),
    async (owner, { agreementId, file, offset, length, expectedSha256 }) => {
      const input = { ...owner, envelopeId: agreementId };
      if (file !== "evidence") {
        const bytes = await agreementArchiveEncryptedCopy(input, file);
        const chunk = fileChunk(bytes, offset, length);
        if (expectedSha256 && expectedSha256 !== chunk.sha256)
          throw new TenantError(
            "conflict",
            "The ciphertext differs from the selected file.",
            409,
          );
        return {
          agreementId,
          filename: "signudoc-archive-ciphertext.json",
          ...chunk,
        };
      }
      const { manifest } = await agreementArchiveRecoveryExport(input, false);
      if (!manifest)
        throw new TenantError(
          "not_ready",
          "The verified archive manifest is unavailable.",
          409,
        );
      const chunk = await archiveEvidenceChunk(
        owner.context.database,
        {
          workspaceId: owner.presence.workspace.id,
          envelopeId: agreementId,
          revision: manifest.receipt.snapshot.revision,
          actionId: manifest.receipt.actionId,
        },
        offset,
        length,
        expectedSha256,
        () =>
          captureArchiveRecordEvidence(manifest, owner.context.transport.fetch),
      );
      return {
        agreementId,
        filename: "signudoc-archive-evidence.json",
        ...chunk,
      };
    },
  );
  register(
    "get_agreement_payment",
    read,
    "Read the configured Sandbox payment terms, eligible payer and exact draft digest, or verify an existing payment receipt.",
    params(target),
    async ({ context, presence }, { agreementId }) => {
      const provider = configured();
      if (!provider || provider.binding.workspace !== presence.workspace.id)
        return { enabled: false };
      await provePaymentOwner(context, presence, provider);
      await requireTenantEnvelope(
        context.database,
        presence.workspace.id,
        agreementId,
      );
      const p = await paymentForEnvelope(context.database, agreementId);
      const draft = await draftReview(
        context.database,
        presence.workspace.id,
        agreementId,
      );
      return {
        enabled: true,
        draft,
        payment: p && {
          amount: p.amount,
          currency: p.currency,
          position: p.position,
          ...(await paymentStatus(context, context.database, p, provider)),
        },
      };
    },
  );
  register(
    "set_agreement_payment_terms",
    operate,
    "Confirm the payer, currency and minor-unit amount on the reviewed unrecorded Sandbox draft. Checkout remains a separate action by that payer.",
    command({
      ...target,
      amountMinor: z.number().int().min(100).max(99999999),
      currency,
      position,
      payerId: id,
      digest,
      confirm: confirmed,
    }),
    async (
      { context, presence },
      { agreementId, amountMinor, currency, position, payerId, digest },
    ) => {
      const provider = configured();
      if (!provider)
        throw new TenantError(
          "not_ready",
          "Sandbox payments are unavailable.",
          409,
        );
      await setTerms(
        context,
        presence,
        agreementId,
        amountMinor,
        currency,
        position,
        { digest, payerId },
        provider,
      );
      return { agreementId, saved: true };
    },
    sandbox,
  );
  register(
    "record_agreement_payment_receipt",
    operate,
    "Record a verified successful test payment for this agreement and read back the payment receipt. The payer completes checkout separately.",
    command({ ...target, confirm: confirmed }),
    async ({ context, presence }, { agreementId }) => {
      const provider = configured();
      if (!provider)
        throw new TenantError(
          "not_ready",
          "Sandbox payments are unavailable.",
          409,
        );
      return recordPayment(context, presence, agreementId, provider);
    },
    sandbox,
  );
}
