import {
  mainnetDeliveryEnabled,
  mainnetInvitationSenderConfigured,
  mainnetPilotOrganizationAllowed,
  mainnetReviewDigest,
  mainnetSingleAgreementAllowed,
  mainnetSupportsDraft,
} from "./mainnet-review.ts";
import { authorizedAgreementContext, recordedMainnetApproval } from "./mainnet-authority.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import { assertSuccessorDraft, freshPredecessor } from "../dual-contracts/successors.ts";
import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { frozenAssurance } from "./assurance.ts";
import { freezeAgreementType, frozenAgreementType } from "./agreement-type.ts";
import { withTransaction, type DbExecutor } from "../db/connection.ts";
import { readStoredSettings } from "../settings.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { randomBytes } from "node:crypto";
import {
  ensureAuthority,
  outcomeError,
  proveSender,
  sessionCredential,
  withSession,
  type ProvedSender,
  type SenderPresence,
} from "./authority.ts";
import { deadlineFromDays } from "../envelope-deadline.ts";
import { freezeAgreementKickoff, readAgreementKickoff, type KickoffTerms } from "./kickoff-store.ts";
import { callTenantDual, type TenantCredential } from "./client.ts";
import { hasTenantWorkTime, type TenantContext } from "./context.ts";
import {
  parseBalanceAmount,
  parseCreatedId,
  parseExecuted,
  parsePublicTemplate,
  parseTemplate,
  parseTemplateList,
} from "./contract.ts";
import { readRoutingDecision } from "./conditional-routing.ts";
import { freshCorrectionLink, verifyCorrectionDraft } from "./correction.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { sealContact } from "./crypto.ts";
import {
  LEGACY_NATIVE_MODE,
  nativeSnapshotFor,
  PRIVATE_FINGERPRINT_NATIVE_MODE,
} from "./private-fingerprint.ts";
import {
  manifestSalt,
  newSalt,
  readApprovalSetting,
  readFacts,
  tenantAgreementProblems,
  tenantManifestBytes,
  tenantV2AgreementProblems,
  tenantV2ManifestBytes,
  verifiedSourceSha256,
  assertManifestUnchanged,
} from "./agreement.ts";
import {
  lockTenantEnvelope,
  readTenantEnvelopeRouting,
  requireTenantEnvelope,
} from "./draft.ts";
import {
  historyLimitFor,
  mintAction,
  prepareExplicit,
  readActionLog,
  readBackStage,
  readPublicTemplate,
  settleLostAction,
  templateDefinition,
  templateDigest,
  templateProblems,
  updateAction,
  type ActionRequest,
  type HistoryRow,
} from "./ledger.ts";
import {
  routingPlanOf,
  CURRENT_TENANT_POLICY,
  DUAL_REQUEST_ID_PATTERN,
  TENANT_V2_POLICY,
  TenantError,
  describeRefusal,
  draftRecordVersionOf,
  isOwnerRulePolicy,
  isPermanentRefusal,
  newBusinessRef,
  tenantPolicyOf,
  tenantRecordOf,
  type AnyTenantStage,
  type StageSnapshot,
  type TenantRecordShape,
  type TenantRefusal,
  type TenantStage,
  type TenantV2Snapshot,
  type TenantV2Stage,
} from "./protocol.ts";
import {
  buildTenantSnapshot,
  buildTenantV2Snapshot,
  previousStageIn,
  sha256Hex,
  tenantDataHash,
} from "./snapshot.ts";
import {
  abandonTenantWrite,
  claimTenantWrite,
  confirmTenantWrite,
  insertTenantAgreement,
  latestWrite,
  nameTenantResult,
  noteTenantWriteProblem,
  openTenantWrite,
  readOwnTenantAgreement,
  readTenantAgreement,
  readTenantWrites,
  recordTenantDispatch,
  refusalOf,
  requireTenantTables,
  requireTenantV2Tables,
  setTemplatePin,
  setTenantOnce,
  settleTenantWriteNotApplied,
  type TenantAgreement,
  type TenantWrite,
} from "./store.ts";

// "Record on Dual": while the sender is signed in, and only after proving
// who they are, the app freezes the draft, creates the agreement's template
// in the sender's own organization and reads it back exactly, then mints the
// one object holding the issued snapshot, with an explicit action number,
// journalled before its single request. Every step can be pressed again:
// what was done is never done twice, and what is uncertain is settled by
// reading.

// ---------------------------------------------------------------- derive

/**
 * The agreement's frozen record, made once from the draft. The draft's row
 * is held while its facts are read and its manifest is stored, the same
 * hold a field save takes (lockTenantEnvelope), so the record is the layout
 * as last saved and no save lands after it. Storage is read, and Dual
 * called, only outside that hold.
 */
async function deriveAgreement(
  context: TenantContext,
  presence: SenderPresence,
  proved: ProvedSender,
  envelopeId: string,
  reviewedDraftSha256?: string,
  kickoff?: KickoffTerms,
): Promise<TenantAgreement> {
  const { database } = context;
  const workspaceId = presence.workspace.id;
  const predecessor = await freshPredecessor(context, presence, envelopeId);
  const correction = await freshCorrectionLink(context, workspaceId, envelopeId);
  // The stored document cannot change while the envelope exists; it is
  // checked against the facts read under the hold below.
  const sourceSha256 = (await readOwnTenantAgreement(
    database,
    workspaceId,
    envelopeId,
  ))
    ? null
    : await verifiedSourceSha256(
        context.storage(),
        await readFacts(database, envelopeId),
      );

  return withTransaction(async (tx) => {
    const envelope = await lockTenantEnvelope(tx, workspaceId, envelopeId);

    if (!envelope) {
      throw new TenantError("not_found", "No such agreement.", 404);
    }

    if (envelope.status !== "draft") {
      throw new TenantError(
        "conflict",
        "This agreement was already sent; its record on Dual goes on by itself.",
        409,
      );
    }

    // Read under the hold: the convention the draft is recorded under, and
    // how its guests are invited.
    const version = draftRecordVersionOf(envelope.recordVersion);
    if (kickoff && version !== 2) {
      throw new TenantError("not_ready", "This legacy agreement uses the separate Record and Send steps.", 409);
    }
    const routing = await readTenantEnvelopeRouting(tx, envelopeId);
    const routingDecision = version === 2 ? await readRoutingDecision(tx, envelopeId) : undefined;

    if (routing !== "ordered" && version !== 2) {
      throw new TenantError(
        "mismatch",
        "This draft is marked to be signed in any order, which only an agreement of guests named one by one can be. Nothing was written.",
        409,
      );
    }

    // A draft from an approval template is frozen with its approval, so
    // only the owner's decision on Dual can open Send.
    const approval = await readApprovalSetting(tx, envelopeId);

    if (approval && version !== 2) {
      throw new TenantError(
        "mismatch",
        "This draft needs owner approval, which only an agreement of guests named one by one can have. Nothing was written.",
        409,
      );
    }

    const facts = await readFacts(tx, envelopeId);
    const live = workspaceNetwork(context.transport.bases) === "mainnet";
    if (live && !mainnetSupportsDraft(facts, { recordVersion: version, routing, approval, routingDecision }, Boolean(predecessor || correction))) {
      throw new TenantError("not_ready", "Mainnet requires a private version 2 agreement without fictional identity or Stripe test payment terms.", 409);
    }
    const existing = await readOwnTenantAgreement(tx, workspaceId, envelopeId);
    if (kickoff) {
      if (existing && !(await readAgreementKickoff(tx, envelopeId))) {
        throw new TenantError("conflict", "This agreement was recorded separately. Send it from the agreement's page.", 409);
      }
      if (!existing && !reviewedDraftSha256) {
        throw new TenantError("conflict", "Review this exact draft before authorizing its first invitations.", 409);
      }
    }
    // This is the same row lock the editor takes. Compare the exact reviewed
    // facts here so a field save between the review and the record is detected.
    if (live || reviewedDraftSha256 !== undefined) {
      const digest = mainnetReviewDigest(facts, {
        workspaceId, organizationId: proved.organizationId, recordVersion: version, routing, approval, routingDecision, predecessor, correction,
      });
      if (digest !== reviewedDraftSha256) {
        throw new TenantError(
          "conflict",
          live
            ? "The agreement has changed. Review the current document, guests and Mainnet fees again."
            : "The agreement differs from the reviewed draft. Review the document, guests and fields again before recording.",
          409,
        );
      }
    }
    await assertSuccessorDraft(tx, workspaceId, facts, predecessor);
    if (correction) await verifyCorrectionDraft(tx, workspaceId, facts);

    if (existing) {
      // Frozen from the first "Record on Dual" on: the draft must still be
      // exactly what was recorded, under the convention it was recorded
      // under, and the account the one it was proved as.
      if (live && await recordedMainnetApproval(tx, envelopeId, workspaceId, proved.organizationId) !== reviewedDraftSha256) {
        throw new TenantError("conflict", "This record does not match the approved Mainnet review.", 409);
      }
      tenantRecordOf(existing);
      if (predecessorOf(existing.manifest) !== predecessor) {
        throw new TenantError("mismatch", "The recorded predecessor differs.", 409);
      }
      if (frozenCorrectionOf(existing.manifest) !== correction) throw new TenantError("mismatch", "The frozen correction link differs from the original withdrawal.", 409);
      assertManifestUnchanged(existing, facts);

      if (
        existing.organizationId !== proved.organizationId ||
        existing.ownerAddress !== proved.address ||
        existing.walletId !== proved.walletId
      ) {
        throw new TenantError(
          "mismatch",
          "This agreement was recorded for a different Dual account or organization. Nothing was written.",
          409,
        );
      }

      if (kickoff) {
        await freezeAgreementKickoff(tx, envelopeId, existing.manifestSha256, workspaceNetwork(context.transport.bases), kickoff, context.now());
      }
      return existing;
    }

    const problems =
      version === 2
        ? tenantV2AgreementProblems(facts)
        : tenantAgreementProblems(facts);

    if (problems.length > 0) {
      throw new TenantError(
        "not_ready",
        `The draft is not ready: ${problems.join("; ")}.`,
        400,
      );
    }

    if (sourceSha256 === null || sourceSha256 !== facts.envelope.sourcePdfHash) {
      throw new TenantError(
        "conflict",
        "The agreement changed while it was being recorded. Nothing was written; try again.",
        409,
      );
    }

    const businessRef = newBusinessRef();
    const agreementType = version === 2
      ? await freezeAgreementType(tx, envelopeId, predecessor, correction)
      : undefined;
    // A parallel draft's routing is frozen with it; an ordered manifest
    // names none, exactly as before.
    const manifest = (
      version === 2 ? tenantV2ManifestBytes : tenantManifestBytes
    )(facts, {
      agreementType,
      approval,
      correction,
      predecessor,
      businessRef,
      organizationId: proved.organizationId,
      routing,
      routingDecision,
      salt: newSalt(),
    });

    await insertTenantAgreement(tx, {
      businessRef,
      contactSealed: sealContact(context.key, proved.email, {
        envelopeId,
        organizationId: proved.organizationId,
      }),
      envelopeId,
      manifest,
      manifestSha256: sha256Hex(manifest),
      nativeMode:
        version === 2 ? PRIVATE_FINGERPRINT_NATIVE_MODE : LEGACY_NATIVE_MODE,
      now: context.now(),
      organizationId: proved.organizationId,
      ownerAddress: proved.address,
      privateFingerprintSalt:
        version === 2 ? randomBytes(32) : null,
      // Named explicitly: only rows written before this release (or by an
      // older build after a rollback) take the column's legacy default. A
      // record version 2 draft is frozen with its number of guests, for good.
      policy: version === 2 ? TENANT_V2_POLICY : CURRENT_TENANT_POLICY,
      sealKeyId: context.key.keyId,
      signerCount: version === 2 ? facts.signers.length : null,
      sourceSha256,
      templateName: newPublicReceiptName(),
      walletId: proved.walletId,
      workspaceId,
    });

    if (live) {
      await tx.query(
        "insert into public.signudoc_mainnet_fee_reviews(envelope_id, workspace_id, organization_id, review_sha256) values($1,$2,$3,$4)",
        [envelopeId, workspaceId, proved.organizationId, reviewedDraftSha256],
      );
    }
    const stored = await readOwnTenantAgreement(tx, workspaceId, envelopeId);

    if (!stored) {
      throw new TenantError("conflict", "The agreement could not be stored.", 500);
    }

    tenantRecordOf(stored);
    assertManifestUnchanged(stored, facts);
    manifestSalt(stored.manifest);
    if (kickoff) {
      await freezeAgreementKickoff(tx, envelopeId, stored.manifestSha256, workspaceNetwork(context.transport.bases), kickoff, context.now());
    }

    return stored;
  }, database);
}

// ---------------------------------------------------------------- template

async function verifyTemplate(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
  write: TenantWrite,
  templateId: string,
): Promise<void> {
  const own = await withSession(
    context,
    presence,
    "readTemplate",
    { params: { templateId } },
    { read: true },
  );

  if (own.kind !== "ok") {
    throw outcomeError(own, "reading the template back");
  }

  const read = parseTemplate(own.json);
  const policy = tenantPolicyOf(agreement);
  const expected = {
    businessRef: agreement.businessRef,
    id: templateId,
    manifest: agreement.manifest,
    name: agreement.templateName,
    nativeMode: agreement.nativeMode,
    owner: agreement.ownerAddress,
    policy,
  };
  const problems = templateProblems(read, expected, { publicView: false });
  const publicRead = await readPublicTemplate(context, templateId);

  if (publicRead.state !== "ok") {
    throw new TenantError(
      "dual_unavailable",
      `The template's public view could not be read (${publicRead.reason}). Check again in a moment.`,
      503,
    );
  }

  problems.push(
    ...templateProblems(publicRead.data, expected, { publicView: true }).map(
      (problem) => `public view: ${problem}`,
    ),
  );

  if (problems.length > 0) {
    await noteTenantWriteProblem(
      context.database,
      write,
      `template read back: ${problems.join("; ")}`,
      context.now(),
    );
    throw new TenantError(
      "mismatch",
      `Dual's template is not the one this app asked for (${problems.join("; ")}). Nothing more is written.`,
      409,
    );
  }

  const digest = templateDigest(read, policy);

  if (
    !(await setTemplatePin(context.database, agreement.envelopeId, {
      now: context.now(),
      templateId,
      templateSha256: digest,
    }))
  ) {
    throw new TenantError(
      "mismatch",
      "This agreement is already pinned to a different template. Stop and investigate.",
      409,
    );
  }

  await confirmTenantWrite(
    context.database,
    write,
    {
      facts: {
        owner: read.owner?.toLowerCase() ?? null,
        template_id: templateId,
        template_sha256: digest,
      },
      resultId: templateId,
    },
    context.now(),
  );
}

/** Finds the agreement's template by its unique name. Null when unreadable. */
async function templateByName(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
): Promise<string[] | null> {
  const outcome = await withSession(
    context,
    presence,
    "findTemplates",
    { query: { limit: "2", name: agreement.templateName } },
    { read: true },
  );

  if (outcome.kind !== "ok") {
    return null;
  }

  return parseTemplateList(outcome.json)
    .filter((template) => template.name === agreement.templateName)
    .map((template) => template.id);
}

/** Settles a template write whose answer was lost, by its unique name. */
async function settleLostTemplate(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
  write: TenantWrite,
): Promise<"found" | "none"> {
  const found = await templateByName(context, presence, agreement);

  if (found === null) {
    throw new TenantError(
      "dual_uncertain",
      "Whether Dual made this agreement's template is not known yet. Nothing was sent again; check again in a moment.",
      503,
    );
  }

  if (found.length > 1) {
    throw new TenantError(
      "mismatch",
      "Dual lists more than one template under this agreement's name. Stop and investigate.",
      409,
    );
  }

  const [templateId] = found;

  if (!templateId) {
    await settleTenantWriteNotApplied(
      context.database,
      write,
      "Reading back shows Dual made no template.",
      context.now(),
    );

    return "none";
  }

  await nameTenantResult(
    context.database,
    write,
    { resultId: templateId },
    context.now(),
  );
  await verifyTemplate(context, presence, agreement, write, templateId);

  return "found";
}

export async function ensureTemplate(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
): Promise<TenantAgreement> {
  const { database } = context;

  // Refused before anything is read or written, for a record this version
  // cannot account for.
  tenantRecordOf(agreement);

  const previous = latestWrite(
    await readTenantWrites(database, agreement.envelopeId),
    "template",
  );

  if (previous?.settled === "confirmed" && agreement.templateId) {
    return agreement;
  }

  if (previous && previous.settled === null && previous.dispatch !== "rejected") {
    if (previous.dispatch === "none") {
      await abandonTenantWrite(database, previous, "Never sent.", context.now());
    } else if (previous.dispatch === "accepted" && previous.resultId) {
      await verifyTemplate(context, presence, agreement, previous, previous.resultId);

      return (await readTenantAgreement(database, agreement.envelopeId))!;
    } else if (
      (await settleLostTemplate(context, presence, agreement, previous)) ===
      "found"
    ) {
      return (await readTenantAgreement(database, agreement.envelopeId))!;
    }
  }

  const body = templateDefinition(agreement);
  const write = await openTenantWrite(database, {
    credential: "session",
    envelopeId: agreement.envelopeId,
    now: context.now(),
    requestSha256: sha256Hex(canonicalJson(body)),
    step: "template",
  });

  if (!write || !(await claimTenantWrite(database, write, context.now()))) {
    throw new TenantError(
      "conflict",
      "Another request is creating this agreement's template right now.",
      409,
    );
  }

  const outcome = await withSession(
    context,
    presence,
    "createTemplate",
    { body },
    { read: false },
  );
  const at = context.now();

  if (outcome.kind === "ok") {
    let templateId: string | null = null;

    try {
      templateId = parseCreatedId(outcome.json, "a new template");
    } catch {
      templateId = null;
    }

    await recordTenantDispatch(
      database,
      write,
      {
        dispatch: templateId ? "accepted" : "uncertain",
        httpStatus: outcome.status,
        problem: templateId ? null : "the answer could not be read",
        resultId: templateId,
      },
      at,
    );

    if (templateId) {
      await verifyTemplate(context, presence, agreement, write, templateId);
    } else {
      await settleLostTemplate(context, presence, agreement, {
        ...write,
        dispatch: "uncertain",
      });
    }

    return (await readTenantAgreement(database, agreement.envelopeId))!;
  }

  if (outcome.kind === "uncertain") {
    await recordTenantDispatch(
      database,
      write,
      {
        dispatch: "uncertain",
        httpStatus: outcome.status,
        problem: "the answer was lost",
        resultId: null,
      },
      at,
    );

    if (
      (await settleLostTemplate(context, presence, agreement, {
        ...write,
        dispatch: "uncertain",
      })) === "found"
    ) {
      return (await readTenantAgreement(database, agreement.envelopeId))!;
    }

    throw outcomeError(outcome, "creating the agreement's template");
  }

  // A definite no: Dual made nothing.
  await recordTenantDispatch(
    database,
    write,
    {
      dispatch: "rejected",
      httpStatus: outcome.status,
      problem: `HTTP ${String(outcome.status ?? "none")}`,
      resultId: null,
    },
    at,
  );
  await settleTenantWriteNotApplied(database, write, "Dual made no template.", at);
  throw outcomeError(outcome, "creating the agreement's template");
}

// ---------------------------------------------------------------- stages

export type StageSettlement =
  "confirmed" | "mismatch" | "not_applied" | "pending" | "unknown";

/** The snapshot a stage writes, from what is already confirmed. */
export function stageSnapshotFor(
  agreement: TenantAgreement,
  stage: TenantStage,
  hashes: {
    final_sha256?: string;
    first_sha256?: string;
    second_sha256?: string;
  },
) {
  return buildTenantSnapshot(
    {
      businessRef: agreement.businessRef,
      organizationId: agreement.organizationId,
    },
    stage,
    {
      manifest_sha256: agreement.manifestSha256,
      source_sha256: agreement.sourceSha256,
      ...hashes,
    },
  );
}

/** owner-update-v2: the snapshot a stage writes, from what is already confirmed. */
export function v2StageSnapshotFor(
  agreement: TenantAgreement,
  stage: TenantV2Stage,
  values: { evidence?: string; final?: string; previous?: string },
): TenantV2Snapshot {
  const record = tenantRecordOf(agreement);

  if (record.version !== 2) {
    throw new TenantError(
      "mismatch",
      "This agreement is not recorded under owner-update-v2.",
      409,
    );
  }

  return buildTenantV2Snapshot(
    {
      agreementType: frozenAgreementType(agreement.manifest),
      businessRef: agreement.businessRef,
      manifestSha256: agreement.manifestSha256,
      organizationId: agreement.organizationId,
      signerCount: record.signerCount,
      signerAssurance: frozenAssurance(agreement.manifest),
      routingPlan: routingPlanOf(record.routing),
      correction: frozenCorrectionOf(agreement.manifest),
      predecessor: predecessorOf(agreement.manifest),
      sourceSha256: agreement.sourceSha256,
    },
    stage,
    values,
  );
}

/** The issued snapshot of an agreement, in its own convention. */
export function issuedSnapshotFor(agreement: TenantAgreement): StageSnapshot {
  return tenantRecordOf(agreement).version === 2
    ? v2StageSnapshotFor(agreement, "issued", {})
    : stageSnapshotFor(agreement, "issued", {});
}

/** A stage of this agreement's own convention, or a refusal. */
function assertStageOf(record: TenantRecordShape, stage: string): AnyTenantStage {
  if (!(record.stages as readonly string[]).includes(stage)) {
    throw new TenantError(
      "mismatch",
      `${stage} is not a stage of this agreement's record. Nothing is written for it; stop and investigate.`,
      409,
    );
  }

  return stage as AnyTenantStage;
}

/** The owner rule's read-back of a stage, for an agreement of this record. */
function ownerRuleOf(record: TenantRecordShape, confirmed: HistoryRow[]) {
  return { confirmed, historyLimit: historyLimitFor(record.stages.length) };
}

function nextStateHashOf(write: TenantWrite | null): string | null {
  const value = write?.facts?.next_state_hash;

  return typeof value === "string" && value !== "" ? value : null;
}

/** A confirmed stage's change, as the object's public history must list it. */
function historyRowOf(write: TenantWrite | null): HistoryRow | null {
  if (write?.settled !== "confirmed" || !write.resultId) {
    return null;
  }

  const facts = write.facts ?? {};
  const text = (key: string) =>
    typeof facts[key] === "string" && facts[key] !== ""
      ? (facts[key] as string)
      : null;

  return {
    actionId: write.resultId,
    name: write.step === "issued" ? "mint" : "update",
    nextStateHash: text("next_state_hash"),
    prevStateHash: text("prev_state_hash"),
    stateChangeId: text("state_change_id"),
  };
}

/**
 * owner-update-v1 and v2: the stages confirmed before `stage`, in the
 * agreement's own list of stages, oldest first, as the object's history must
 * list them. Null while one of them is not confirmed.
 */
function confirmedRowsBefore(
  writes: readonly TenantWrite[],
  stages: readonly AnyTenantStage[],
  stage: AnyTenantStage,
): HistoryRow[] | null {
  const rows: HistoryRow[] = [];
  const index = stages.indexOf(stage);

  if (index === -1) {
    return null;
  }

  for (const earlier of stages.slice(0, index)) {
    const row = historyRowOf(latestWrite(writes, earlier));

    if (!row) {
      return null;
    }

    rows.push(row);
  }

  return rows;
}

/**
 * Settles one stage's write by reading only: names a lost action by its
 * explicit number, then reads the stage back exactly. Never sends.
 */
export async function settleStageWrite(
  context: TenantContext,
  agreement: TenantAgreement,
  write: TenantWrite,
): Promise<StageSettlement> {
  const { database } = context;
  // Refused here, before anything is read, for a policy this app does not
  // know, a record that does not match its policy, or a stage that is not
  // one of its own.
  const record = tenantRecordOf(agreement);
  const stage = assertStageOf(record, write.step);
  const ownerRule = isOwnerRulePolicy(record.policy);

  if (write.settled === "confirmed") {
    return "confirmed";
  }

  if (write.settled === "not_applied") {
    return "not_applied";
  }

  if (write.dispatch === "none") {
    await abandonTenantWrite(database, write, "Never sent.", context.now());
    return "not_applied";
  }

  if (!write.snapshot || write.nonce === null || !agreement.templateId) {
    await noteTenantWriteProblem(
      database,
      write,
      "the journal entry is incomplete",
      context.now(),
    );
    return "mismatch";
  }

  let actionId = write.resultId;
  let objectId = write.objectId ?? agreement.objectId;

  if (!actionId) {
    if (write.dispatch === "rejected") {
      const refusal = refusalOf(write);

      await settleTenantWriteNotApplied(
        database,
        write,
        refusal ? describeRefusal(refusal, write.credential) : "Dual refused it.",
        context.now(),
      );
      return "not_applied";
    }

    const lost = await settleLostAction(context, {
      nonce: write.nonce,
      objectId: stage === "issued" ? null : objectId,
      owner: agreement.ownerAddress,
      snapshot: nativeSnapshotFor(agreement, write.snapshot, workspaceNetwork(context.transport.bases)),
      stage,
      templateId: agreement.templateId,
    });

    if (lost.state === "not_applied") {
      await settleTenantWriteNotApplied(
        database,
        write,
        `Settled by reading: ${lost.reason}.`,
        context.now(),
      );
      return "not_applied";
    }

    if (lost.state === "unknown") {
      await noteTenantWriteProblem(
        database,
        write,
        `not settled yet: ${lost.reason}`,
        context.now(),
      );
      return "unknown";
    }

    actionId = lost.entry.id;
    objectId =
      stage === "issued" ? (lost.entry.affected[0]?.id ?? null) : objectId;
    await nameTenantResult(
      database,
      write,
      { objectId, resultId: actionId },
      context.now(),
    );
  }

  if (stage === "issued" && !objectId) {
    // The mint's answer did not name the object: its action log does.
    const log = await readActionLog(context, actionId);
    const affected =
      log.state === "ok" && log.data.length === 1
        ? log.data[0]!.affected
        : null;

    objectId = affected?.length === 1 ? affected[0]!.id : null;

    if (!objectId) {
      await noteTenantWriteProblem(
        database,
        write,
        "the minted object is not known yet",
        context.now(),
      );
      return "unknown";
    }

    await nameTenantResult(
      database,
      write,
      { objectId, resultId: actionId },
      context.now(),
    );
  }

  if (!objectId) {
    return "unknown";
  }

  if (stage === "issued") {
    await setTenantOnce(
      database,
      agreement.envelopeId,
      "object_id",
      objectId,
      context.now(),
    );

    const pinned = (await readTenantAgreement(database, agreement.envelopeId))
      ?.objectId;

    if (pinned !== objectId) {
      await noteTenantWriteProblem(
        database,
        write,
        "the agreement is already pinned to a different object",
        context.now(),
      );
      return "mismatch";
    }
  }

  const writes = await readTenantWrites(database, agreement.envelopeId);
  const previousStage = previousStageIn(record.stages, stage);
  const previous = previousStage ? latestWrite(writes, previousStage) : null;

  if (previousStage && previous?.settled !== "confirmed") {
    return "unknown";
  }

  const confirmedRows = ownerRule
    ? confirmedRowsBefore(writes, record.stages, stage)
    : null;

  if (ownerRule && !confirmedRows) {
    return "unknown";
  }

  const readback = await readBackStage(context, {
    actionId,
    nonce: write.nonce,
    objectId,
    organizationId: agreement.organizationId,
    owner: agreement.ownerAddress,
    ownerRule: confirmedRows ? ownerRuleOf(record, confirmedRows) : null,
    previousNextStateHash: nextStateHashOf(previous),
    snapshot: nativeSnapshotFor(agreement, write.snapshot, workspaceNetwork(context.transport.bases)),
    stage,
    templateId: agreement.templateId,
  });

  if (readback.state === "confirmed") {
    await confirmTenantWrite(
      database,
      write,
      { facts: readback.facts, resultId: actionId },
      context.now(),
    );
    return "confirmed";
  }

  await noteTenantWriteProblem(
    database,
    write,
    `${readback.state === "pending" ? "not settled yet" : readback.state}: ${readback.problems.join("; ")}`,
    context.now(),
  );

  return readback.state === "unreadable" ? "unknown" : readback.state;
}

/** Reads a stage back for a bounded time, until it settles one way or another. */
export async function settleWithin(
  context: TenantContext,
  agreement: TenantAgreement,
  step: AnyTenantStage,
): Promise<StageSettlement> {
  assertStageOf(tenantRecordOf(agreement), step);

  let result: StageSettlement = "unknown";

  for (const delay of [0, ...context.settleDelaysMs]) {
    if (!hasTenantWorkTime(context, delay)) break;
    if (delay > 0) {
      await context.sleep(delay);
    }

    const write = latestWrite(
      await readTenantWrites(context.database, agreement.envelopeId),
      step,
    );

    if (!write) {
      return "not_applied";
    }

    const current =
      (await readTenantAgreement(context.database, agreement.envelopeId)) ??
      agreement;

    result = await settleStageWrite(context, current, write);

    if (result !== "pending" && result !== "unknown") {
      return result;
    }
  }

  return result;
}

// What a stage's confirmation recorded of Dual's receipt; read again, it must
// be the same.
const RECEIPT_FACTS = [
  "account",
  "action_id",
  "next_state_hash",
  "nonce",
  "object_nonce",
  "prev_state_hash",
  "state_change_id",
] as const;

export type Recheck =
  | { ok: true }
  /** definite: Dual shows something else, not merely not yet or not now. */
  | { definite: boolean; ok: false; problems: string[] };

/**
 * owner-update-v1 and v2: reads a confirmed stage back again, afresh and
 * exactly as it was confirmed: the object still where that stage's write
 * left it, held by the sender's account; the template still the owner rule;
 * the object's whole public history exactly the writes so far; and the
 * action's receipt the one journalled. Run before the next stage is
 * journalled and sent, and before anything is released on the stage's
 * strength. Never sends.
 */
export async function recheckStage(
  context: TenantContext,
  agreement: TenantAgreement,
  stage: AnyTenantStage,
  database: DbExecutor = context.database,
): Promise<Recheck> {
  const record = tenantRecordOf(agreement);

  assertStageOf(record, stage);

  const writes = await readTenantWrites(database, agreement.envelopeId);
  const write = latestWrite(writes, stage);
  const confirmedRows = confirmedRowsBefore(writes, record.stages, stage);
  const previous = previousStageIn(record.stages, stage);

  if (
    write?.settled !== "confirmed" ||
    !write.resultId ||
    !write.snapshot ||
    !confirmedRows ||
    !agreement.objectId ||
    !agreement.templateId
  ) {
    return {
      definite: false,
      ok: false,
      problems: [`${stage} is not confirmed here yet`],
    };
  }

  const readback = await readBackStage(context, {
    actionId: write.resultId,
    nonce: write.nonce,
    objectId: agreement.objectId,
    organizationId: agreement.organizationId,
    owner: agreement.ownerAddress,
    ownerRule: ownerRuleOf(record, confirmedRows),
    previousNextStateHash: previous
      ? nextStateHashOf(latestWrite(writes, previous))
      : null,
    snapshot: nativeSnapshotFor(agreement, write.snapshot, workspaceNetwork(context.transport.bases)),
    stage,
    templateId: agreement.templateId,
  });

  if (readback.state !== "confirmed") {
    return {
      definite: readback.state === "mismatch",
      ok: false,
      problems: readback.problems,
    };
  }

  const kept = write.facts ?? {};
  const diverged = RECEIPT_FACTS.filter(
    (key) => (kept[key] ?? null) !== (readback.facts[key] ?? null),
  );

  if (diverged.length > 0) {
    return {
      definite: true,
      ok: false,
      problems: [
        `Dual's receipt for ${stage} is not the one journalled when it was confirmed (${diverged.join(", ")})`,
      ],
    };
  }

  return { ok: true };
}

/**
 * owner-update-v1 and v2, before the mint: the template, read afresh on its
 * public route, is still exactly the owner rule, for one object, with none
 * made yet. Throws otherwise: the sender is present to see why.
 */
async function freshTemplate(
  context: TenantContext,
  agreement: TenantAgreement,
): Promise<"ok"> {
  const read = await readPublicTemplate(context, agreement.templateId!);

  if (read.state !== "ok") {
    throw new TenantError(
      "dual_unavailable",
      `The agreement's template could not be read before the mint (${read.reason}). Nothing was sent; check again in a moment.`,
      503,
    );
  }

  const problems = templateProblems(
    read.data,
    {
      businessRef: agreement.businessRef,
      id: agreement.templateId!,
      name: agreement.templateName,
      owner: agreement.ownerAddress,
      policy: tenantPolicyOf(agreement),
      nativeMode: agreement.nativeMode,
      manifest: agreement.manifest,
    },
    { publicView: true },
  );

  if (problems.length > 0) {
    throw new TenantError(
      "mismatch",
      `The agreement's template is no longer the one this app made (${problems.join("; ")}). Nothing was minted; stop and investigate.`,
      409,
    );
  }

  return "ok";
}

/** A stage written after the sender left, refused: and what happens now. */
function stageRefused(
  stage: AnyTenantStage,
  refusal: TenantRefusal,
  credential: "authority" | "session",
): TenantError {
  const permanent = isPermanentRefusal(refusal, credential);
  const next = !permanent
    ? credential === "authority"
      ? "It is sent again shortly."
      : "Try again in a moment."
    : credential === "authority"
      ? "It is not sent again by itself: the sender can submit it from the agreement's page."
      : "It is held and not sent again; this needs investigating.";

  return new TenantError(
    permanent ? "dual_refused" : "dual_unavailable",
    `Recording ${stage} on Dual was refused, and nothing was recorded. ${describeRefusal(refusal, credential)}. ${next}`,
    refusal.status === 429 ? 429 : permanent ? 409 : 503,
  );
}

/**
 * Sends one stage's action, once: explicit number, journalled first. The
 * caller has checked everything the stage depends on.
 *
 * "busy": another attempt is open, or the stage is already confirmed (a
 * worker acting on what it read before then). "mismatch" and "unknown" come
 * only from `preflight`. Neither journals nor sends anything.
 */
export async function dispatchStage(
  context: TenantContext,
  agreement: TenantAgreement,
  input: {
    credential: TenantCredential;
    /**
     * For a submission that follows a refusal: the number that attempt was
     * prepared at. Dual's number for an account never goes back.
     */
    minimumNonce?: number | null;
    /**
     * owner-update-v1 and v2: run once Dual has prepared the action at the
     * sender account's current number, and before anything is journalled or
     * sent. Whatever that account does after this (a permit, say) takes
     * that very number, so this action could no longer run. Anything but
     * "ok" stops here.
     */
    preflight?: () => Promise<"mismatch" | "ok" | "unknown">;
    stage: AnyTenantStage;
    snapshot: StageSnapshot;
  },
): Promise<"busy" | "mismatch" | "sent" | "unknown"> {
  const { database } = context;

  // Nothing is prepared, journalled or sent for a record this version cannot
  // account for, or for a stage that is not one of its own.
  assertStageOf(tenantRecordOf(agreement), input.stage);

  const credential = input.credential.kind === "session" ? "session" : "authority";
  const nativeSnapshot = nativeSnapshotFor(agreement, input.snapshot, workspaceNetwork(context.transport.bases));
  const action: ActionRequest =
    input.stage === "issued"
      ? mintAction({ snapshot: nativeSnapshot, templateId: agreement.templateId! })
      : updateAction({ objectId: agreement.objectId!, snapshot: nativeSnapshot });
  const prepared = await prepareExplicit(
    context,
    input.credential,
    action,
    agreement.ownerAddress,
  );
  const { nonce } = prepared;

  if (
    input.minimumNonce !== undefined &&
    input.minimumNonce !== null &&
    nonce < input.minimumNonce
  ) {
    throw new TenantError(
      "mismatch",
      "Dual's action number for the sender account is lower than when this stage was refused. Nothing was sent; stop and investigate.",
      409,
    );
  }

  if (input.preflight) {
    const standing = await input.preflight();

    if (standing !== "ok") {
      return standing;
    }
  }

  if (!hasTenantWorkTime(context)) return "unknown";

  const body = { action: prepared.action, nonce };
  const write = await openTenantWrite(database, {
    credential,
    dataHash: tenantDataHash(nativeSnapshot),
    envelopeId: agreement.envelopeId,
    nonce,
    now: context.now(),
    requestSha256: sha256Hex(canonicalJson(body)),
    snapshot: input.snapshot,
    step: input.stage,
  });

  if (!write) {
    return "busy";
  }

  if (!(await claimTenantWrite(database, write, context.now()))) {
    // Never sent, and closed so that it stands for nothing.
    await abandonTenantWrite(
      database,
      write,
      "Never sent: another attempt at this stage is confirmed or under way.",
      context.now(),
    );

    return "busy";
  }

  // The one request. Never sent again, whatever the answer.
  const outcome = await callTenantDual(
    "executeAction",
    { body, credential: input.credential },
    context.transport,
  );
  const at = context.now();

  if (outcome.kind === "ok") {
    let executed: ReturnType<typeof parseExecuted> | null = null;

    try {
      executed = parseExecuted(outcome.json);
    } catch {
      executed = null;
    }

    if (executed && input.stage === "issued" && executed.objectIds.length > 1) {
      await recordTenantDispatch(
        database,
        write,
        {
          dispatch: "accepted",
          httpStatus: outcome.status,
          problem: "the mint reports more than one object",
          resultId: executed.actionId,
        },
        at,
      );

      throw new TenantError(
        "mismatch",
        "Dual reports more than one object for this agreement's mint. Nothing more is written; stop and investigate.",
        409,
      );
    }

    await recordTenantDispatch(
      database,
      write,
      executed
        ? {
            dispatch: "accepted",
            httpStatus: outcome.status,
            objectId: executed.objectIds[0] ?? null,
            problem: null,
            resultId: executed.actionId,
          }
        : {
            dispatch: "uncertain",
            httpStatus: outcome.status,
            problem: "the answer could not be read",
            resultId: null,
          },
      at,
    );

    return "sent";
  }

  if (outcome.kind === "uncertain") {
    await recordTenantDispatch(
      database,
      write,
      {
        dispatch: "uncertain",
        httpStatus: outcome.status,
        problem: "the answer was lost",
        resultId: null,
      },
      at,
    );

    return "sent";
  }

  // A definite no (refused, unauthenticated, rate limited, not taken):
  // nothing happened, and the explicit number would refuse a repeat anyway.
  // Kept as labels only (see TENANT_REFUSAL_REASONS); whether and how it may
  // be sent again is decided from them (stageHold), never by sending to see.
  const refusal: TenantRefusal = {
    code: outcome.code,
    reason: outcome.reason ?? "unstated",
    requestId:
      outcome.requestId && DUAL_REQUEST_ID_PATTERN.test(outcome.requestId)
        ? outcome.requestId
        : null,
    status: outcome.status,
  };
  const problem = describeRefusal(refusal, credential);

  await recordTenantDispatch(
    database,
    write,
    {
      dispatch: "rejected",
      httpStatus: outcome.status,
      problem,
      refusal,
      resultId: null,
    },
    at,
  );
  await settleTenantWriteNotApplied(database, write, problem, at);

  if (input.stage === "issued") {
    throw outcomeError(outcome, `recording ${input.stage} on Dual`);
  }

  throw stageRefused(input.stage, refusal, credential);
}

// ---------------------------------------------------------------- record

export type RecordResult = {
  businessRef: string;
  issued: StageSettlement;
};

/** "Record on Dual": everything up to and including the mint, sender present. */
export async function recordAgreement(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  reviewedDraftSha256?: string,
  kickoff?: KickoffTerms,
): Promise<RecordResult> {
  const live = workspaceNetwork(context.transport.bases) === "mainnet";
  if (live && (!reviewedDraftSha256 || !/^[0-9a-f]{64}$/.test(reviewedDraftSha256))) {
    throw new TenantError("not_ready", "Review and approve this agreement’s real Mainnet network fees first.", 409);
  }
  if (live) {
    const organizationId = presence.workspace.organizationId;
    // The exception permits the exact reviewed kickoff. deriveAgreement
    // recomputes this digest under the draft lock before any record is frozen.
    const singleAgreementAllowed = kickoff !== undefined &&
      mainnetSingleAgreementAllowed(organizationId, envelopeId, reviewedDraftSha256);
    if (!singleAgreementAllowed && !mainnetPilotOrganizationAllowed(organizationId)) {
      throw new TenantError("not_ready", "This Mainnet installation is limited to its pilot organization.", 403);
    }
    if (
      (!singleAgreementAllowed && !mainnetDeliveryEnabled()) ||
      !(await mainnetInvitationSenderConfigured(singleAgreementAllowed))
    ) {
      throw new TenantError("not_ready", "Connect an invitation sender before approving Mainnet fees.", 409);
    }
  }
  await requireTenantTables(context.database);

  const envelope = await requireTenantEnvelope(
    context.database,
    presence.workspace.id,
    envelopeId,
  );

  if (envelope.status !== "draft") {
    throw new TenantError(
      "conflict",
      "This agreement was already sent; its record on Dual goes on by itself.",
      409,
    );
  }

  // A draft of a convention this version does not know is never recorded,
  // and nothing of an agreement it cannot account for is touched.
  if (draftRecordVersionOf(envelope.recordVersion) === 2) {
    await requireTenantV2Tables(context.database);
  }

  const before = await readOwnTenantAgreement(
    context.database,
    presence.workspace.id,
    envelopeId,
  );

  if (before) {
    tenantRecordOf(before);
  }

  if (kickoff && (await readStoredSettings(context.database))?.part11Mode) {
    throw new TenantError("not_ready", "Workspace agreements cannot start invitations while this installation is in Part 11 mode.", 409);
  }
  const proved = await proveSender(context, presence, { allowLegacyMainnetOwner: true });

  // Funded before anything is written: the record's actions are paid from
  // the organization's Sandbox balance, and nothing else of it is used.
  const balance = await withSession(
    context,
    presence,
    "readBalance",
    { params: { organizationId: presence.workspace.organizationId } },
    { read: true },
  );

  if (balance.kind !== "ok") {
    throw outcomeError(balance, "reading the organization's balance");
  }

  if (parseBalanceAmount(balance.json) <= BigInt(0)) {
    throw new TenantError(
      "not_ready",
      live ? "This organization needs a positive Mainnet balance to record an agreement." :
      "Your organization has no test DUAL to pay for the record. Claim from the Sandbox faucet on the Funding page first. Nothing was written.",
      409,
    );
  }

  let agreement = await deriveAgreement(context, presence, proved, envelopeId, reviewedDraftSha256, kickoff);
  context = await authorizedAgreementContext(context, agreement);

  const requireKickoffTime = () => {
    if (kickoff && !hasTenantWorkTime(context)) {
      throw new TenantError("dual_unavailable", "Recording took longer than expected. Check the saved agreement before resuming recording.", 503);
    }
  };
  requireKickoffTime();
  agreement = await ensureTemplate(context, presence, agreement);

  if (kickoff) {
    requireKickoffTime();
    // Use the normal lifecycle key while the authorizing owner is present.
    // Only the agreement key survives the request, never the owner's session.
    const closes = kickoff.closureDeadline ?? deadlineFromDays(Math.floor(context.now() / 1000), kickoff.expiresInDays);
    agreement = await ensureAuthority(context, presence, agreement, { deadlineMs: closes * 1000 });
  }

  const writes = await readTenantWrites(context.database, envelopeId);
  const previous = latestWrite(writes, "issued");

  if (previous?.settled === "confirmed") {
    return { businessRef: agreement.businessRef, issued: "confirmed" };
  }

  if (previous && previous.settled === null && previous.dispatch !== "rejected") {
    const settled = await settleWithin(context, agreement, "issued");

    if (settled !== "not_applied") {
      return { businessRef: agreement.businessRef, issued: settled };
    }

    agreement = (await readTenantAgreement(context.database, envelopeId))!;
  }

  if (agreement.objectId) {
    // An object exists for this agreement already: one template, one
    // object. It is never minted again.
    throw new TenantError(
      "mismatch",
      "This agreement already has its object on Dual. Nothing is minted twice.",
      409,
    );
  }

  const current = agreement;
  requireKickoffTime();
  const sent = await dispatchStage(context, agreement, {
    credential: sessionCredential(presence),
    preflight: isOwnerRulePolicy(tenantPolicyOf(agreement))
      ? () => freshTemplate(context, current)
      : undefined,
    snapshot: issuedSnapshotFor(agreement),
    stage: "issued",
  });

  if (sent !== "sent") {
    requireKickoffTime();
    throw new TenantError(
      "conflict",
      "Another request is recording this agreement right now.",
      409,
    );
  }

  return {
    businessRef: agreement.businessRef,
    issued: await settleWithin(context, agreement, "issued"),
  };
}

/** Whether a mint, as it stands on Dual now, is still exactly the issued stage. */
export async function readIssuedNow(
  context: TenantContext,
  agreement: TenantAgreement,
): Promise<{ ok: true } | { ok: false; problems: string[] }> {
  const write = latestWrite(
    await readTenantWrites(context.database, agreement.envelopeId),
    "issued",
  );

  if (
    !write ||
    write.settled !== "confirmed" ||
    !write.resultId ||
    !write.snapshot ||
    !agreement.objectId ||
    !agreement.templateId
  ) {
    return { ok: false, problems: ["the mint is not confirmed on Dual yet"] };
  }

  if (isOwnerRulePolicy(tenantPolicyOf(agreement))) {
    // Its whole history too: exactly the mint, nothing since.
    const recheck = await recheckStage(context, agreement, "issued");

    return recheck.ok ? { ok: true } : { ok: false, problems: recheck.problems };
  }

  const readback = await readBackStage(context, {
    actionId: write.resultId,
    nonce: write.nonce,
    objectId: agreement.objectId,
    organizationId: agreement.organizationId,
    owner: agreement.ownerAddress,
    previousNextStateHash: null,
    snapshot: nativeSnapshotFor(agreement, write.snapshot, workspaceNetwork(context.transport.bases)),
    stage: "issued",
    templateId: agreement.templateId,
  });

  return readback.state === "confirmed"
    ? { ok: true }
    : { ok: false, problems: readback.problems };
}

/** For tests and the agreement page: the template's public view, parsed. */
export async function readTemplateNow(
  context: TenantContext,
  templateId: string,
) {
  const outcome = await callTenantDual(
    "publicTemplate",
    { credential: { kind: "none" }, params: { templateId } },
    context.transport,
  );

  return outcome.kind === "ok" ? parsePublicTemplate(outcome.json) : null;
}
