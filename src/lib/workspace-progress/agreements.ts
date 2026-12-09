import type { AgreementKickoffView } from "../dual-tenant/kickoff-store.ts";
import type { TenantApprovalView } from "../dual-tenant/approval.ts";
import type { TenantEnvelopeRow } from "../dual-tenant/draft.ts";
import { INVITATION_LEASE_STALE_MS } from "../dual-tenant/invitations.ts";
import {
  ACTION_ID_PATTERN,
  BUSINESS_REF_PATTERN,
  DUAL_ID_PATTERN,
  HEX64_PATTERN,
  TenantError,
  tenantRecordOf,
  type AnyTenantStage,
  type TenantRecordShape,
} from "../dual-tenant/protocol.ts";
import {
  isTenantV2Snapshot,
  asTenantSnapshot,
} from "../dual-tenant/snapshot.ts";
import {
  latestWrite,
  stageHold,
  type TenantInvitationState,
  type TenantWrite,
} from "../dual-tenant/store.ts";
import { isEnvelopeExpired } from "../envelope-deadline.ts";
import type {
  ProgressRecord,
  ProgressRef,
  ProgressResult,
  ProgressStep,
} from "./types.ts";

type Envelope = Pick<
  TenantEnvelopeRow,
  | "id"
  | "title"
  | "status"
  | "sentAt"
  | "expiresAt"
  | "completedAt"
  | "signedPdfKey"
  | "signedPdfSha256"
>;

export type AgreementJournal = Parameters<typeof tenantRecordOf>[0] & {
  businessRef: string;
  organizationId: string;
  objectId: string | null;
  manifest: Buffer;
  manifestSha256: string;
  sourceSha256: string;
  released: boolean;
  releaseProblem: string | null;
};

export type ProgressGuest = {
  status: string;
  signedAt: number | null;
  invitation: TenantInvitationState | null;
  leasedAt: number | null;
};

export type AgreementLifecycle = {
  withdrawalState: "intent" | "not_applied" | "open" | "withdrawn" | null;
  correctionPending: boolean;
  withdrawalObjectId: string | null;
  withdrawalActionId: string | null;
  withdrawalAgreementId: string | null;
  withdrawalDecision: string | null;
  closurePolicy: boolean;
  closureKind: "declined" | "expired" | null;
  closureConfirmed: boolean;
  closureChecking: boolean;
  closureObjectId: string | null;
  closureActionId: string | null;
  closureAgreementId: string | null;
  closureDecision: string | null;
  batchState:
    "draft_ready" | "record_pending" | "issued" | "send_intent" | "held" | null;
};

type Input = {
  envelope: Envelope;
  agreement: AgreementJournal | null;
  writes: readonly TenantWrite[];
  guests: readonly ProgressGuest[];
  lifecycle: AgreementLifecycle | undefined;
  approval: TenantApprovalView;
  kickoff?: Pick<
    AgreementKickoffView,
    "state" | "requiresOwnerClosure" | "problem"
  >;
  network: ProgressResult["network"];
  role: "owner" | "member";
  now: number;
};

type Status = Pick<ProgressRecord, "stage" | "next"> & {
  step: string;
  description: string;
  attention?: boolean;
};

function shapeOf(agreement: AgreementJournal | null) {
  if (!agreement) return null;
  try {
    return tenantRecordOf(agreement);
  } catch (error) {
    if (error instanceof TenantError) return null;
    throw error;
  }
}

/** The exact run of locally kept Dual readbacks, stopping at the first gap. */
export function confirmedAgreementStages(
  agreement: AgreementJournal,
  writes: readonly TenantWrite[],
  shape = shapeOf(agreement),
): Map<AnyTenantStage, TenantWrite> {
  const confirmed = new Map<AnyTenantStage, TenantWrite>();
  if (
    !shape ||
    !agreement.objectId ||
    !DUAL_ID_PATTERN.test(agreement.objectId)
  )
    return confirmed;

  for (const stage of shape.stages) {
    const write = latestWrite(writes, stage);
    const snapshot =
      shape.version === 2
        ? isTenantV2Snapshot(write?.snapshot)
          ? write.snapshot
          : null
        : asTenantSnapshot(write?.snapshot);
    if (
      write?.settled !== "confirmed" ||
      !write.resultId ||
      !ACTION_ID_PATTERN.test(write.resultId) ||
      (stage === "issued"
        ? write.objectId !== agreement.objectId
        : write.objectId && write.objectId !== agreement.objectId) ||
      snapshot?.stage !== stage ||
      snapshot.business_ref !== agreement.businessRef ||
      snapshot.organization_id !== agreement.organizationId ||
      snapshot.manifest_sha256 !== agreement.manifestSha256 ||
      snapshot.source_sha256 !== agreement.sourceSha256 ||
      (write.facts?.action_id != null &&
        write.facts.action_id !== write.resultId)
    )
      break;
    confirmed.set(stage, write);
  }
  return confirmed;
}

const step = (
  id: string,
  title: string,
  state: ProgressStep["state"],
  description: string,
  refs: ProgressRef[] = [],
): ProgressStep => ({ id, title, state, description, refs });

function nativeRefs(
  label: string,
  object: string | null,
  action: string | null,
): ProgressRef[] {
  return object &&
    DUAL_ID_PATTERN.test(object) &&
    action &&
    ACTION_ID_PATTERN.test(action)
    ? [
        { kind: "object", label: `${label} object`, value: object },
        { kind: "action", label: `${label} action`, value: action },
      ]
    : [];
}

function ownerNext(
  input: Input,
  owner: string,
  member: string,
): NonNullable<ProgressRecord["next"]> {
  return input.role === "owner"
    ? { who: "workspace", label: owner }
    : { who: "others", label: member };
}

function approvalStatus(input: Input): Status | null {
  const { approval } = input;
  if (!approval) return null;
  switch (approval.state) {
    case "rejected":
      return {
        stage: "Approval declined",
        next: null,
        step: "approval",
        description:
          "The decision to decline this agreement was confirmed on Dual.",
        attention: true,
      };
    case "unavailable":
      return {
        stage: "Approval held",
        next: ownerNext(
          input,
          "Review the approval record",
          "Workspace owner to review the approval record",
        ),
        step: "approval",
        description:
          "The saved approval record could not be matched to the agreement.",
        attention: true,
      };
    case "awaiting-decision":
      return {
        stage: "Awaiting approval",
        next: approval.canDecide
          ? { who: "workspace", label: "Review and decide the approval" }
          : { who: "others", label: "Waiting for the assigned approver" },
        step: "approval",
        description:
          "The assigned approver must decide before invitations can be sent.",
      };
    case "pending":
      return {
        stage: "Approval pending on Dual",
        next: approval.canCheck
          ? { who: "workspace", label: "Check the saved decision on Dual" }
          : approval.approver
            ? {
                who: "others",
                label: "Assigned approver to check the saved decision",
              }
            : ownerNext(
                input,
                "Check the saved decision on Dual",
                "Workspace owner to check the saved decision",
              ),
        step: "approval",
        description: "A saved decision is awaiting exact Dual readback.",
      };
    default:
      return null;
  }
}

function terminalStatus(
  input: Input,
  closureRefs: ProgressRef[],
  withdrawalRefs: ProgressRef[],
): Status | null {
  const { envelope, lifecycle, now } = input;
  if (envelope.status === "voided") {
    return withdrawalRefs.length
      ? {
          stage: "Withdrawn",
          next: null,
          step: "terminal",
          description: "Dual confirmed the withdrawal. Signing has ended.",
        }
      : {
          stage: "Voided",
          next: null,
          step: "terminal",
          description: "This agreement was voided. Signing has ended.",
        };
  }
  if (lifecycle?.withdrawalState === "intent" || lifecycle?.correctionPending) {
    return {
      stage: "Withdrawal pending",
      next: ownerNext(
        input,
        "Check the saved withdrawal on Dual",
        "Workspace owner to check the saved withdrawal",
      ),
      step: "terminal",
      description: "Signing is paused while the withdrawal is reconciled.",
    };
  }
  const declined =
    lifecycle?.closureKind === "declined" || envelope.status === "declined";
  const expired =
    lifecycle?.closureKind === "expired" ||
    isEnvelopeExpired(envelope, Math.floor(now / 1000));
  if (!declined && !expired) return null;
  const description = declined
    ? "A guest declined. Signing has ended."
    : "The signing deadline passed.";
  if (closureRefs.length)
    return {
      stage: "Closed",
      next: null,
      step: "terminal",
      description: `${description} Dual confirmed the closure attestation.`,
    };
  const next = lifecycle?.closureChecking
    ? ownerNext(
        input,
        "Check the saved closure on Dual",
        "Workspace owner to check the saved closure",
      )
    : lifecycle?.closureKind
      ? ownerNext(
          input,
          "Review and attest closure on Dual",
          "Workspace owner to review and attest closure",
        )
      : lifecycle?.closurePolicy
        ? ({ who: "system", label: "Save the closure details" } as const)
        : null;
  return {
    stage: declined ? "Declined" : "Expired",
    next,
    step: "terminal",
    description,
  };
}

function draftStatus(input: Input, issued: boolean): Status {
  const { agreement, lifecycle, network, writes } = input;
  const draftStep = issued ? "send" : agreement ? "issued" : "draft";
  if (
    lifecycle?.batchState === "held" ||
    lifecycle?.batchState === "send_intent"
  ) {
    return {
      stage: "Bulk send held",
      next: ownerNext(
        input,
        "Review the saved bulk send",
        "Workspace owner to review the saved bulk send",
      ),
      step: draftStep,
      description: "Review the saved batch before continuing this agreement.",
      attention: true,
    };
  }
  const issuedWrite = latestWrite(writes, "issued");
  if (!issued && issuedWrite?.settled === "confirmed") {
    return {
      stage: "Agreement evidence held",
      next: ownerNext(
        input,
        "Review the saved issuance",
        "Workspace owner to review the saved issuance",
      ),
      step: "issued",
      description: "The saved issuance could not be matched to the agreement.",
      attention: true,
    };
  }
  if (issued) {
    const approval = approvalStatus(input);
    if (approval) return approval;
  }
  const kickoff = input.kickoff;
  if (kickoff?.state === "needs_owner") {
    return {
      stage: "Kickoff needs review",
      next: ownerNext(
        input,
        kickoff.requiresOwnerClosure
          ? "Review the closure policy"
          : "Review the saved kickoff",
        "Workspace owner to review the saved kickoff",
      ),
      step: issued ? "send" : "issued",
      description:
        kickoff.problem ??
        "The workspace owner must review the saved kickoff before invitations can go out.",
      attention: true,
    };
  }
  if (kickoff?.state === "pending") {
    return issued
      ? {
          stage: "Preparing invitations",
          next: { who: "system", label: "Invite the first eligible guests" },
          step: "send",
          description:
            "Dual confirmed the agreement. SignuDoc will invite the first eligible guests using the saved signing settings.",
        }
      : {
          stage: "Recording on Dual",
          next: { who: "system", label: "Confirm the agreement on Dual" },
          step: "issued",
          description:
            "SignuDoc is checking the issued record before sending invitations.",
        };
  }
  if (!issued && issuedWrite) {
    if (
      issuedWrite.settled !== "not_applied" &&
      (issuedWrite.dispatch === "accepted" ||
        issuedWrite.dispatch === "uncertain" ||
        issuedWrite.dispatch === "intent")
    ) {
      return {
        stage: "Recording on Dual",
        next: ownerNext(
          input,
          "Check the saved issuance on Dual",
          "Workspace owner to check the saved issuance",
        ),
        step: "issued",
        description: "The saved issuance is awaiting Dual readback.",
      };
    }
  }
  if (
    lifecycle?.batchState === "record_pending" ||
    lifecycle?.batchState === "draft_ready" ||
    lifecycle?.batchState === "issued"
  ) {
    return {
      stage: "Bulk send queued",
      next: ownerNext(
        input,
        "Continue the bulk send",
        "Workspace owner to continue the bulk send",
      ),
      step: draftStep,
      description:
        "This agreement is saved in a bulk-send batch awaiting the next batch step.",
    };
  }
  if (issued) {
    return {
      stage: "Ready to send",
      next: ownerNext(
        input,
        "Send invitations",
        "Workspace owner to send invitations",
      ),
      step: "send",
      description: "Dual confirmed issuance. Invitations have yet to be sent.",
    };
  }
  return {
    stage: "Draft",
    next: ownerNext(
      input,
      network === "mainnet"
        ? "Review Mainnet fees"
        : agreement
          ? "Resume setup on Dual"
          : "Start agreement on Dual",
      "Workspace owner to start the agreement",
    ),
    step: draftStep,
    description: agreement
      ? "Agreement setup has started. Dual registration is still pending."
      : "The draft is saved. Registration on Dual has not started.",
  };
}

function signingStatus(
  input: Input,
  shape: TenantRecordShape | null,
  confirmed: ReadonlyMap<AnyTenantStage, TenantWrite>,
  sealed: boolean,
): Status {
  const { agreement, envelope, guests, now, writes } = input;
  const step = envelope.status === "completed" ? "completed" : "signatures";
  const stage = shape?.stages.find((stage) => !confirmed.has(stage));
  const completionHeld =
    envelope.status === "completed" &&
    !agreement?.released &&
    agreement?.releaseProblem?.startsWith("completed not released:");
  const write = stage && latestWrite(writes, stage);
  const hold = stage && stage !== "issued" && stageHold(writes, stage);
  if (hold) {
    return {
      stage: "Held on Dual",
      next:
        hold.by === "key"
          ? ownerNext(
              input,
              "Check the held stage on Dual",
              "Workspace owner to check the held stage",
            )
          : ownerNext(
              input,
              "Investigate the held stage",
              "Workspace owner to investigate the held stage",
            ),
      step,
      description: "Dual refused a saved stage and it needs attention.",
      attention: true,
    };
  }
  if (
    completionHeld ||
    (write &&
      (write.settled === "confirmed" ||
        (write.settled !== "not_applied" &&
          write.lastProblem &&
          !/^not settled yet/.test(write.lastProblem))))
  ) {
    return {
      stage: "Dual confirmation held",
      next: ownerNext(
        input,
        "Review the saved Dual stage",
        "Workspace owner to review the saved Dual stage",
      ),
      step,
      description:
        "The saved stage needs an exact Dual check before it can advance.",
      attention: true,
    };
  }
  if (envelope.status === "completed") {
    if (!agreement || (confirmed.has("completed") && agreement.released)) {
      return {
        stage: sealed || envelope.signedPdfKey ? "Signed and sealed" : "Signed",
        next: null,
        step,
        description: sealed
          ? "The final sealed PDF’s digest is available."
          : "The final PDF digest is unavailable in the saved record.",
      };
    }
    return {
      stage: "Signed, awaiting Dual",
      next: {
        who: "system",
        label: confirmed.has("completed")
          ? "Release the finished agreement"
          : "Confirm completion on Dual",
      },
      step,
      description:
        "The agreement is signed and its Dual completion or release is still pending.",
    };
  }
  const remaining = guests.filter(
    (guest) => guest.status !== "signed" && guest.signedAt == null,
  );
  const invitationUnconfirmed = remaining.some(
    ({ invitation, leasedAt }) =>
      invitation === "unknown" ||
      (invitation === "leased" &&
        (leasedAt ?? 0) < now - INVITATION_LEASE_STALE_MS),
  );
  if (invitationUnconfirmed) {
    return {
      stage: "Invitation delivery unconfirmed",
      next: ownerNext(
        input,
        "Review invitation delivery",
        "Workspace owner to review invitation delivery",
      ),
      step,
      description: "An invitation attempt has no confirmed delivery outcome.",
      attention: true,
    };
  }
  if (
    remaining.some(
      ({ invitation }) =>
        invitation === "pending" ||
        invitation === "failed" ||
        invitation === "leased",
    )
  ) {
    return {
      stage: "Invitation queued",
      next: { who: "system", label: "Send the queued invitation" },
      step,
      description: "An invitation is queued for delivery.",
    };
  }
  if (remaining.some(({ status }) => status === "notified")) {
    return {
      stage: "Out for signature",
      next: { who: "others", label: "Waiting for invited guests to sign" },
      step,
      description: "At least one invited guest has an active signing turn.",
    };
  }
  return {
    stage: "Out for signature",
    next: {
      who: "system",
      label: remaining.length
        ? "Advance the next signing turn"
        : "Confirm signatures and finish the agreement",
    },
    step,
    description: remaining.length
      ? "The next guest’s signing turn is pending."
      : "The saved signatures are being completed.",
  };
}

export function agreementProgressOf(input: Input): ProgressRecord {
  const { agreement, approval, envelope, guests, lifecycle, writes } = input;
  const shape = shapeOf(agreement);
  const confirmed = agreement
    ? confirmedAgreementStages(agreement, writes, shape)
    : new Map<AnyTenantStage, TenantWrite>();
  const issuance = confirmed.get("issued");
  const completion = confirmed.get("completed");
  const savedHash =
    envelope.status === "completed" &&
    envelope.completedAt !== null &&
    envelope.signedPdfKey &&
    envelope.signedPdfSha256 &&
    HEX64_PATTERN.test(envelope.signedPdfSha256)
      ? envelope.signedPdfSha256
      : null;
  const conflictingHash = Boolean(
    savedHash && completion && savedHash !== completion.snapshot?.final_sha256,
  );
  const sealedHash = conflictingHash ? null : savedHash;
  const sealedRefs: ProgressRef[] = sealedHash
    ? [{ kind: "hash", label: "Sealed PDF SHA-256", value: sealedHash }]
    : [];
  const issuedRefs = issuance
    ? nativeRefs("Agreement", agreement?.objectId ?? null, issuance.resultId)
    : [];
  const completedRefs: ProgressRef[] =
    completion && !conflictingHash
      ? [
          {
            kind: "action",
            label: "Completion action",
            value: completion.resultId!,
          },
        ]
      : [];
  const withdrawalRefs =
    issuance &&
    envelope.status === "voided" &&
    lifecycle?.withdrawalState === "withdrawn" &&
    lifecycle.withdrawalAgreementId === agreement?.objectId &&
    lifecycle.withdrawalDecision === "withdrawn"
      ? nativeRefs(
          "Withdrawal",
          lifecycle.withdrawalObjectId,
          lifecycle.withdrawalActionId,
        )
      : [];
  const closureRefs =
    issuance &&
    lifecycle?.closureConfirmed &&
    lifecycle.closureKind &&
    lifecycle.closureAgreementId === agreement?.objectId &&
    lifecycle.closureDecision === lifecycle.closureKind
      ? nativeRefs(
          "Closure",
          lifecycle.closureObjectId,
          lifecycle.closureActionId,
        )
      : [];

  let status = terminalStatus(input, closureRefs, withdrawalRefs);
  if (!status) {
    if (conflictingHash || (agreement && !shape)) {
      status = {
        stage: "Agreement evidence held",
        next: ownerNext(
          input,
          "Review the saved agreement evidence",
          "Workspace owner to review the saved evidence",
        ),
        step: envelope.status === "completed" ? "completed" : "issued",
        description:
          "The saved evidence could not be matched to the agreement.",
        attention: true,
      };
    } else if (envelope.status === "draft") {
      status = draftStatus(input, Boolean(issuance));
    } else {
      status = signingStatus(input, shape, confirmed, Boolean(sealedHash));
    }
  }

  const refs: ProgressRef[] = [
    ...(agreement && BUSINESS_REF_PATTERN.test(agreement.businessRef)
      ? [
          {
            kind: "id",
            label: "Agreement reference",
            value: agreement.businessRef,
          } as const,
        ]
      : []),
    ...issuedRefs,
    ...sealedRefs,
    ...completedRefs,
    ...withdrawalRefs,
    ...closureRefs,
  ];
  const progress = (id: string, done: boolean): ProgressStep["state"] => {
    if (status.step === id && status.attention) return "attention";
    if (done) return "complete";
    return status.step === id && status.next ? "current" : "pending";
  };
  const description = (id: string, fallback: string) =>
    status.step === id ? status.description : fallback;
  const signedCount = guests.filter(
    ({ status, signedAt }) => status === "signed" || signedAt != null,
  ).length;
  const wasSent =
    envelope.sentAt !== null ||
    envelope.status === "sent" ||
    envelope.status === "completed";
  const steps = [
    step(
      "draft",
      status.step === "draft" ? "Draft" : "Draft saved",
      progress("draft", status.step !== "draft"),
      description("draft", "The draft is saved in the workspace."),
    ),
    step(
      "issued",
      issuance
        ? "Recorded on Dual"
        : status.stage === "Recording on Dual"
          ? "Awaiting Dual confirmation"
          : "Record on Dual",
      progress("issued", Boolean(issuance)),
      description(
        "issued",
        issuance
          ? "Dual confirmed the issued agreement."
          : agreement
            ? "Registration is waiting for confirmation from Dual."
            : "Starting the agreement records it on Dual.",
      ),
      issuedRefs,
    ),
    ...(approval && approval.state !== "awaiting-issuance"
      ? [
          step(
            "approval",
            "Approval",
            progress("approval", approval.state === "approved"),
            description(
              "approval",
              approval.state === "approved"
                ? "Dual confirmed the approval."
                : "The agreement has an approval requirement.",
            ),
          ),
        ]
      : []),
    step(
      "send",
      wasSent ? "Sent for signature" : "Send invitations",
      progress("send", wasSent),
      description(
        "send",
        wasSent
          ? "The agreement was sent for signature."
          : "The agreement has yet to be sent.",
      ),
    ),
    step(
      "signatures",
      "Guest signatures",
      progress(
        "signatures",
        guests.length > 0 && signedCount === guests.length,
      ),
      description(
        "signatures",
        !guests.length
          ? "Guest signature counts are unavailable."
          : `${signedCount} of ${guests.length} guests signed.`,
      ),
      [...confirmed].flatMap(([key, write]) => {
        const position =
          shape?.stages.findIndex((stage) => stage === key) ?? -1;
        return key !== "issued" && key !== "completed" && write.resultId
          ? [
              {
                kind: "action",
                label: `Guest ${position} signature action`,
                value: write.resultId,
              },
            ]
          : [];
      }),
    ),
    step(
      "completed",
      "Final sealed PDF",
      progress(
        "completed",
        status.stage === "Signed and sealed" || status.stage === "Signed",
      ),
      description(
        "completed",
        sealedHash
          ? "The workspace recorded the exact digest of the final sealed PDF."
          : "The final sealed PDF digest is unavailable.",
      ),
      [...sealedRefs, ...completedRefs],
    ),
    ...(status.step === "terminal"
      ? [
          step(
            "terminal",
            status.stage,
            progress("terminal", status.next === null),
            status.description,
            [...withdrawalRefs, ...closureRefs],
          ),
        ]
      : []),
  ];
  return {
    id: envelope.id,
    kind: "agreement",
    title: envelope.title,
    stage: status.stage,
    next: status.next,
    href: `/workspace/agreements/${encodeURIComponent(envelope.id)}`,
    refs,
    steps,
    agreementHashes: sealedHash ? [sealedHash] : [],
  };
}
