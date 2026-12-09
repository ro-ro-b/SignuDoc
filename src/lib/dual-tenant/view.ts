import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { completionMailView } from "./completion-mail.ts";
import {
  readWorkspaceQuoteHistory,
  type WorkspaceQuoteHistory,
} from "../dual-contracts/quote-history.ts";
import type { TenantContext } from "./context.ts";
import { closureView, settleClosure } from "./termination.ts";
import type { WorkspaceDocumentPackage } from "./package-proof.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import type { DbExecutor } from "../db/connection.ts";
import { describeSigningProvider } from "../services/signing-providers.ts";
import { tenantCorrectionView, type TenantCorrectionView } from "./correction.ts";
import { isEnvelopeExpired } from "../envelope-deadline.ts";
import {
  listTenantEnvelopes,
  listTenantParties,
  readTenantEnvelopeRouting,
  requireTenantEnvelope,
  type TenantEnvelopeRow,
  type TenantParty,
} from "./draft.ts";
import {
  tenantApprovalView,
  type ApprovalViewer,
  type TenantApprovalView,
} from "./approval.ts";
import { readAgreementKickoffView, type AgreementKickoffView } from "./kickoff-store.ts";
import { INVITATION_LEASE_STALE_MS } from "./invitations.ts";
import {
  describeRefusal,
  positionOfStage,
  TENANT_GUEST_SLOTS,
  TenantError,
  tenantRecordOf,
  type AnyTenantStage,
  type TenantRecordShape,
  type TenantRouting,
} from "./protocol.ts";
import {
  latestWrite,
  listWorkspaceAgreements,
  readOwnTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
  readWorkspaceTenantWrites,
  refusalOf,
  stageHold,
  tenantTablesExist,
  tenantV2TablesExist,
  type TenantAgreement,
  type TenantInvitation,
  type TenantWrite,
} from "./store.ts";
import {
  tenantWithdrawalView,
  type TenantWithdrawalView,
} from "./withdrawal.ts";

// The sender's pages read the workspace's agreement records, signing stages
// and private quote PDFs. Credentials and storage keys stay on the server.

/**
 * "sending" and "settling" wait on Dual and move on by themselves.
 * "action_needed" waits on the owner: Dual refused the agreement's key, and
 * only their own Check now submits the stage. "problem" waits on someone
 * finding out why.
 */
export type StageState =
  | "action_needed"
  | "confirmed"
  | "not_started"
  | "problem"
  | "sending"
  | "settling";

export type TenantStageView = {
  actionId: string | null;
  attempts: number;
  confirmedAt: number | null;
  /** Held after a definite refusal of the agreement's key, or of the owner's own session. */
  held: "key" | "owner" | null;
  label: string;
  nonce: number | null;
  problem: string | null;
  /** issued, first_signed, second_signed, completed; or (record version 2) signed_1 … signed_N. */
  stage: AnyTenantStage;
  state: StageState;
};

/**
 * Record version 2: where a guest's invitation stands. "sending": being sent
 * right now; "failed": not sent yet (it never reached the mail provider) and
 * tried again shortly; "unknown": the mail provider did not confirm it, so
 * it may not have reached them, and it is not sent again by itself.
 */
export type TenantInvitationView = {
  problem: string | null;
  sentAt: number | null;
  state: "failed" | "pending" | "sending" | "sent" | "unknown";
};

export type TenantAgreementView = {
  quoteHistory?: WorkspaceQuoteHistory;
  kickoff?: AgreementKickoffView;
  /**
   * Null unless drafted from a template that needs approval, by its owner or
   * by the member it names (approver, with canDecide for the viewer).
   * "approved" and "rejected" only from a decision read back exactly on Dual.
   */
  approval: TenantApprovalView;
  envelope: {
    certificateSigning?: boolean;
    certificateProviderName?: string;
    documentPackage?: WorkspaceDocumentPackage;
    sourceSha256?: string;
    completedAt: number | null;
    createdAt: number;
    expired: boolean;
    expiresAt: number | null;
    filename: string;
    id: string;
    pageCount: number;
    /** 1: two guests, as before. 2: 1 to 10 guests (owner-update-v2). */
    recordVersion: number;
    /**
     * How the draft invites its guests: "ordered" (in role order, each once
     * Dual confirms the signature before theirs) or "parallel" (all at Send,
     * in any order). Absent from older servers, which mean "ordered".
     */
    routing: TenantRouting;
    sentAt: number | null;
    sizeBytes: number;
    status: TenantEnvelopeRow["status"];
    title: string;
  };
  guests: Array<{
    email: string;
    /** An owner viewing an unrecorded draft can see which guests have a Signature field. */
    hasSignatureField?: boolean;
    /** Record version 2: their invitation, once their turn was given. */
    invitation?: TenantInvitationView | null;
    name: string;
    /** 1-based, in signing order. */
    position: number;
    signedAt: number | null;
    /** Record version 1 only. */
    slot?: (typeof TENANT_GUEST_SLOTS)[number];
    status: string;
  }>;
  next: { detail: string; step: string };
  record: null | {
    authority: {
      expiresAt: number | null;
      keyId: string | null;
      state: "cleared" | "live" | "none" | "revoked";
    };
    businessRef: string;
    objectId: string | null;
    organizationId: string;
    owner: string;
    /** True when this completed agreement's proof opening is holder-only. */
    privateReceipt: boolean;
    policy: string;
    published: boolean;
    /** 1: two guests, as before. 2: 1 to 10 guests (owner-update-v2). */
    recordVersion: number;
    released: { completion: boolean; emails: boolean; second: boolean };
    completionMail?: {
      historical: boolean;
      historicalReceipts: number;
      recipients: Awaited<ReturnType<typeof completionMailView>>;
    };
    closure?: Awaited<ReturnType<typeof closureView>>;
    releaseProblem: string | null;
    /** As frozen when it was recorded on Dual; "ordered" when this version cannot say. */
    routing: TenantRouting;
    /** How many guests sign. */
    signerCount: number;
    stages: TenantStageView[];
    templateId: string | null;
    templateSha256: string | null;
    verifyPath: string;
  };
  /**
   * The owner's withdrawal of a sent agreement (withdrawal.ts): null when
   * there is none and none can be made; "withdrawn" only from a withdrawal
   * read back exactly on Dual, with the agreement voided.
   */
  withdrawal: TenantWithdrawalView;
  correction: TenantCorrectionView;
};

/** Envelope times are Unix seconds in the database. */
const toMs = (seconds: number | string | null): number | null =>
  seconds === null ? null : Number(seconds) * 1000;

const STAGE_LABELS: Record<string, string> = {
  completed: "Completion: the sealed PDF's SHA-256",
  first_signed: "The first guest's signature",
  issued: "Issued: the document and the agreement",
  second_signed: "The second guest's signature",
};

function stageLabel(stage: AnyTenantStage, signerCount: number): string {
  const position = positionOfStage(stage);

  return position === null
    ? (STAGE_LABELS[stage] ?? stage)
    : `The signature of guest ${String(position)} of ${String(signerCount)}`;
}

function stageView(
  writes: TenantWrite[],
  stage: AnyTenantStage,
  signerCount = 2,
): TenantStageView {
  const write = latestWrite(writes, stage);
  const attempts = writes.filter((candidate) => candidate.step === stage).length;
  // The mint is the sender's own button; holds are for the later stages.
  const hold = stage === "issued" ? null : stageHold(writes, stage);
  const refusal = write ? refusalOf(write) : null;
  let state: StageState = "not_started";

  if (write) {
    if (write.settled === "confirmed") {
      state = "confirmed";
    } else if (hold) {
      state = hold.by === "key" ? "action_needed" : "problem";
    } else if (stage !== "issued" && write.settled === "not_applied") {
      // Dual was busy, or reading proved it never ran: the worker makes a
      // new attempt by itself.
      state = "sending";
    } else if (write.settled === "not_applied" || write.dispatch === "rejected") {
      state = "problem";
    } else if (write.dispatch === "none" || write.dispatch === "intent") {
      state = "sending";
    } else {
      state = write.lastProblem && !/^not settled yet/.test(write.lastProblem)
        ? "problem"
        : "settling";
    }
  }

  return {
    actionId: write?.resultId ?? null,
    attempts,
    confirmedAt: write?.confirmedAt ?? null,
    held: hold?.by ?? null,
    label: stageLabel(stage, signerCount),
    nonce: write?.nonce ?? null,
    problem: hold
      ? describeRefusal(hold.refusal, hold.write.credential)
      : refusal && write
        ? describeRefusal(refusal, write.credential)
        : (write?.lastProblem ?? null),
    stage,
    state,
  };
}

/** A guest's invitation as the sender's page shows it. */
function invitationView(
  invitation: TenantInvitation,
  now: number,
): TenantInvitationView {
  // A lease whose run stopped before it recorded the provider's answer.
  const stale =
    invitation.state === "leased" &&
    (invitation.leasedAt ?? 0) < now - INVITATION_LEASE_STALE_MS;

  return {
    problem:
      invitation.state === "sent"
        ? null
        : stale
          ? "The run sending this invitation stopped before it recorded what the mail provider answered. Whether it was delivered is not known; it is not sent again by itself."
          : invitation.lastProblem,
    sentAt: invitation.sentAt,
    state:
      invitation.state === "leased"
        ? stale
          ? "unknown"
          : "sending"
        : invitation.state,
  };
}

/** What the page says about the invitation of the guest a stage waits for. */
function deliveryNote(invitation: TenantInvitationView | undefined): string {
  switch (invitation?.state) {
    case "failed":
      return " Their invitation has not gone out yet (it never reached the mail provider); it is tried again shortly.";
    case "unknown":
      return " The mail provider did not confirm their invitation, so it may not have reached them. It is not sent again by itself; the link it carries stays valid until the deadline.";
    case "pending":
    case "sending":
      return " Their invitation is being sent.";
    default:
      return "";
  }
}

/**
 * Parallel: what the page says about every guest still to sign whose
 * invitation is not confirmed as sent, each on their own.
 */
function parallelDeliveryNotes(
  guests: readonly TenantParty[],
  invitations: ReadonlyMap<number, TenantInvitationView>,
): string {
  return guests
    .map((guest, index) => {
      const position = index + 1;

      if (guest.status === "signed" || guest.status === "declined") {
        return "";
      }

      switch (invitations.get(position)?.state) {
        case "failed":
          return ` Guest ${String(position)}'s invitation has not gone out yet (it never reached the mail provider); it is tried again shortly.`;
        case "unknown":
          return ` The mail provider did not confirm guest ${String(position)}'s invitation, so it may not have reached them. It is not sent again by itself; the link it carries stays valid until the deadline.`;
        case "pending":
        case "sending":
          return ` Guest ${String(position)}'s invitation is being sent.`;
        default:
          return "";
      }
    })
    .join("");
}

function nextStep(
  envelope: TenantEnvelopeRow,
  agreement: TenantAgreement | null,
  stages: TenantStageView[],
  expired: boolean,
  v2: {
    guests: readonly TenantParty[];
    invitations: ReadonlyMap<number, TenantInvitationView>;
    refusal: string | null;
    routing: TenantRouting;
  } = { guests: [], invitations: new Map(), refusal: null, routing: "ordered" },
): { detail: string; step: string } {
  const issued = stages.find((stage) => stage.stage === "issued");
  const parallel = v2.routing === "parallel";
  const mixed = v2.routing.startsWith("mixed:") ? v2.routing.slice(6) : null;

  if (!agreement) {
    return {
      detail: Number(envelope.recordVersion) === 2
        ? "Review the draft and signing terms before starting the agreement on Dual."
        : "Review the draft before recording it on Dual. Send invitations separately.",
      step: "record",
    };
  }

  if (v2.refusal) {
    // Recorded under a rule this version cannot account for: nothing is
    // done for it here.
    return { detail: v2.refusal, step: "problem" };
  }

  if (envelope.status === "draft") {
    if (issued?.state === "confirmed") {
      return {
        detail: mixed ? `Dual shows the issued record and signing groups ${mixed}. Send invites group 1 together; later groups wait for all preceding signatures to be confirmed on Dual.` : parallel
          ? `Dual shows the issued record. Send the agreement: all ${String(v2.guests.length)} guests are invited together, and they sign in any order.`
          : "Dual shows the issued record. Send the agreement to the first guest.",
        step: "send",
      };
    }

    return {
      detail:
        issued?.state === "settling"
          ? "The mint was sent and is being read back from Dual. Check again in a moment; nothing is sent twice."
          : "Recording on Dual is incomplete. Resuming keeps any completed steps.",
      step: issued?.state === "settling" ? "check" : "record",
    };
  }

  if (envelope.status === "declined" || envelope.status === "voided" || expired) {
    return {
      detail: `The agreement ended (${expired ? "expired" : envelope.status}). Nothing more is recorded on Dual, and its key was cleared.`,
      step: "ended",
    };
  }

  const open = stages.find((stage) => stage.state !== "confirmed");

  if (open?.state === "action_needed") {
    return {
      detail: `${open.label}: ${open.problem ?? "Dual refused the agreement's key"}. Nothing was recorded, and it is not sent again by itself. Press Check now to submit it once with your own Dual session, the account that minted this agreement's object; it goes only if your object still shows exactly the stage before.`,
      step: "action_needed",
    };
  }

  if (open?.held === "owner") {
    return {
      detail: `${open.label}: ${open.problem}. It is held and nothing sends it again; this needs investigating before the agreement can go on.`,
      step: "problem",
    };
  }

  if (open && (parallel || mixed) && open.state === "not_started") {
    // Every guest was invited at Send; the signatures are recorded in role
    // order, whichever came first.
    const waitingFor = positionOfStage(open.stage);
    const signed = v2.guests.filter((guest) => guest.status === "signed").length;
    const recordedNext =
      waitingFor === null
        ? ""
        : v2.guests[waitingFor - 1]?.status === "signed"
          ? ` Guest ${String(waitingFor)} has signed; their signature is recorded on Dual next.`
          : ` Dual records the signatures in role order, so guest ${String(waitingFor)}'s is recorded next, once they sign; those already given wait for it.`;

    return {
      detail:
        waitingFor === null
          ? `Waiting for: ${open.label.toLowerCase()}.`
          : signed === v2.guests.length
            ? `All ${String(signed)} guests have signed.${recordedNext}`
            : `Waiting for signatures: ${String(signed)} of ${String(v2.guests.length)} guests have signed. ${mixed ? `Signing groups ${mixed}: each group signs together after the earlier signatures are confirmed on Dual.` : "Every guest was invited at once and may sign in any order."}${recordedNext}${parallelDeliveryNotes(v2.guests, v2.invitations)}`,
      step: `wait_${open.stage}`,
    };
  }

  if (open) {
    // The guest whose signature this stage waits for (record version 2).
    const waitingFor = positionOfStage(open.stage);
    const delivery =
      open.state === "not_started" && waitingFor !== null
        ? deliveryNote(v2.invitations.get(waitingFor))
        : "";

    return {
      detail:
        open.state === "problem"
          ? `${open.label}: ${open.problem ?? "a problem"}. Nothing is sent twice; check again, or investigate.`
          : open.state === "not_started"
            ? `Waiting for: ${open.label.toLowerCase()}.${delivery}`
            : `${open.label} is being recorded and read back from Dual.`,
      step: open.state === "problem" ? "problem" : `wait_${open.stage}`,
    };
  }

  if (
    !agreement.completionReleasedAt ||
    !agreement.registration
  ) {
    return {
      detail: "Every stage is confirmed on Dual; the completion is being released.",
      step: "release",
    };
  }

  return {
    detail:
      "Complete. Every guest signed, the PDF is sealed, and every stage is on your organization's Dual object. Anyone can verify the sealed PDF.",
    step: "done",
  };
}

/** The stages an agreement's record has, or why this version cannot say. */
function recordShapeOf(
  agreement: TenantAgreement,
): { record: TenantRecordShape; refusal: null } | { record: null; refusal: string } {
  try {
    return { record: tenantRecordOf(agreement), refusal: null };
  } catch (error) {
    if (error instanceof TenantError) {
      return { record: null, refusal: error.message };
    }

    throw error;
  }
}

/**
 * Record version 2: the agreement's note, less a "<stage> not sent: …" left
 * by a run that looked while that very stage was being written and read
 * back. Once the stage is confirmed on Dual, that note no longer holds.
 */
function standingReleaseProblem(
  problem: string | null,
  stages: readonly TenantStageView[],
): string | null {
  const settled = stages.some(
    (stage) =>
      stage.state === "confirmed" &&
      problem?.startsWith(`${stage.stage} not sent:`) === true,
  );

  return settled ? null : problem;
}

export async function tenantAgreementView(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
  now: number,
  /** Who is looking, for whether they may decide its approval. */
  viewer?: ApprovalViewer,
  nativeContext?: TenantContext,
): Promise<TenantAgreementView> {
  const envelope = await requireTenantEnvelope(database, workspaceId, envelopeId);
  const parties = await listTenantParties(database, envelopeId);
  const tables = await tenantTablesExist(database);
  const agreement = tables
    ? await readOwnTenantAgreement(database, workspaceId, envelopeId)
    : null;
  const writes = agreement ? await readTenantWrites(database, envelopeId) : [];
  const shape = agreement ? recordShapeOf(agreement) : null;
  const record = shape?.record ?? null;
  const stages = (record?.stages ?? []).map((stage) =>
    stageView(writes, stage, record?.signerCount),
  );
  const expired = isEnvelopeExpired(envelope, Math.floor(now / 1000));
  const recordVersion = Number(envelope.recordVersion);
  // The draft's own: a value this version does not know reads as ordered
  // here, and the agreement, once recorded, is refused above for it.
  let draftRouting: TenantRouting = "ordered";

  try {
    draftRouting = await readTenantEnvelopeRouting(database, envelopeId);
  } catch (error) {
    if (!(error instanceof TenantError)) {
      throw error;
    }
  }

  const routing = record?.routing ?? draftRouting;
  const withdrawal = await tenantWithdrawalView(
    database,
    envelope,
    agreement,
    now,
    viewer,
  );
  // Record version 2: each guest's invitation, by position.
  const invitations = new Map<number, TenantInvitationView>(
    agreement && record?.version === 2 && (await tenantV2TablesExist(database))
      ? (await readTenantInvitations(database, envelopeId)).map(
          (invitation) =>
            [invitation.position, invitationView(invitation, now)] as const,
        )
      : [],
  );

  const signedCount = parties.filter(
    (p) => p.status === "signed" || p.signedAt !== null,
  ).length;
  const correctionPointer =
    agreement && record ? frozenCorrectionOf(agreement.manifest) : undefined;
  const canCorrect =
    withdrawal?.state === "available" &&
    signedCount < parties.length &&
    !correctionPointer?.startsWith("v2:") &&
    (signedCount === 0 ||
      (record?.version === 2 &&
        !correctionPointer &&
        parties.every((p, i) =>
          i < signedCount
            ? p.status === "signed" &&
              p.signedAt !== null &&
              stages[i + 1]?.state === "confirmed"
            : p.status !== "signed" && p.signedAt === null,
        )));
  const receipts = agreement?.completionReleasedAt
    ? await completionMailView(database, envelopeId, now)
    : [];
  const historical = Boolean(agreement?.completionEmailsSentAt && !receipts.length && viewer?.role !== "member");
  const historicalReceipts = historical ? Number((await database.query(
    `SELECT count(DISTINCT metadata->>'messageId') AS n FROM audit_events
     WHERE envelope_id = $1 AND event = 'email_sent' AND metadata->>'template' = 'completion_notification'`,
    [envelopeId],
  )).rows[0]?.n ?? 0) : 0;
  const closure = record?.version === 2 ? await closureView(database,envelopeId,viewer?.role==="owner") : null;
  if (closure?.state === "confirmed") {
    const receipt = nativeContext && agreement
      ? await settleClosure(nativeContext, agreement).catch(() => null)
      : null;
    closure.receipt = receipt;
    if (!receipt) closure.state = "checking";
  }
  const [approval, quoteHistory, signatureFields, kickoff] = await Promise.all([
    tenantApprovalView(database, envelopeId, agreement, viewer),
    tables
      ? readWorkspaceQuoteHistory(database, workspaceId, envelopeId, envelope.title, nativeContext?.storage, now)
      : null,
    viewer?.role === "owner" && envelope.status === "draft" && !agreement
      ? database.query<{ signerId: string }>(
          `SELECT DISTINCT signer_id AS "signerId" FROM fields
           WHERE envelope_id = $1 AND type = 'signature'`,
          [envelopeId],
        )
      : null,
    agreement && viewer?.role === "owner"
      ? readAgreementKickoffView(database, envelopeId, envelope.status, now)
      : undefined,
  ]);
  const signatureSignerIds = signatureFields
    ? new Set(signatureFields.rows.map(({ signerId }) => signerId))
    : null;
  return {
    approval,
    ...(kickoff ? { kickoff } : {}),
    ...(quoteHistory ? { quoteHistory } : {}),
    // Times in milliseconds, like every other time on these pages.
    envelope: {
      ...(envelope.signatureLevel === "advanced"
        ? {
            certificateSigning: true,
            certificateProviderName: describeSigningProvider(envelope.signatureProvider)?.providerName,
          }
        : {}),
      ...(envelope.documentPackage ? { documentPackage: envelope.documentPackage } : {}),
      completedAt: toMs(envelope.completedAt),
      createdAt: toMs(envelope.createdAt) ?? 0,
      expired,
      expiresAt: toMs(envelope.expiresAt),
      filename: envelope.sourcePdfFilename,
      ...(viewer?.role === "owner" && nativeContext && workspaceNetwork(nativeContext.transport.bases) === "sandbox"
        ? { sourceSha256: envelope.sourcePdfHash }
        : {}),
      id: envelope.id,
      pageCount: Number(envelope.pageCount),
      recordVersion,
      routing,
      sentAt: toMs(envelope.sentAt),
      sizeBytes: Number(envelope.sourcePdfSizeBytes),
      status: envelope.status,
      title: envelope.title,
    },
    guests: parties.map((party, index) => ({
      email: party.email,
      ...(signatureSignerIds
        ? { hasSignatureField: signatureSignerIds.has(party.id) }
        : {}),
      ...(recordVersion === 2
        ? { invitation: invitations.get(index + 1) ?? null }
        : {}),
      name: party.name,
      position: index + 1,
      signedAt: toMs(party.signedAt),
      ...(recordVersion === 2
        ? {}
        : { slot: TENANT_GUEST_SLOTS[index] ?? "second" }),
      status: party.status,
    })),
    next:
      withdrawal?.state === "pending"
        ? {
            detail:
              "You withdrew this agreement, and Dual is confirming it. Until it does, no guest can open, sign or decline it, and nothing more is recorded on Dual or sent. Nothing is sent twice.",
            step: "wait_withdrawal",
          }
        : withdrawal?.state === "withdrawn"
          ? {
              detail:
                "Withdrawn by its owner, as Dual confirms. No guest can sign it any more; its document and the signatures already taken are kept exactly as they were, and its key was cleared.",
              step: "ended",
            }
          : envelope.status === "draft" && kickoff
          ? {
              step: kickoff.state === "needs_owner" ? "kickoff_needs_owner" : "check",
              detail: kickoff.problem ?? (approval?.state === "rejected"
                ? "The agreement was rejected. Invitations will not be sent."
                : "SignuDoc is preparing the first invitations. They go out after Dual confirms the agreement and any required approval."),
            }
          : nextStep(envelope, agreement, stages, expired, {
              guests: parties,
              invitations,
              refusal: shape?.refusal ?? null,
              routing,
            }),
    record: agreement
      ? {
          authority: {
            expiresAt: agreement.authorityExpiresAt,
            keyId: agreement.authorityKeyId,
            state: agreement.authoritySealed
              ? "live"
              : agreement.authorityRevokedAt
                ? "revoked"
                : agreement.authorityKeyId
                  ? "cleared"
                  : "none",
          },
          closure,
          businessRef: agreement.businessRef,
          objectId: agreement.objectId,
          organizationId: agreement.organizationId,
          owner: agreement.ownerAddress,
          policy: agreement.policy,
          privateReceipt: agreement.nativeMode === "private-fingerprint-v1",
          published: Boolean(
            agreement.completionReleasedAt && agreement.registration,
          ),
          recordVersion: record?.version ?? recordVersion,
          ...(agreement.completionReleasedAt && viewer?.role !== "member"
            ? { completionMail: { historical, historicalReceipts, recipients: receipts } } : {}),
          released: {
            completion: agreement.completionReleasedAt !== null,
            emails: receipts.length > 0 && receipts.every(row => row.state === "accepted"),
            // Record version 2: the second guest has been given their turn.
            second:
              record?.version === 2
                ? invitations.has(2)
                : agreement.secondReleasedAt !== null,
          },
          releaseProblem:
            record?.version === 2
              ? standingReleaseProblem(agreement.releaseProblem, stages)
              : agreement.releaseProblem,
          routing,
          signerCount: record?.signerCount ?? parties.length,
          stages,
          templateId: agreement.templateId,
          templateSha256: agreement.templateSha256,
          verifyPath: `/verify/tenant?ref=${encodeURIComponent(agreement.businessRef)}`,
        }
      : null,
    correction: await tenantCorrectionView(database, workspaceId, envelopeId, agreement?.businessRef ?? null,
      canCorrect, viewer?.role === "owner"),
    withdrawal,
  };
}

export type TenantListItem = {
  businessRef: string | null;
  createdAt: number;
  expired: boolean;
  /** A stage held for the owner's Check now ("key"), or for diagnosis ("owner"). */
  held: "key" | "owner" | null;
  id: string;
  released: boolean;
  status: TenantEnvelopeRow["status"];
  title: string;
};

export async function tenantAgreementList(
  database: DbExecutor,
  workspaceId: string,
  now: number,
): Promise<TenantListItem[]> {
  const envelopes = await listTenantEnvelopes(database, workspaceId);
  const tables = await tenantTablesExist(database);
  const agreements = tables
    ? new Map(
        (await listWorkspaceAgreements(database, workspaceId)).map(
          (agreement) => [agreement.envelopeId, agreement] as const,
        ),
      )
    : new Map<string, TenantAgreement>();
  const writes = tables
    ? await readWorkspaceTenantWrites(database, workspaceId)
    : [];

  return envelopes.map((envelope) => {
    const agreement = agreements.get(envelope.id);
    const own = writes.filter((write) => write.envelopeId === envelope.id);
    // Every stage after the mint, in the agreement's own convention.
    const record = agreement ? recordShapeOf(agreement).record : null;
    const holds = (record?.stages ?? [])
      .filter((stage) => stage !== "issued")
      .map((stage) => stageHold(own, stage));

    const expired = isEnvelopeExpired(envelope, Math.floor(now / 1000));
    return {
      businessRef: agreement?.businessRef ?? null,
      createdAt: toMs(envelope.createdAt) ?? 0,
      expired,
      held:
        (envelope.status === "sent" || envelope.status === "completed") &&
        !expired
          ? (holds.find((hold) => hold?.by === "owner")?.by ??
            holds.find((hold) => hold)?.by ??
            null)
          : null,
      id: envelope.id,
      released: Boolean(agreement?.completionReleasedAt),
      status: envelope.status,
      title: envelope.title,
    };
  });
}
