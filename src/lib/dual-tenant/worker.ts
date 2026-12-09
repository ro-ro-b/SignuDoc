import { authorizedAgreementContext } from "./mainnet-authority.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import type { AgreementFacts } from "../dual-human/agreement.ts";
import {
  markBuyerReleased,
  markCompletionReleased,
} from "../dual-human/enrollment.ts";
import { DualHumanError } from "../dual-human/protocol.ts";
import { giveBuyerTheirTurn } from "../dual-human/release.ts";
import { isEnvelopeExpired } from "../envelope-deadline.ts";
import { prepareHeldCompletionMessages, sendConfirmedTenantDeclineNotice } from "../signing.ts";
import { agreementEmailService } from "./agreement-email.ts";
import { deliverTenantCompletionMail } from "./completion-mail.ts";
import { captureExpiry, closureView, settleClosure } from "./termination.ts";
import { requireApprovalForSend } from "./approval.ts";
import {
  evidenceSalt,
  guestEvidenceBytes,
  guestV2EvidenceBytes,
  newSalt,
  readFacts,
  assertManifestUnchanged,
} from "./agreement.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  ensureAuthority,
  openLiveAuthority,
  proveSender,
  revokeClearedAuthorities,
  sessionCredential,
  type SenderPresence,
} from "./authority.ts";
import {
  hasTenantWorkTime,
  withTenantWorkDeadline,
  type TenantContext,
} from "./context.ts";
import {
  dispatchInvitation,
  drainParallelInvitations,
  isInvitationDue,
  releaseTurn,
} from "./invitations.ts";
import { runKickoffWorker } from "./kickoff.ts";
import { readPublicObject } from "./ledger.ts";
import {
  routingPlanOf,
  routingGroupsOf,
  routingPredecessor,
  DEFERRED_STAGES,
  isOwnerRulePolicy,
  positionOfStage,
  signedStageOf,
  TenantError,
  tenantRecordOf,
  type AnyTenantStage,
  type DeferredStage,
  type StageSnapshot,
  type TenantRecordShape,
  type TenantV2Stage,
} from "./protocol.ts";
import { checkCertificateAgreement } from "../../../public/verify/dual/lib/seal-check.js";
import { frozenAssurance } from "./assurance.ts";
import { buildTenantRegistration, retainedSealPin } from "./publish.ts";
import {
  dispatchStage,
  recheckStage,
  settleWithin,
  stageSnapshotFor,
  v2StageSnapshotFor,
  type StageSettlement,
} from "./record.ts";
import {
  asTenantSnapshot,
  isTenantV2Snapshot,
  previousStageIn,
  sameAddress,
  sameHash,
  sha256Hex,
  tenantCustomDifferences,
} from "./snapshot.ts";
import {
  clearTenantClaim,
  destroyAuthority,
  freezeSignerEvidence,
  latestWrite,
  listOpenTenantAgreements,
  noteTenantReleaseProblem,
  readSignerEvidence,
  readTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
  requireTenantV2Tables,
  setTenantOnce,
  stageHold,
  tenantTablesExist,
  touchTenantAgreement,
  type TenantAgreement,
  type TenantWrite,
} from "./store.ts";
import { holdForWithdrawal, isTenantWithdrawalHeld } from "./withdrawal.ts";
import { nativeSnapshotFor } from "./private-fingerprint.ts";

// What happens after the sender has left. One call to
// advanceTenantAgreement does everything possible for one agreement now,
// in order, and stops at the first thing that has to wait:
//
//   a guest's verified submission -> their private evidence (stored once)
//   -> the stage's snapshot -> Dual shows exactly the stage before
//   -> the stage's one update, with the agreement's key, at an explicit
//      action number, journalled first
//   -> exact read-back, for a bounded time
//   -> only then: the next guest's turn, or the completion emails, the
//      finished files and the public record; and the key is cleared.
//
// Safe to call at any time and from several places at once: a stage is
// sent at most once, and anything unsettled is only read back. When the
// agreement ends without completing (declined, voided, expired), its key is
// cleared and nothing more is written.
//
// When Dual definitely refuses the agreement's key for a stage, that stage
// is held: nothing here, in the cron or in the page's polling sends it
// again. Only the owner, signed in and pressing Check now, may submit it,
// once, with their own custodial session (the account that minted the
// object), after being proved afresh, and only while Dual shows exactly the
// stage before. Refused that way too, it stays held for diagnosis.
//
// owner-update-v1 agreements (protocol.ts) leave update to Dual's owner
// rule, under which a permit the owner granted would also let someone else
// update. So for them, the stage before is read back again exactly,
// with the object's whole public history (recheckStage), twice: after Dual
// has prepared the stage's action at the account's number and before it is
// journalled and sent (a permit the account issues after that takes that
// same number, so the action can no longer run), and again before anything
// is released on a stage's strength, including when a later run picks up a
// stage confirmed earlier.
//
// owner-update-v2 agreements (1 to 10 guests) go the same way through
// issued, signed_1 … signed_N and completed, under the same owner rule. What
// each confirmed stage releases is the next guest's turn and invitation
// (invitations.ts): given once, in one transaction, only after that stage is
// read back again exactly; the last guest's stage releases nothing, and
// completed releases the finished files, the emails and the public record
// exactly as for two guests.
//
// A parallel one gave every guest their turn when it was sent, so no stage
// releases a turn. Each run first sends every invitation still due, each on
// its own, once the latest stage confirmed is read back again exactly
// (drainParallelInvitations, stillStands), then writes the stages exactly as
// above, in role order, stopping at the first guest in that order who has
// not signed yet, however many after them already have.
//
// Nothing at all is done (no key cleared, renewed or retired, nothing
// settled, written or released) for an agreement this version cannot
// account for: load() refuses it first (tenantRecordOf).

// On the five-minute routes, leave time to finish and journal in-flight work.
export const TENANT_WORK_BUDGET_MS = 240_000;
type AdvanceResult = "retry_readback" | void;

type Loaded = {
  agreement: TenantAgreement;
  facts: AgreementFacts;
  record: TenantRecordShape;
  writes: TenantWrite[];
};

async function load(
  context: TenantContext,
  envelopeId: string,
): Promise<Loaded | null> {
  const agreement = await readTenantAgreement(context.database, envelopeId);

  if (!agreement) {
    return null;
  }

  // Before anything else is read or done.
  const record = tenantRecordOf(agreement);

  return {
    agreement,
    facts: await readFacts(context.database, envelopeId),
    record,
    writes: await readTenantWrites(context.database, envelopeId),
  };
}

function confirmed(state: Loaded, stage: AnyTenantStage): TenantWrite | null {
  const write = latestWrite(state.writes, stage);

  return write?.settled === "confirmed" ? write : null;
}

/** Whether the app's own record has reached the point a stage records. */
function isReached(stage: DeferredStage, state: Loaded): boolean {
  const [first, second] = state.facts.signers;

  switch (stage) {
    case "first_signed":
      return first?.status === "signed";
    case "second_signed":
      return (
        state.agreement.secondReleasedAt !== null && second?.status === "signed"
      );
    case "completed":
      return (
        state.facts.envelope.status === "completed" &&
        confirmed(state, "second_signed") !== null
      );
  }
}

/** owner-update-v2: whether the app's own record has reached a stage. */
function isReachedV2(stage: TenantV2Stage, state: Loaded): boolean {
  if (stage === "issued") {
    return true;
  }

  if (stage === "completed") {
    return (
      state.facts.envelope.status === "completed" &&
      confirmed(state, signedStageOf(state.record.signerCount)) !== null
    );
  }

  const position = positionOfStage(stage);

  return (
    position !== null &&
    state.facts.signers[position - 1]?.status === "signed"
  );
}

/** A guest's evidence, stored once; built again it must come out the same. */
async function frozenEvidence(
  context: TenantContext,
  state: Loaded,
  slot: "first" | "second",
  predecessorSha256: string,
): Promise<string> {
  const stored =
    slot === "first"
      ? state.agreement.firstEvidence
      : state.agreement.secondEvidence;
  const bytes = await guestEvidenceBytes({
    agreement: state.agreement,
    database: context.database,
    facts: state.facts,
    predecessorSha256,
    salt: evidenceSalt(stored) ?? newSalt(),
    slot,
    storage: context.storage(),
  });

  if (stored) {
    if (!stored.equals(bytes)) {
      throw new TenantError(
        "mismatch",
        `The ${slot} guest's evidence on record no longer matches the app's record. Nothing more is written; stop and investigate.`,
        409,
      );
    }

    return sha256Hex(stored);
  }

  if (
    await setTenantOnce(
      context.database,
      state.agreement.envelopeId,
      slot === "first" ? "first_evidence" : "second_evidence",
      bytes,
      context.now(),
    )
  ) {
    return sha256Hex(bytes);
  }

  // Another run stored it a moment ago: that one is the evidence.
  const winner = await readTenantAgreement(
    context.database,
    state.agreement.envelopeId,
  );
  const kept = slot === "first" ? winner?.firstEvidence : winner?.secondEvidence;

  if (!kept) {
    throw new TenantError("conflict", "The evidence could not be stored.", 500);
  }

  return sha256Hex(kept);
}

/**
 * owner-update-v2: the evidence of the guest at `position`, frozen once
 * (compare-and-set: the first run to store it wins). Whatever is stored must
 * name this guest and exactly their stage, and build again byte for byte
 * from the app's record with its own salt, linked to the evidence before.
 */
async function frozenV2Evidence(
  context: TenantContext,
  state: Loaded,
  position: number,
  predecessorSha256: string,
): Promise<string> {
  const { agreement, facts } = state;
  const stage = signedStageOf(position);
  const signer = facts.signers[position - 1];
  const invitation = (
    await readTenantInvitations(context.database, agreement.envelopeId)
  ).find((candidate) => candidate.position === position);
  const mismatch = (detail: string) =>
    new TenantError(
      "mismatch",
      `Guest ${String(position)}'s evidence ${detail}. Nothing more is written; stop and investigate.`,
      409,
    );

  if (!signer || !invitation) {
    throw mismatch("has no turn this app gave them on record");
  }

  const predecessorPosition = routingPredecessor(position, state.record.routing);
  const predecessorStep = predecessorPosition === 0 ? "issued" : signedStageOf(predecessorPosition);
  if (invitation.predecessorStep !== predecessorStep ||
      invitation.predecessorActionId !== confirmed(state, predecessorStep)?.resultId) {
    throw mismatch("does not rest on its group's confirmed native predecessor");
  }

  const build = (salt: string) =>
    guestV2EvidenceBytes({
      agreement,
      database: context.database,
      facts,
      invitation,
      issuedActionId: confirmed(state, "issued")?.resultId ?? null,
      position,
      predecessorSha256,
      salt,
      storage: context.storage(),
    });
  const exactly = async (kept: Awaited<ReturnType<typeof readSignerEvidence>>) => {
    const salt = kept ? evidenceSalt(kept.evidence) : null;

    if (
      !kept ||
      !salt ||
      kept.signerId !== signer.id ||
      kept.stage !== stage ||
      kept.evidenceSha256 !== sha256Hex(kept.evidence) ||
      !(await build(salt)).equals(kept.evidence)
    ) {
      throw mismatch("on record no longer matches the app's record of their signature");
    }

    return kept.evidenceSha256;
  };
  const stored = await readSignerEvidence(
    context.database,
    agreement.envelopeId,
    position,
  );

  if (stored) {
    return exactly(stored);
  }

  const bytes = await build(newSalt());

  if (
    await freezeSignerEvidence(context.database, {
      envelopeId: agreement.envelopeId,
      evidence: bytes,
      evidenceSha256: sha256Hex(bytes),
      now: context.now(),
      position,
      signerId: signer.id,
      stage,
    })
  ) {
    return sha256Hex(bytes);
  }

  // Another run stored it a moment ago: that one is the evidence, if it is
  // exactly this guest's.
  return exactly(
    await readSignerEvidence(context.database, agreement.envelopeId, position),
  );
}

/**
 * The exact file the install sealed when the last guest signed. It is read,
 * never made again.
 */
async function sealedPdfSha256(
  context: TenantContext,
  state: Loaded,
): Promise<string> {
  const { envelope } = state.facts;

  if (!envelope.signedPdfKey || !envelope.signedPdfSha256) {
    throw new TenantError(
      "not_ready",
      "The agreement is not completed and sealed yet.",
      409,
    );
  }

  const bytes = (await context.storage().getObject(envelope.signedPdfKey)).body;
  const value = sha256Hex(bytes);

  if (value !== envelope.signedPdfSha256) {
    throw new TenantError(
      "mismatch",
      "The stored sealed PDF is not the one the app recorded when it sealed it. Nothing more is written.",
      409,
    );
  }

  const guestCount = frozenAssurance(state.agreement.manifest) ? state.record.signerCount : undefined;
  const pin = await retainedSealPin(context.database, envelope.id, value, { bytes, guestCount });
  if (guestCount) {
    const result = await checkCertificateAgreement({
      bytes,
      pinSha256: pin,
      pinSource: "workspace installation",
    }, guestCount);
    if (String(result?.verdict) !== "SEAL_VALID_PINNED") {
      throw new TenantError("mismatch", "The guest certificate revisions or installation seal did not verify.", 409);
    }
  }
  return value;
}

/** The new hash a stage adds, from the app's own verified record. */
async function stageValue(
  context: TenantContext,
  state: Loaded,
  stage: DeferredStage,
): Promise<string> {
  if (stage === "first_signed") {
    return frozenEvidence(context, state, "first", "");
  }

  if (stage === "second_signed") {
    const first = asTenantSnapshot(confirmed(state, "first_signed")?.snapshot)
      ?.first_sha256;

    if (!first) {
      throw new TenantError(
        "not_ready",
        "The first guest's record is not confirmed yet.",
        409,
      );
    }

    return frozenEvidence(context, state, "second", first);
  }

  return sealedPdfSha256(context, state);
}

/** The snapshot a stage writes, carrying the stage before forward. */
async function stageSnapshot(
  context: TenantContext,
  state: Loaded,
  stage: AnyTenantStage,
  previous: StageSnapshot,
): Promise<StageSnapshot> {
  const { agreement } = state;
  const mismatch = () =>
    new TenantError(
      "mismatch",
      "The stage before is not recorded in this agreement's own convention. Nothing more is written; stop and investigate.",
      409,
    );

  if (state.record.version === 1) {
    const before = asTenantSnapshot(previous);

    if (!before || !(DEFERRED_STAGES as readonly string[]).includes(stage)) {
      throw mismatch();
    }

    const deferred = stage as DeferredStage;
    const value = await stageValue(context, state, deferred);

    return stageSnapshotFor(agreement, deferred, {
      final_sha256:
        deferred === "completed" ? value : before.final_sha256 || undefined,
      first_sha256:
        deferred === "first_signed" ? value : before.first_sha256 || undefined,
      second_sha256:
        deferred === "second_signed"
          ? value
          : before.second_sha256 || undefined,
    });
  }

  if (!isTenantV2Snapshot(previous) || stage === "issued") {
    throw mismatch();
  }

  if (stage === "completed") {
    // The last guest's evidence and the link before it, again, and the
    // sealed PDF's digest.
    return v2StageSnapshotFor(agreement, "completed", {
      evidence: previous.evidence_sha256,
      final: await sealedPdfSha256(context, state),
      previous: previous.previous_evidence_sha256 || undefined,
    });
  }

  const position = positionOfStage(stage);

  if (position === null) {
    throw mismatch();
  }

  // The evidence before: "" after the mint.
  const predecessor = previous.evidence_sha256;

  return v2StageSnapshotFor(agreement, stage as TenantV2Stage, {
    evidence: await frozenV2Evidence(context, state, position, predecessor),
    previous: position > 1 ? predecessor : undefined,
  });
}

/**
 * owner-update-v1 and v2: whether a confirmed stage still stands exactly as
 * it was confirmed (recheckStage). When it does not, says so on the
 * agreement, as `${what}: …`, and answers whether Dual definitely shows
 * something else ("mismatch") or cannot be relied on just now ("unknown").
 */
async function stillStands(
  context: TenantContext,
  agreement: TenantAgreement,
  stage: AnyTenantStage,
  what: string,
): Promise<"mismatch" | "ok" | "unknown"> {
  const recheck = await recheckStage(context, agreement, stage);

  if (recheck.ok) {
    // A note from an earlier look at this same step no longer holds.
    if (agreement.releaseProblem?.startsWith(`${what}:`)) {
      await noteTenantReleaseProblem(
        context.database,
        agreement.envelopeId,
        null,
        context.now(),
      );
    }

    return "ok";
  }

  await noteTenantReleaseProblem(
    context.database,
    agreement.envelopeId,
    `${what}: ${recheck.problems.join("; ")}`,
    context.now(),
  );

  return recheck.definite ? "mismatch" : "unknown";
}

/**
 * Writes one stage, once, if Dual shows exactly the stage before it on this
 * agreement's object, owned by the sender's account: the same custom, and
 * the very state the stage before left it in. Then reads it back.
 *
 * With the agreement's key, unless the stage is held (stageHold). Held after
 * Dual definitely refused the key, it goes only when `owner` is given (the
 * signed-in owner pressed Check now): proved afresh to be the account and
 * organization the agreement is pinned to, it is submitted with their own
 * session, carrying exactly the snapshot the key was refused for. Held after
 * the owner's own submission was refused, it does not go at all.
 */
async function writeStage(
  context: TenantContext,
  state: Loaded,
  stage: AnyTenantStage,
  owner: SenderPresence | null,
): Promise<StageSettlement | "held"> {
  const { agreement } = state;
  const ownerRule = isOwnerRulePolicy(state.record.policy);
  const hold = stageHold(state.writes, stage);

  if (hold && (hold.by === "owner" || !owner)) {
    return "held";
  }

  const beforeStage = previousStageIn(state.record.stages, stage);
  const before = beforeStage ? confirmed(state, beforeStage) : null;

  if (!beforeStage || !before?.snapshot || !agreement.objectId || !agreement.templateId) {
    return "unknown";
  }

  assertManifestUnchanged(agreement, state.facts);

  const previousSnapshot = before.snapshot;
  const snapshot = await stageSnapshot(context, state, stage, previousSnapshot);

  if (hold) {
    // The owner submits what was already approved and refused, nothing else.
    if (
      !hold.write.snapshot ||
      canonicalJson(hold.write.snapshot) !== canonicalJson(snapshot)
    ) {
      await noteTenantReleaseProblem(
        context.database,
        agreement.envelopeId,
        `${stage} not submitted: it is no longer exactly the stage Dual refused the agreement's key for`,
        context.now(),
      );

      return "mismatch";
    }

    // Never under another account: the session must prove, now, to be the
    // custodial owner this agreement was minted by.
    const proved = await proveSender(context, owner!);

    if (
      proved.organizationId !== agreement.organizationId ||
      proved.address !== agreement.ownerAddress ||
      proved.walletId !== agreement.walletId
    ) {
      throw new TenantError(
        "mismatch",
        "This agreement was recorded for a different Dual account or organization. Nothing was submitted.",
        409,
      );
    }
  }

  const object = await readPublicObject(context, agreement.objectId);

  if (object.state !== "ok") {
    return "unknown";
  }

  const problems: string[] = [];

  if (
    object.data.templateId !== agreement.templateId ||
    !sameAddress(object.data.owner, agreement.ownerAddress)
  ) {
    problems.push("the object is not this agreement's, held by the sender");
  }

  problems.push(
    ...tenantCustomDifferences(
      object.data.custom,
      nativeSnapshotFor(agreement, previousSnapshot, workspaceNetwork(context.transport.bases)),
    ).map(
      (difference) => `custom is not the stage before: ${difference}`,
    ),
  );

  if (!sameHash(object.data.stateHash, before.facts?.next_state_hash)) {
    problems.push("the object has moved on from the state the stage before left it in");
  }

  if (problems.length > 0) {
    await noteTenantReleaseProblem(
      context.database,
      agreement.envelopeId,
      `${stage} not sent: ${problems.join("; ")}`,
      context.now(),
    );

    return "mismatch";
  }

  const sent = await dispatchStage(context, agreement, {
    credential: hold
      ? sessionCredential(owner!)
      : {
          kind: "authority",
          organizationId: agreement.organizationId,
          secret: openLiveAuthority(context, agreement).secret,
        },
    minimumNonce: hold?.write.nonce ?? null,
    preflight: ownerRule
      ? () => stillStands(context, agreement, beforeStage, `${stage} not sent`)
      : undefined,
    snapshot,
    stage,
  });

  if (sent === "busy") {
    return "unknown";
  }

  if (sent !== "sent") {
    return sent;
  }

  return settleWithin(context, agreement, stage);
}

/**
 * The guest whose turn a confirmed owner-update-v2 stage releases: the first
 * for issued, the (i+1)-th for signed_i. Null for the last guest's stage and
 * for completed, and for every stage of a parallel agreement, whose guests
 * were all given their turn when it was sent.
 */
function releasedPosition(
  record: TenantRecordShape,
  stage: AnyTenantStage,
): number | null {
  if (record.routing === "parallel") {
    return null;
  }

  if (stage === "issued") {
    return 1;
  }

  const position = positionOfStage(stage);
  if (position !== null && routingPlanOf(record.routing) !== undefined) {
    const groups = routingGroupsOf(record.routing, record.signerCount);
    return position < record.signerCount && groups[position] !== groups[position - 1] ? position + 1 : null;
  }

  return position !== null && position < record.signerCount
    ? position + 1
    : null;
}

/**
 * Whether what `release` would do now for a confirmed stage may be done.
 * owner-update-v1 and v2: only while the stage still stands exactly
 * (stillStands), read afresh, also when a later run picks up a stage
 * confirmed before. Nothing is read when there is nothing left to release.
 */
async function releasable(
  context: TenantContext,
  envelopeId: string,
  stage: AnyTenantStage,
): Promise<"ok" | "unknown" | "blocked" | "mismatch"> {
  const agreement = await readTenantAgreement(context.database, envelopeId);

  if (!agreement) {
    return "blocked";
  }

  const record = tenantRecordOf(agreement);

  if (!isOwnerRulePolicy(record.policy)) {
    return "ok";
  }

  let due: boolean;

  if (stage === "completed") {
    due =
      !agreement.completionReleasedAt ||
      !agreement.completionEmailsSentAt ||
      !agreement.registration ||
      agreement.authoritySealed !== null;
  } else if (record.version === 1) {
    due = stage === "first_signed" ? !agreement.secondReleasedAt : false;
  } else {
    const position = releasedPosition(record, stage);
    const invitation =
      position === null
        ? undefined
        : (await readTenantInvitations(context.database, envelopeId)).find(
            (candidate) => candidate.position === position,
          );

    // A turn not given yet, or an invitation not sent yet.
    due = position !== null && (!invitation || isInvitationDue(invitation));
  }

  return due
    ? stillStands(context, agreement, stage, `${stage} not released`)
    : "ok";
}

/**
 * The completion, once confirmed (and, under the owner rule, still standing):
 * the finished files, the completion emails, the public record, and the key
 * cleared. The same for every policy.
 */
async function releaseCompletion(
  context: TenantContext,
  envelopeId: string,
  agreement: TenantAgreement,
): Promise<void> {
  const { database } = context;

  // Establish the original installation pin and persist the receipt before
  // opening downloads. A missing historical certificate can then be restored
  // and this same completion retried without releasing a mismatched record.
  if (!agreement.registration) {
    await setTenantOnce(
      database,
      envelopeId,
      "registration",
      await buildTenantRegistration(context, envelopeId),
      context.now(),
    );
  }
  await markCompletionReleased(database, envelopeId);
  await setTenantOnce(
    database,
    envelopeId,
    "completion_released_at",
    context.now(),
    context.now(),
  );

  // Nothing more will be written: the key is cleared here now, and
  // revoked at Dual the next time the sender is signed in.
  await destroyAuthority(database, envelopeId, context.now());

  // A mail outage must leave the public record, downloads and key retirement intact.
  try {
    await deliverTenantCompletionMail({
      db: database, envelopeId, key: context.key.key, fenced: agreement.completionEmailsSentAt !== null,
      now: context.now, provider: () => agreementEmailService({
        database, envelopeId, workspaceId: agreement.workspaceId,
        network: workspaceNetwork(context.transport.bases), fallback: context.email,
      }),
      prepare: async () => {
        const facts = await readFacts(database, envelopeId);
        assertManifestUnchanged(agreement, facts);
        const completed = latestWrite(await readTenantWrites(database, envelopeId), "completed");
        const digest = completed?.snapshot?.final_sha256;
        if (completed?.settled !== "confirmed" || !digest) throw new Error("Missing completion digest.");
        const messages = await prepareHeldCompletionMessages(envelopeId, database, context.storage(), digest);
        if (agreement.contactSealed && !messages.some(m => m.role === "owner")) {
          throw new Error("The owner's notice address could not be read.");
        }
        return messages;
      },
      verify: async () => (await stillStands(context, agreement, "completed", "completion email held")) === "ok",
    });
    if (agreement.releaseProblem?.startsWith("Completion email preparation or receipt storage")) {
      await noteTenantReleaseProblem(database, envelopeId, null, context.now());
    }
  } catch {
    await noteTenantReleaseProblem(database, envelopeId,
      "Completion email preparation or receipt storage was interrupted. Check again to recover outstanding recipients.",
      context.now());
  }

}

async function release(
  context: TenantContext,
  envelopeId: string,
  stage: DeferredStage,
): Promise<void> {
  const { database } = context;
  const agreement = await readTenantAgreement(database, envelopeId);

  if (!agreement) {
    return;
  }

  if (stage === "first_signed" && !agreement.secondReleasedAt) {
    const status = (await readFacts(database, envelopeId)).envelope.status;

    if (status !== "sent") {
      return;
    }

    // Claimed first, so that of two runs only one invites the second guest;
    // given back if the invitation does not go out.
    const claimed = context.now();

    if (
      !(await setTenantOnce(
        database,
        envelopeId,
        "second_released_at",
        claimed,
        claimed,
      ))
    ) {
      return;
    }

    try {
      await giveBuyerTheirTurn({
        database,
        emailService: context.email(),
        envelopeId,
        now: () => new Date(context.now()),
      });
    } catch (error) {
      await clearTenantClaim(database, envelopeId, "second_released_at", claimed);
      await noteTenantReleaseProblem(
        database,
        envelopeId,
        `the second guest's invitation did not go out: ${error instanceof Error ? error.message : "unexpected error"}`,
        context.now(),
      );
      throw error;
    }

    await markBuyerReleased(database, envelopeId);
    await noteTenantReleaseProblem(database, envelopeId, null, context.now());
  }

  if (stage === "completed") {
    await releaseCompletion(context, envelopeId, agreement);
  }
}

/** The release note an invitation's delivery leaves on the agreement. */
const invitationNote = (position: number) => `guest ${String(position)}'s invitation`;

/**
 * owner-update-v2: what a confirmed stage releases. issued and signed_i give
 * the next guest their turn (releaseTurn: once, under the envelope's lock,
 * resting on exactly the action just read back) and send their invitation
 * (dispatchInvitation: once). The last guest's stage releases nothing;
 * completed releases the completion.
 */
async function releaseV2(
  context: TenantContext,
  state: Loaded,
  stage: TenantV2Stage,
): Promise<void> {
  const { database } = context;
  const { agreement } = state;

  if (stage === "completed") {
    await releaseCompletion(context, agreement.envelopeId, agreement);
    return;
  }

  const position = releasedPosition(state.record, stage);

  if (position === null || state.facts.envelope.status !== "sent") {
    return;
  }

  const prior = confirmed(state, stage);

  if (!prior?.resultId || !isTenantV2Snapshot(prior.snapshot)) {
    return;
  }

  const existing = (
    await readTenantInvitations(database, agreement.envelopeId)
  ).find((candidate) => candidate.position === position);

  if (existing && !isInvitationDue(existing)) {
    // Given and sent (or being sent, or not known to have been): nothing
    // more is released, and nothing is sent again.
    return;
  }

  if (!existing && stage === "issued") {
    // The first guest's turn is given when the agreement is sent, never here.
    await noteTenantReleaseProblem(
      database,
      agreement.envelopeId,
      `${invitationNote(position)} is missing from the agreement's record, so it was not sent. Stop and investigate.`,
      context.now(),
    );

    return;
  }

  if (!existing) {
    // The trigger: the guest before signed, with exactly the evidence the
    // confirmed stage records.
    const kept = await readSignerEvidence(
      database,
      agreement.envelopeId,
      position - 1,
    );

    if (
      state.facts.signers[position - 2]?.status !== "signed" ||
      kept?.evidenceSha256 !== prior.snapshot.evidence_sha256
    ) {
      throw new TenantError(
        "mismatch",
        `Guest ${String(position - 1)}'s confirmed stage is not their evidence on record, so guest ${String(position)} is not given their turn. Stop and investigate.`,
        409,
      );
    }

    const turn = await releaseTurn(context, agreement, position, {
      actionId: prior.resultId,
      attempt: prior.attempt,
    });

    if (turn === "ended") {
      return;
    }
  }

  if (routingPlanOf(state.record.routing) !== undefined) {
    await drainParallelInvitations(context, agreement);
    return;
  }
  const outcome = await dispatchInvitation(
    context,
    agreement.envelopeId,
    position,
  );
  const note = invitationNote(position);

  if (outcome === "sent") {
    if (agreement.releaseProblem?.startsWith(note)) {
      await noteTenantReleaseProblem(database, agreement.envelopeId, null, context.now());
    }

    if (position === 1) {
      await setTenantOnce(
        database,
        agreement.envelopeId,
        "sent_at",
        context.now(),
        context.now(),
      );
    }
  } else if (outcome === "failed" || outcome === "unknown") {
    const invitation = (
      await readTenantInvitations(database, agreement.envelopeId)
    ).find((candidate) => candidate.position === position);

    await noteTenantReleaseProblem(
      database,
      agreement.envelopeId,
      `${note} ${outcome === "failed" ? "was not sent yet" : "may not have been delivered"}: ${invitation?.lastProblem ?? "no reason recorded"}`,
      context.now(),
    );
  }
}

/**
 * owner-update-v2: issued, signed_1 … signed_N, completed, each written once
 * its guest has signed (and completed once the PDF is sealed), and each
 * releasing what rests on it once it stands. Stops at the first thing that
 * has to wait.
 *
 * Parallel: every invitation still due is sent first, each on its own, so
 * none waits on a guest earlier in role order who has not signed yet; only
 * while Dual shows exactly the latest stage confirmed, and not while a later
 * stage's write is unsettled (this run settles it, and the next sends them).
 */
async function advanceV2(
  context: TenantContext,
  envelopeId: string,
  owner: SenderPresence | null,
  stages: readonly TenantV2Stage[],
): Promise<AdvanceResult> {
  await requireTenantV2Tables(context.database);

  const initial = await load(context, envelopeId);

  if (
    initial && initial.record.routing !== "ordered" &&
    initial.facts.envelope.status === "sent"
  ) {
    // Not at Send: only while Dual shows exactly the latest stage confirmed
    // here, read again, does an invitation still due go out.
    const { agreement } = initial;
    const deliveries = await drainParallelInvitations(context, agreement, {
      stands: async (stage) =>
        (await stillStands(
          context,
          agreement,
          stage,
          "invitations not sent",
        )) === "ok",
    });

    if (
      !initial.agreement.sentAt &&
      deliveries.some((delivery) => delivery.outcome === "sent")
    ) {
      await setTenantOnce(
        context.database,
        envelopeId,
        "sent_at",
        context.now(),
        context.now(),
      );
    }
  }

  for (const stage of stages) {
    if (!hasTenantWorkTime(context)) return;
    let state = await load(context, envelopeId);

    if (!state || !confirmed(state, "issued") || !isReachedV2(stage, state)) {
      break;
    }

    if (!confirmed(state, stage)) {
      const write = latestWrite(state.writes, stage);
      let settled: StageSettlement | "held";

      if (write && write.settled === null && write.dispatch !== "rejected") {
        settled = await settleWithin(context, state.agreement, stage);

        if (settled === "not_applied") {
          state = (await load(context, envelopeId))!;
          settled = await writeStage(context, state, stage, owner);
        }
      } else {
        settled = await writeStage(context, state, stage, owner);
      }

      if (settled !== "confirmed") {
        return settled === "pending" || settled === "unknown"
          ? "retry_readback"
          : undefined;
      }
    }

    if (!hasTenantWorkTime(context)) return;
    const releaseState = await releasable(context, envelopeId, stage);
    if (releaseState !== "ok") return releaseState === "unknown" ? "retry_readback" : undefined;

    const current = await load(context, envelopeId);

    if (!current) {
      break;
    }

    await releaseV2(context, current, stage);
  }
}

/**
 * Does everything possible for one agreement now and stops at the first
 * thing that has to wait. Never needs the sender; `owner` is given only for
 * the signed-in owner's own Check now, the one way a held stage is sent.
 */
export async function advanceTenantAgreement(
  context: TenantContext,
  envelopeId: string,
  owner: SenderPresence | null = null,
): Promise<AdvanceResult> {
  if (!(await tenantTablesExist(context.database))) {
    return;
  }

  // Refuses an agreement this version cannot account for before anything,
  // the key included, is touched.
  const initial = await load(context, envelopeId);

  if (!initial) {
    return;
  }

  context = await authorizedAgreementContext(context, initial.agreement);
  const { status } = initial.facts.envelope;
  const expired = isEnvelopeExpired(
    {
      expiresAt: (
        await context.database.query<{ expiresAt: number | null }>(
          `SELECT expires_at AS "expiresAt" FROM envelopes WHERE id = $1`,
          [envelopeId],
        )
      ).rows[0]?.expiresAt,
      status,
    },
    Math.floor(context.now() / 1000),
  );

  // Its owner's withdrawal, once committed: nothing more is recorded,
  // released or sent. It is only read back, and voids the agreement (and
  // clears its key) once proven exactly (withdrawal.ts), even after its
  // deadline has passed.
  const withdrawing =
    status === "sent" && (await holdForWithdrawal(context, envelopeId));

  if (!withdrawing && initial.record.version === 2 && (status === "declined" || expired)) {
    if (expired) await captureExpiry(context,initial.agreement);
    const closure = await closureView(context.database,envelopeId);
    if (closure?.state === "checking" || (closure?.state === "confirmed" && closure.kind === "declined")) {
      const proof = await settleClosure(context,initial.agreement);
      if (proof) await sendConfirmedTenantDeclineNotice(context,envelopeId);
    }
  }
  if (status === "declined" || status === "voided" || expired) {
    // The agreement ends here; nothing more is recorded on Dual, and no
    // guest is given a turn or sent an invitation.
    await destroyAuthority(context.database, envelopeId, context.now());
    return;
  }

  if (withdrawing) {
    return;
  }

  if (status !== "sent" && status !== "completed") {
    return;
  }

  if (initial.record.version === 2) {
    await requireApprovalForSend(context, initial.agreement);
    return advanceV2(context, envelopeId, owner, initial.record.stages);
  }

  for (const stage of DEFERRED_STAGES) {
    if (!hasTenantWorkTime(context)) return;
    let state = await load(context, envelopeId);

    if (!state || !confirmed(state, "issued") || !isReached(stage, state)) {
      break;
    }

    if (!confirmed(state, stage)) {
      const write = latestWrite(state.writes, stage);
      let settled: StageSettlement | "held";

      if (write && write.settled === null && write.dispatch !== "rejected") {
        settled = await settleWithin(context, state.agreement, stage);

        if (settled === "not_applied") {
          state = (await load(context, envelopeId))!;
          settled = await writeStage(context, state, stage, owner);
        }
      } else {
        settled = await writeStage(context, state, stage, owner);
      }

      if (settled !== "confirmed") {
        return settled === "pending" || settled === "unknown"
          ? "retry_readback"
          : undefined;
      }
    }

    if (!hasTenantWorkTime(context)) return;
    const releaseState = await releasable(context, envelopeId, stage);
    if (releaseState !== "ok") return releaseState === "unknown" ? "retry_readback" : undefined;

    await release(context, envelopeId, stage);
  }
}

/** After a guest's submission. Never fails the request that called it. */
export async function kickTenantAgreement(
  context: TenantContext | null,
  envelopeId: string,
  deadlineMs?: number,
): Promise<void> {
  if (!context) return;
  const work = withTenantWorkDeadline(context, deadlineMs);
  const maxPasses = deadlineMs === undefined ? 1 : 12;

  try {
    // Re-enter through the journal after a transient read. Held, mismatched,
    // finished and waiting-for-guest stages all end the callback immediately.
    for (let pass = 0; pass < maxPasses && hasTenantWorkTime(work); pass++) {
      if (await advanceTenantAgreement(work, envelopeId) !== "retry_readback") break;
      if (pass + 1 === maxPasses || !hasTenantWorkTime(work, 2_000)) break;
      await work.sleep(2_000);
    }
  } catch (error) {
    console.error(
      "[dual-tenant] could not move the agreement on:",
      error instanceof TenantError || error instanceof DualHumanError
        ? error.message
        : error,
    );
  }
}

/** Works through the agreements that may have something to do. Bounded. */
export async function runTenantWorker(
  context: TenantContext,
  limit = 5,
  deadlineMs?: number,
): Promise<Array<{ envelope_id: string; problem?: string }>> {
  const work = withTenantWorkDeadline(context, deadlineMs);
  if (!(await tenantTablesExist(context.database))) {
    return [];
  }

  const results = await runKickoffWorker(work, limit);

  for (const envelopeId of await listOpenTenantAgreements(
    context.database,
    limit,
    context.now(),
  )) {
    if (!hasTenantWorkTime(work)) break;
    try {
      await advanceTenantAgreement(work, envelopeId);
      results.push({ envelope_id: envelopeId });
    } catch (error) {
      results.push({
        envelope_id: envelopeId,
        problem:
          error instanceof TenantError || error instanceof DualHumanError
            ? error.message
            : "unexpected error",
      });
    } finally {
      await touchTenantAgreement(context.database, envelopeId, context.now());
    }
  }

  return results;
}

export type SenderCheckOptions = {
  submitHeld?: boolean;
  revocationScope?: "agreement" | "workspace";
};

/**
 * The sender's "Check now": settles anything outstanding by reading, renews
 * the agreement's key if it can no longer be used (the sender is present to
 * make a new one), moves the agreement on, and revokes at Dual every key
 * already cleared here within the requested scope. With `submitHeld` (the owner pressed it, rather than
 * the page polling), a stage held after Dual refused the agreement's key is
 * submitted with the owner's own session, as writeStage allows.
 */
export async function advanceForSender(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  { submitHeld = false, revocationScope = "workspace" }: SenderCheckOptions = {},
): Promise<void> {
  const agreement = await readTenantAgreement(context.database, envelopeId);

  if (!agreement || agreement.workspaceId !== presence.workspace.id) {
    throw new TenantError("not_found", "No such agreement.", 404);
  }

  context = await authorizedAgreementContext(context, agreement);
  // Before the key is renewed (or anything else is done): never for an
  // agreement this version cannot account for.
  tenantRecordOf(agreement);

  const facts = await readFacts(context.database, envelopeId);
  const status = facts.envelope.status;
  const expires = (
    await context.database.query<{ expiresAt: number | null }>(
      `SELECT expires_at AS "expiresAt" FROM envelopes WHERE id = $1`,
      [envelopeId],
    )
  ).rows[0]?.expiresAt;
  // A key is renewed only for an agreement that can still go on.
  const outstanding =
    (status === "sent" || status === "completed") &&
    !agreement.completionReleasedAt &&
    !isEnvelopeExpired(
      { expiresAt: expires, status },
      Math.floor(context.now() / 1000),
    ) &&
    !(await isTenantWithdrawalHeld(context.database, envelopeId));

  if (outstanding) {
    let usable = true;

    try {
      openLiveAuthority(context, agreement);
    } catch {
      usable = false;
    }

    if (!usable) {
      const deadlineMs = Math.max(
        (expires ?? 0) * 1000,
        context.now() + 24 * 60 * 60 * 1000,
      );

      await ensureAuthority(context, presence, agreement, { deadlineMs });
    }
  }

  await advanceTenantAgreement(
    context,
    envelopeId,
    submitHeld ? presence : null,
  );
  await revokeClearedAuthorities(
    context, presence, revocationScope === "agreement" ? envelopeId : undefined,
  );
}
