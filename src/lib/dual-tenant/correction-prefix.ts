import { workspaceNetwork, type WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { readFacts, evidenceSalt, guestV2EvidenceBytes } from "./agreement.ts";
import { nativeSnapshotFor } from "./private-fingerprint.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import type { DbExecutor } from "../db/connection.ts";
import type { TenantContext } from "./context.ts";
import { actionProblems, readActionLog } from "./ledger.ts";
import { signedStageOf, tenantRecordOf, TenantError } from "./protocol.ts";
import {
  issuedSnapshotFor,
  recheckStage,
  v2StageSnapshotFor,
} from "./record.ts";
import { sha256Hex, tenantDataHash } from "./snapshot.ts";
import {
  latestWrite,
  readSignerEvidence,
  readTenantInvitations,
  readTenantWrites,
  type TenantAgreement,
} from "./store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

const mismatch = () =>
  new TenantError(
    "conflict",
    "A guest has already signed. Check the original signatures on Dual before correcting a pending guest.",
    409,
  );

export async function readCorrectionPrefix(
  db: DbExecutor,
  agreement: TenantAgreement,
  count: number,
  network: WorkspaceNetwork = "sandbox",
) {
  const record = tenantRecordOf(agreement);
  if (
    count &&
    (record.version !== 2 ||
      count >= record.signerCount ||
      frozenCorrectionOf(agreement.manifest))
  )
    throw mismatch();
  const writes = await readTenantWrites(db, agreement.envelopeId);
  const stages = record.stages.slice(0, count + 1);
  if (
    writes.some(
      (w) =>
        record.stages.some((s) => s === w.step) &&
        ((w.settled === null && !["none", "rejected"].includes(w.dispatch)) ||
          (w.settled === "confirmed" && !stages.some((s) => s === w.step))),
    )
  )
    throw mismatch();
  const entries = [];
  let previous = "";
  for (const [index, stage] of stages.entries()) {
    const write = latestWrite(writes, stage);
    const proof = index
      ? await readSignerEvidence(db, agreement.envelopeId, index)
      : null;
    if (
      index &&
      (!proof ||
        proof.stage !== signedStageOf(index) ||
        proof.evidenceSha256 !== sha256Hex(proof.evidence))
    )
      throw mismatch();
    const expected = proof
      ? v2StageSnapshotFor(agreement, signedStageOf(index), {
          evidence: proof.evidenceSha256,
          previous: previous || undefined,
        })
      : issuedSnapshotFor(agreement);
    if (
      !write?.resultId ||
      write.settled !== "confirmed" ||
      !write.snapshot ||
      write.dataHash !== tenantDataHash(nativeSnapshotFor(agreement, expected, network)) ||
      canonicalJson(expected) !== canonicalJson(write.snapshot)
    )
      throw mismatch();
    previous = proof?.evidenceSha256 ?? "";
    entries.push({
      stage,
      write,
      proof,
      actionId: write.resultId,
      evidence: previous,
      snapshot: expected,
    });
  }
  return entries;
}

/** The object's current state can only show the last stage. Verify its whole history,
 * then retrieve the actual action and original salted snapshot commitment for every earlier stage. */
export async function proveCorrectionPrefix(
  context: TenantContext,
  agreement: TenantAgreement,
  count: number,
) {
  const entries = await readCorrectionPrefix(
    context.database,
    agreement,
    count,
    workspaceNetwork(context.transport.bases),
  );
  if (
    !agreement.objectId ||
    !agreement.templateId ||
    !(await recheckStage(context, agreement, entries.at(-1)!.stage)).ok
  )
    throw mismatch();
  const inputs = count
    ? await Promise.all([
        readFacts(context.database, agreement.envelopeId),
        readTenantInvitations(context.database, agreement.envelopeId),
      ])
    : null;
  for (const [index, entry] of entries.entries()) {
    if (index && inputs) {
      const [facts, invitations] = inputs;
      const invitation = invitations.find(
        (invite) => invite.position === index,
      );
      const salt = evidenceSalt(entry.proof?.evidence ?? null);
      if (
        !entry.proof ||
        !salt ||
        !invitation ||
        entry.proof.signerId !== facts.signers[index - 1]?.id
      )
        throw mismatch();
      const rebuilt = await guestV2EvidenceBytes({
        agreement,
        database: context.database,
        facts,
        invitation,
        issuedActionId: entries[0]!.actionId,
        position: index,
        predecessorSha256: entries[index - 1]!.evidence,
        salt,
        storage: context.storage(),
      });
      if (!rebuilt.equals(entry.proof.evidence)) throw mismatch();
    }
    const logs = await readActionLog(context, entry.actionId);
    const log =
      logs.state === "ok" && logs.data.length === 1 ? logs.data[0] : null;
    const facts = entry.write.facts;
    if (
      !log ||
      log.status !== "completed" ||
      !facts ||
      actionProblems(log, {
        actionId: entry.actionId,
        nonce: entry.write.nonce,
        objectId: agreement.objectId,
        owner: agreement.ownerAddress,
        organizationId: agreement.organizationId,
        templateId: agreement.templateId,
        stage: entry.stage,
        snapshot: nativeSnapshotFor(agreement, entry.snapshot, workspaceNetwork(context.transport.bases)),
        previousNextStateHash: index
          ? String(entries[index - 1]!.write.facts?.next_state_hash)
          : null,
      }).length ||
      log.affected[0]?.stateChangeId !== facts.state_change_id ||
      log.affected[0]?.nextStateHash !== facts.next_state_hash
    )
      throw mismatch();
  }
  return entries;
}
