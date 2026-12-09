import { sha256, documentReferencePattern } from "./receipt.mjs";
import { sameIssuerWallet } from "./issuer-directory.mjs";

const unavailable = { status: "unavailable" };
const id = /^[a-f0-9]{24}$/;
const digest = /^[a-f0-9]{64}$/;
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));

// Fixed field order matches canonicalJson in the issuer. Build the commitment
// from the verified mint and recipient-visible transition, never a supplied hash alone.
function expectedCommitment(reference, anchor, fingerprint, proof) {
  let replacement = null;
  if (proof.status === "replaced") {
    const next = proof.commitment?.replacement;
    if (
      !next ||
      next.reference !== proof.replacementReference ||
      !documentReferencePattern.test(next.reference) ||
      next.reference === reference ||
      !id.test(next.issuanceActionId) ||
      !id.test(next.objectId) ||
      next.objectId === anchor.objectId ||
      !digest.test(next.documentFingerprint)
    )
      return null;
    replacement = {
      documentFingerprint: next.documentFingerprint,
      issuanceActionId: next.issuanceActionId,
      objectId: next.objectId,
      reference: next.reference,
    };
  } else if (
    proof.status !== "withdrawn" ||
    proof.replacementReference ||
    proof.commitment?.replacement !== null
  ) {
    return null;
  }
  return {
    documentFingerprint: fingerprint,
    issuanceActionId: anchor.actionId,
    objectId: anchor.objectId,
    reference,
    replacement,
    schema: "signudoc-document-status-v1",
    status: proof.status,
  };
}

export async function verifyCurrentStatus({
  reference,
  anchor,
  fingerprint,
  object,
  changes,
  loadStatus,
  loadAction,
}) {
  if (!Object.hasOwn(object.custom, "status_fingerprint"))
    return { status: "unavailable", reason: "legacy" };
  try {
    const proof = await loadStatus(reference);
    const head = object.custom.status_fingerprint;
    if (
      object.nonce === 1 &&
      changes.length === 1 &&
      head === "" &&
      proof?.status === "current"
    )
      return { status: "current" };
    if (
      object.nonce !== 2 ||
      changes.length !== 2 ||
      !digest.test(head) ||
      !proof?.commitment
    )
      return unavailable;

    const expected = expectedCommitment(reference, anchor, fingerprint, proof);
    if (!expected || (await sha256(encode(expected))) !== head)
      return unavailable;
    const refs = proof.dualReferences;
    const [mint, update] = changes;
    if (
      !refs ||
      refs.objectId !== anchor.objectId ||
      refs.templateId !== anchor.templateId ||
      refs.statusFingerprint !== head ||
      !id.test(refs.actionId) ||
      update.action_id !== refs.actionId ||
      update.action_name !== "update" ||
      update.object_id !== anchor.objectId ||
      update.prev_nonce !== 1 ||
      update.next_nonce !== 2 ||
      !sameIssuerWallet(update.current_owner, anchor.owner) ||
      update.prev_state_hash !== mint.next_state_hash ||
      update.next_state_hash !== object.state_hash ||
      !id.test(update.id)
    )
      return unavailable;

    const page = await loadAction(refs.actionId);
    const action = page?.action_logs?.[0];
    const affected = action?.affected_objects?.[0];
    const dataHash =
      "0x" +
      (await sha256(
        encode({ custom: { fingerprint, status_fingerprint: head } }),
      ));
    if (
      page?.action_logs?.length !== 1 ||
      action?.id !== refs.actionId ||
      action.name !== "update" ||
      action.status !== "completed" ||
      !sameIssuerWallet(action.account, anchor.actor) ||
      action.params?.id !== anchor.objectId ||
      action.params?.data_hash !== dataHash ||
      action.affected_objects?.length !== 1 ||
      affected?.id !== anchor.objectId ||
      affected.template_id !== anchor.templateId ||
      (affected.change_type !== undefined && affected.change_type !== "update") ||
      affected.state_change_id !== update.id ||
      affected.next_state_hash !== object.state_hash ||
      affected.prev_state_hash !== mint.next_state_hash ||
      action.when_created !== proof.effectiveAt ||
      !Number.isFinite(Date.parse(proof.effectiveAt))
    )
      return unavailable;
    return {
      status: proof.status,
      effectiveAt: proof.effectiveAt,
      ...(expected.replacement && {
        replacementReference: expected.replacement.reference,
      }),
      dualReferences: {
        objectId: anchor.objectId,
        templateId: anchor.templateId,
        actionId: refs.actionId,
        statusFingerprint: head,
      },
    };
  } catch {
    return unavailable;
  }
}
