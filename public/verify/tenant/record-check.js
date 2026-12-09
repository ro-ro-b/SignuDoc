import { agreementTypeMatchesLinks, canonicalJson, sha256Hex, isPrivateRecord, privateAgreementFingerprint, supportsAgreementType } from './private-receipt-check.js';
export { canonicalJson } from './private-receipt-check.js';
import { openedLinkedSnapshot } from './linked-agreement.js';
import { checkCertificateAgreement, checkWorkspaceSeal } from '../dual/lib/seal-check.js';

/**
 * The Dual half of checking a workspace agreement's sealed PDF, in the visitor's browser.
 *
 * The site publishes one record per completed agreement (signudoc-tenant-record-v1): the
 * sender organization's Dual id, the custodial account that owns the object and took every
 * action, the template, the object, and each of the four actions with its number, digest and
 * snapshot. This module checks that record for consistency on its own, then reads Dual
 * Sandbox's PUBLIC routes itself (afresh, with nothing about the file in any request) and
 * passes only when Dual shows exactly that record:
 *
 *   - the object is the one named, made from the template named, owned by the account named,
 *     and holds exactly the completed snapshot, whose final digest is this file's SHA-256;
 *     and it is still in the state the last action left it in (its state_hash is that
 *     action's next_state_hash);
 *   - the template allows exactly one object, and only mint and update, both private (one pinned
 *     QA agreement aside, OWNER_RULE_REPAIR below, whose object's whole history is read too);
 *   - each of the four actions is the one named, settled, taken by that same account at the
 *     number named, commits (data_hash) to its stage's snapshot, touches only this object, and
 *     continues from the one before.
 *
 * A record that names its policy (OWNER_UPDATE_POLICY, the only one known here) was made under
 * Dual's owner rule from the start: its template must be exactly a private mint and an update
 * with no access of its own, one object and that made, and the object's whole public history
 * must be exactly its four actions, each the state change the record names, with the object's
 * nonce at 4. A record naming any other policy is refused.
 *
 * A record of the second version (RECORD_SCHEMA_V2) is of an agreement signed by one to ten
 * guests in turn, under OWNER_UPDATE_POLICY_V2, its only policy. It names how many signed
 * (signer_count) and has one stage per guest between issued and completed: issued, signed_1 …
 * signed_N, completed (stagesFor). Each snapshot is exactly SNAPSHOT_KEYS_V2: the document's
 * digests and the count never change, each signature carries its own evidence digest and the
 * one before it, and completed repeats the last signature's and adds the final digest. The record
 * and its stages state nothing beyond v1's claims and the count. It is then checked exactly as
 * an owner-update-v1 record is, with N + 2 actions where that has four.
 * A version, policy or count this page does not know, or a record that does not hold together
 * on its own, is refused before Dual is asked anything.
 *
 * Nothing here concludes from what the site says alone. Every word shown comes from
 * textContent in app.js, never markup.
 */

import { checkCorrection, validPriorSignatures } from './correction-check.js';

export const RECORD_SCHEMA = 'signudoc-tenant-record-v1';
export const SNAPSHOT_SCHEMA = 'signudoc-tenant-agreement-v1';
export const DUAL_SANDBOX_ORIGIN = 'https://api-sandbox.dual.network';
export const DUAL_MAINNET_ORIGIN = 'https://api.dual.network';

export function receiptOrigin(record) {
  if ((record?.network === 'dual-sandbox' || record?.network === undefined) && record?.dual_origin === DUAL_SANDBOX_ORIGIN) return DUAL_SANDBOX_ORIGIN;
  if (record?.network === 'dual-mainnet' && record.dual_origin === DUAL_MAINNET_ORIGIN && isPrivateRecord(record)) return DUAL_MAINNET_ORIGIN;
  return null;
}

export const SNAPSHOT_KEYS = Object.freeze([
  'schema',
  'business_ref',
  'stage',
  'organization_id',
  'source_sha256',
  'manifest_sha256',
  'first_sha256',
  'second_sha256',
  'final_sha256',
]);
export const HASH_KEYS = Object.freeze(['source_sha256', 'manifest_sha256', 'first_sha256', 'second_sha256', 'final_sha256']);
export const STAGES = Object.freeze(['issued', 'first_signed', 'second_signed', 'completed']);
const STAGE_HASHES = Object.freeze({
  issued: ['source_sha256', 'manifest_sha256'],
  first_signed: ['source_sha256', 'manifest_sha256', 'first_sha256'],
  second_signed: ['source_sha256', 'manifest_sha256', 'first_sha256', 'second_sha256'],
  completed: HASH_KEYS,
});

// The second version supports one to ten guests and an optional signing group plan.
export const RECORD_SCHEMA_V2 = 'signudoc-tenant-record-v2';
export const SNAPSHOT_SCHEMA_V2 = 'signudoc-tenant-agreement-v2';
export const OWNER_UPDATE_POLICY_V2 = 'owner-update-v2';
export const SIGNER_COUNT = Object.freeze({ min: 1, max: 10 });
export const SNAPSHOT_KEYS_V2 = Object.freeze([
  'schema',
  'business_ref',
  'stage',
  'organization_id',
  'source_sha256',
  'manifest_sha256',
  'signer_count',
  'signed_count',
  'evidence_sha256',
  'previous_evidence_sha256',
  'final_sha256',
]);

function isCertificateAssurance(policy) {
  return policy === 'eideasy-certificate-v1' || policy === 'sk-smart-id-demo-v1';
}

/** Check the guest revisions and installation seal using the recorded signing policy. */
export function checkTenantFileSeal(record, bytes, pinSource) {
  const input = { bytes, pinSha256: record?.seal?.certificate_sha256 ?? null, pinSource };
  const policy = record?.stages?.[0]?.snapshot?.signer_assurance;
  return isCertificateAssurance(policy)
    ? checkCertificateAgreement(input, record.signer_count)
    : checkWorkspaceSeal({ ...input, expectedFileSha256: record?.final_sha256 });
}

const isSignerCount = (value) => Number.isSafeInteger(value) && value >= SIGNER_COUNT.min && value <= SIGNER_COUNT.max;

/** A v2 record's stages for `signerCount` guests (issued, signed_1 … signed_N, completed), or null for a count it cannot have. */
export function stagesFor(signerCount) {
  if (!isSignerCount(signerCount)) return null;
  return Object.freeze(['issued', ...Array.from({ length: signerCount }, (_, index) => `signed_${index + 1}`), 'completed']);
}

const NUMBER_WORDS = Object.freeze(['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']);
const inWords = (count) => NUMBER_WORDS[count] ?? String(count);

const HEX64 = /^[0-9a-f]{64}$/;
const DATA_HASH = /^0x[0-9a-f]{64}$/;
const DUAL_ID = /^[0-9a-f]{24}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ACTION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REF = /^SDT-[0-9A-Z]{12}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// One Sandbox QA agreement only. Dual refused an explicit private update on its template, so the
// template's update was repaired to Dual's default owner rule: approved for this agreement alone,
// while its sender still holds the object first minted and no permit was ever issued on it. All of
// it is pinned; any other record, or this one with anything changed, is checked as every other.
export const OWNER_RULE_REPAIR = Object.freeze({
  business_ref: 'SDT-2CVT4KCYT30X',
  organization_id: '6afcb62c86ad0b0b6284c709',
  owner: '0xc35a384a3ad3a4b2cd07c2b88b602822e553a042',
  template_id: '6afcc8b7d0a657e875fae5f7',
  object_id: '6afcc8bcd0a657e875fae5f9',
  mint_action_id: '6afcc8bcd0a657e875fae5fa',
});
// Its template's actions exactly as repaired: no alias, editor, validators or other access.
const OWNER_RULE_ACTIONS = Object.freeze([{ name: 'mint', access: { type: 'private' } }, { name: 'update' }]);

const isOwnerRuleRepair = (record) =>
  isObject(record) &&
  record.business_ref === OWNER_RULE_REPAIR.business_ref &&
  record.organization_id === OWNER_RULE_REPAIR.organization_id &&
  record.owner === OWNER_RULE_REPAIR.owner &&
  record.template_id === OWNER_RULE_REPAIR.template_id &&
  record.object_id === OWNER_RULE_REPAIR.object_id &&
  Array.isArray(record.stages) &&
  record.stages[0]?.action_id === OWNER_RULE_REPAIR.mint_action_id;

// Agreements recorded under Dual's owner rule from the start say so: their template's actions
// are OWNER_RULE_ACTIONS, and their object's whole history is checked, with no pin needed.
export const OWNER_UPDATE_POLICY = 'owner-update-v1';

/**
 * How a record is checked: a v2 record by its one policy; a v1 record by the policy it names,
 * as the pinned repair, or as originally.
 */
const isV2Record = (record) => isObject(record) && (record.record_schema === RECORD_SCHEMA_V2 || isPrivateRecord(record));

function ruleOf(record) {
  if (isV2Record(record)) return record.policy === OWNER_UPDATE_POLICY_V2 ? 'owner-v2' : 'unknown';
  if (isObject(record) && Object.hasOwn(record, 'policy')) return record.policy === OWNER_UPDATE_POLICY ? 'owner' : 'unknown';
  return isOwnerRuleRepair(record) ? 'repair' : 'legacy';
}

/** The stages a record has: v1's four, or a v2 record's for its count (null if it has none it could have). */
export function stagesOf(record) {
  return isV2Record(record) ? stagesFor(record.signer_count) : STAGES;
}

/** params.data_hash of the Dual action that writes `custom`: 0x + SHA-256 of {"custom": …}. */
export async function dataHash(custom) {
  return `0x${await sha256Hex(canonicalJson({ custom }))}`;
}

const sameHash = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.length > 0 && a.toLowerCase().replace(/^0x/, '') === b.toLowerCase().replace(/^0x/, '');
/** A hash Dual actually states: a string with something left after any 0x. Null, "" and a bare "0x" state nothing. */
const statedHash = (value) => typeof value === 'string' && value.toLowerCase().replace(/^0x/, '').length > 0;
const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
/** No state yet, before a mint: Dual states an all-zero hash; absent, null and "" say the same. */
const noState = (value) => value === undefined || value === null || (typeof value === 'string' && /^(?:0x)?0*$/i.test(value));
/** An object's nonce as Dual states it, a JSON number or a decimal string; NaN for anything else. */
const nonceOf = (value) =>
  Number.isSafeInteger(value) ? value : typeof value === 'string' && /^(?:0|[1-9][0-9]{0,14})$/.test(value) ? Number(value) : NaN;
/** A state change's id as Dual states it: text, or a whole number. */
const statedId = (value) => (typeof value === 'string' && value.length > 0 && value.length <= 200) || (Number.isSafeInteger(value) && value >= 0);
const nameOf = (action) => (isObject(action) && typeof action.name === 'string' ? action.name : '');

function snapshotProblems(snapshot, stage, record) {
  if (!isObject(snapshot)) return [`${stage}: the snapshot is not an object`];
  const problems = [];
  const keys = Object.keys(snapshot);
  if (keys.length !== SNAPSHOT_KEYS.length || !SNAPSHOT_KEYS.every((key) => typeof snapshot[key] === 'string')) {
    problems.push(`${stage}: the snapshot does not have exactly the nine fields`);
    return problems;
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) problems.push(`${stage}: unknown snapshot schema`);
  if (snapshot.stage !== stage) problems.push(`${stage}: the snapshot names another stage`);
  if (snapshot.business_ref !== record.business_ref) problems.push(`${stage}: the snapshot names another agreement`);
  if (snapshot.organization_id !== record.organization_id) problems.push(`${stage}: the snapshot names another organization`);
  for (const key of HASH_KEYS) {
    const carried = STAGE_HASHES[stage].includes(key);
    if (carried ? !HEX64.test(snapshot[key]) : snapshot[key] !== '') problems.push(`${stage}: ${key} is not as the stage requires`);
  }
  return problems;
}

/** The identifiers and digests every record names, whatever its version. */
function identityProblems(record) {
  const problems = [];
  if (!REF.test(record.business_ref ?? '')) problems.push('the reference is not one this site issues');
  if (!DUAL_ID.test(record.organization_id ?? '')) problems.push('the organization id is not a Dual id');
  if (!ADDRESS.test(record.owner ?? '')) problems.push('the owner is not an address');
  if (!DUAL_ID.test(record.template_id ?? '') || !DUAL_ID.test(record.object_id ?? '')) problems.push('the template or object id is not a Dual id');
  if (record.template_id === record.object_id) problems.push('the template and the object are the same id');
  if (!HEX64.test(record.final_sha256 ?? '')) problems.push('the final digest is not a SHA-256');
  if (!HEX64.test(record?.seal?.certificate_sha256 ?? '')) problems.push('the seal fingerprint is not a SHA-256');
  return problems;
}

/** Each stage a different action, numbered higher than the one before. */
function sequenceProblems(entries) {
  const problems = [];
  const ids = entries.map((entry) => entry?.action_id);
  if (new Set(ids).size !== ids.length) problems.push('two stages name the same action');
  const nonces = entries.map((entry) => entry?.nonce);
  if (nonces.some((nonce, index) => index > 0 && !(nonce > nonces[index - 1]))) problems.push('the action numbers do not increase stage by stage');
  return problems;
}

/** Under the owner rule each stage names its state change and the states it went from and to, chained. */
function stateChainProblems(entries, stages) {
  const problems = [];
  entries.forEach((entry, index) => {
    if (!isObject(entry)) return;
    const stage = stages[index];
    if (!statedId(entry.state_change_id)) problems.push(`${stage}: the state change is not named`);
    if (!statedHash(entry.next_state_hash)) problems.push(`${stage}: the resulting state is not named`);
    const from = index === 0 ? noState(entry.prev_state_hash) : sameHash(entry.prev_state_hash, entries[index - 1]?.next_state_hash);
    if (!from) problems.push(`${stage}: the state it went from is not the one before`);
  });
  return problems;
}

const PREDECESSOR = /^(amendment|renewal):(SDT-[0-9A-Z]{12}):([0-9a-f]{24}):([A-Za-z0-9_-]{1,128}):([a-f0-9]{64})$/;
const v2Keys = (snapshot) => [
  ...SNAPSHOT_KEYS_V2,
  ...(snapshot?.agreement_type !== undefined ? ['agreement_type'] : []),
  ...(snapshot?.routing_plan !== undefined ? ['routing_plan'] : []),
  ...(snapshot?.correction !== undefined ? ['correction'] : []),
  ...(snapshot?.predecessor !== undefined ? ['predecessor'] : []),
  ...(snapshot?.signer_assurance !== undefined ? ['signer_assurance'] : []),
];
const validRoutingPlan = (plan, count) => {
  if (typeof plan !== 'string' || !/^[1-9](?:,(?:[1-9]|10))*$/.test(plan)) return false;
  const groups = plan.split(',').map(Number);
  return groups.length === count && groups[0] === 1 && groups.every((g, i) => i === 0 || (g >= groups[i - 1] && g <= groups[i - 1] + 1));
};
const hasV2Shape = (snapshot) =>
  isObject(snapshot) &&
  Object.keys(snapshot).length === v2Keys(snapshot).length &&
  v2Keys(snapshot).every((key) => Object.hasOwn(snapshot, key) && typeof snapshot[key] === 'string');

function hasValidAgreementType(snapshot, record) {
  return snapshot.agreement_type === undefined || (supportsAgreementType(record) &&
    agreementTypeMatchesLinks(snapshot.agreement_type, snapshot.predecessor, snapshot.correction));
}

/** A v2 stage's snapshot on its own: `index` 0 is issued, 1 to N signed_1 to signed_N, N + 1 completed. */
function snapshotProblemsV2(snapshot, stage, index, record) {
  if (!isObject(snapshot)) return [`${stage}: the snapshot is not an object`];
  if (!hasV2Shape(snapshot)) return [`${stage}: the snapshot does not have the expected fields`];
  const count = record.signer_count;
  const signed = Math.min(index, count);
  const problems = [];
  if (!hasValidAgreementType(snapshot, record) || snapshot.agreement_type !== record.agreement_type) {
    problems.push(`${stage}: the agreement type differs or is invalid`);
  }
  if (snapshot.predecessor !== undefined && !PREDECESSOR.test(snapshot.predecessor)) problems.push(`${stage}: invalid predecessor`);
  if (snapshot.signer_assurance !== undefined && !isCertificateAssurance(snapshot.signer_assurance)) problems.push(`${stage}: unknown signer certificate policy`);
  if (snapshot.correction !== undefined && !/^v[12]:[0-9a-f]{24}:[A-Za-z0-9_-]{1,128}:[0-9a-f]{24}:[A-Za-z0-9_-]{1,128}$/.test(snapshot.correction)) problems.push(`${stage}: invalid correction link`);
  if (snapshot.routing_plan !== undefined && !validRoutingPlan(snapshot.routing_plan, count)) problems.push(`${stage}: invalid routing_plan`);
  if (snapshot.schema !== SNAPSHOT_SCHEMA_V2) problems.push(`${stage}: unknown snapshot schema`);
  if (snapshot.stage !== stage) problems.push(`${stage}: the snapshot names another stage`);
  if (snapshot.business_ref !== record.business_ref) problems.push(`${stage}: the snapshot names another agreement`);
  if (snapshot.organization_id !== record.organization_id) problems.push(`${stage}: the snapshot names another organization`);
  if (snapshot.signer_assurance === 'sk-smart-id-demo-v1' && count !== 1) problems.push(`${stage}: the demo policy requires one signer`);
  if (snapshot.signer_count !== String(count)) problems.push(`${stage}: signer_count is not ${count}`);
  if (snapshot.signed_count !== String(signed)) problems.push(`${stage}: signed_count is not ${signed}`);
  // Which digests the stage carries; every other is empty.
  const carried = {
    source_sha256: true,
    manifest_sha256: true,
    evidence_sha256: index > 0,
    previous_evidence_sha256: signed > 1,
    final_sha256: index === count + 1,
  };
  for (const [key, carries] of Object.entries(carried)) {
    if (carries ? !HEX64.test(snapshot[key]) : snapshot[key] !== '') problems.push(`${stage}: ${key} is not as the stage requires`);
  }
  return problems;
}

/**
 * Across a v2 record's stages: the document's digests never change; each signature has its own
 * evidence and names the one before it; completed repeats the last signature's two.
 */
function evidenceProblemsV2(entries, stages) {
  const snapshots = entries.map((entry) => entry?.snapshot);
  if (!snapshots.every(hasV2Shape)) return [];
  const problems = [];
  const [issued] = snapshots;
  const last = snapshots.length - 1;
  const evidence = snapshots.slice(1, last).map((snapshot) => snapshot.evidence_sha256);
  if (new Set(evidence).size !== evidence.length) problems.push('two signatures carry the same evidence');
  snapshots.forEach((snapshot, index) => {
    if (index === 0) return;
    const stage = stages[index];
    const before = snapshots[index - 1];
    if (snapshot.predecessor !== issued.predecessor) problems.push(`${stage}: predecessor changed after issue`);
    if (snapshot.signer_assurance !== issued.signer_assurance) problems.push(`${stage}: signer certificate policy changed after issue`);
    if (snapshot.correction !== issued.correction) problems.push(`${stage}: correction link changed after issue`);
    if (snapshot.routing_plan !== issued.routing_plan) problems.push(`${stage}: routing_plan changed after issue`);
    if (snapshot.source_sha256 !== issued.source_sha256 || snapshot.manifest_sha256 !== issued.manifest_sha256) {
      problems.push(`${stage}: the document's digests are not the issued ones`);
    }
    if (index === last) {
      if (snapshot.evidence_sha256 !== before.evidence_sha256 || snapshot.previous_evidence_sha256 !== before.previous_evidence_sha256) {
        problems.push(`${stage}: the evidence is not the last signature's`);
      }
    } else if (index > 1 && snapshot.previous_evidence_sha256 !== before.evidence_sha256) {
      problems.push(`${stage}: the evidence before it is not the signature before's`);
    }
  });
  return problems;
}

// What a v2 record states as text: anything else is refused, not read as text.
const V2_TEXT_CLAIMS = Object.freeze(['business_ref', 'organization_id', 'owner', 'template_id', 'template_sha256', 'object_id', 'final_sha256']);
// Everything a v2 record, each of its stages and its seal may state: v1's claims and the count.
// Anything more (a name, an address, a setting) is refused, never shown.
const V2_RECORD_KEYS = Object.freeze([
  'record_schema',
  'network',
  'dual_origin',
  'snapshot_schema',
  'policy',
  'signer_count',
  'business_ref',
  'organization_id',
  'owner',
  'template_id',
  'template_sha256',
  'object_id',
  'final_sha256',
  'stages',
  'seal',
  'completed_on',
  'provenance',
]);
const V2_STAGE_KEYS = Object.freeze(['stage', 'action_id', 'nonce', 'data_hash', 'prev_state_hash', 'next_state_hash', 'state_change_id', 'snapshot']);
const V2_SEAL_KEYS = Object.freeze(['certificate_sha256']);
const unknownKeys = (value, known) => (isObject(value) ? Object.keys(value).filter((key) => !known.includes(key)) : []);

/** Everything wrong with a v2 record on its own (recordProblems). */
function recordProblemsV2(record) {
  const problems = [];
  const partial = typeof record.stages?.[0]?.snapshot?.correction === 'string' && record.stages[0].snapshot.correction.startsWith('v2:');
  if (partial && !validPriorSignatures(record.previous_signatures)) problems.push('the original version needs a signature prefix');
  const keys = [...V2_RECORD_KEYS];
  if (partial) keys.push('previous_signatures');
  if (isPrivateRecord(record)) {
    keys.push('native_mode', 'salt', 'template_name', 'browser_view_reports');
    if (supportsAgreementType(record)) keys.push('agreement_type');
    if (Object.hasOwn(record, 'browser_view_reports')) {
      const reports = record.browser_view_reports;
      if (!Array.isArray(reports) || reports.some((position, index) =>
        !Number.isSafeInteger(position) || position < 1 || position > record.signer_count ||
        (index > 0 && position <= reports[index - 1]))) {
        problems.push('invalid browser-view reporting positions');
      }
    }
    if (record.stages?.[0]?.snapshot?.predecessor) keys.push('predecessor_opening');
    if (record.stages?.[0]?.snapshot?.correction) keys.push('correction_opening');
    if (record.native_mode !== 'private-fingerprint-v1' || typeof record.salt !== 'string' || !HEX64.test(record.salt) ||
        typeof record.template_name !== 'string' || !/^receipt-[0-9a-f]{32}$/.test(record.template_name)) {
      problems.push('invalid private agreement opening or template name');
    }
    for (const name of ['predecessor_opening', 'correction_opening']) {
      if (!Object.hasOwn(record, name)) continue;
      const opening = record[name];
      if (!isObject(opening) || unknownKeys(opening, ['salt','snapshot','template_name']).length ||
          typeof opening.salt !== 'string' || !HEX64.test(opening.salt) || !hasV2Shape(opening.snapshot) ||
          !hasValidAgreementType(opening.snapshot, record) ||
          typeof opening.template_name !== 'string' || !/^receipt-[0-9a-f]{32}$/.test(opening.template_name)) {
        problems.push('invalid linked agreement opening');
      }
    }
  }
  const extra = [...unknownKeys(record, keys), ...unknownKeys(record.seal, V2_SEAL_KEYS).map((key) => `seal.${key}`)];
  if (extra.length > 0) problems.push(`the record states more than a v2 record does (${extra.join(', ')})`);
  if (record.snapshot_schema !== SNAPSHOT_SCHEMA_V2) problems.push('unknown snapshot schema');
  if (record.policy !== OWNER_UPDATE_POLICY_V2) problems.push(`the record does not name ${OWNER_UPDATE_POLICY_V2}, the only policy of its version`);
  const stages = stagesFor(record.signer_count);
  if (!stages) problems.push(`the record does not count its guests as a whole number from ${SIGNER_COUNT.min} to ${SIGNER_COUNT.max}`);
  if (!V2_TEXT_CLAIMS.every((key) => typeof record[key] === 'string')) problems.push('an identifier or digest of the record is not text');
  problems.push(...identityProblems(record));
  if (!HEX64.test(record.template_sha256 ?? '')) problems.push('the template digest is not a SHA-256');
  if (!stages) return problems;
  if (!Array.isArray(record.stages) || record.stages.length !== stages.length) {
    problems.push(`the record does not have exactly ${inWords(stages.length)} stages`);
    return problems;
  }
  const changes = [];
  record.stages.forEach((entry, index) => {
    const stage = stages[index];
    if (!isObject(entry) || entry.stage !== stage) {
      problems.push(`stage ${index + 1} is not ${stage}`);
      return;
    }
    const extraInStage = unknownKeys(entry, V2_STAGE_KEYS);
    if (extraInStage.length > 0) problems.push(`${stage}: the stage states more than its action and snapshot (${extraInStage.join(', ')})`);
    if (typeof entry.action_id !== 'string' || !ACTION_ID.test(entry.action_id)) problems.push(`${stage}: the action id is not one Dual issues`);
    if (!Number.isSafeInteger(entry.nonce) || entry.nonce < 0) problems.push(`${stage}: the action number is missing`);
    if (typeof entry.data_hash !== 'string' || !DATA_HASH.test(entry.data_hash)) problems.push(`${stage}: the action's digest is not stated as 0x and a SHA-256`);
    changes.push(String(entry.state_change_id));
    problems.push(...snapshotProblemsV2(entry.snapshot, stage, index, record));
  });
  problems.push(...sequenceProblems(record.stages));
  if (new Set(changes).size !== changes.length) problems.push('two stages name the same state change');
  problems.push(...evidenceProblemsV2(record.stages, stages));
  if (record.stages.at(-1)?.snapshot?.final_sha256 !== record.final_sha256) problems.push('the final digest is not the completed snapshot\'s');
  problems.push(...stateChainProblems(record.stages, stages));
  return problems;
}

/**
 * A v2 template as Dual's public route shows it, beyond its actions and supply: named for this
 * agreement, its object starting with all expected fields empty, and the metadata the
 * app gave it (any Dual adds to that may stay).
 *
 * The record's template_sha256 is the site's digest of the template as its owner read it back,
 * owner and public_access included. The public route leaves those out, so the digest cannot be
 * recomputed here and is only held to be a SHA-256: these public fields are checked instead.
 */
function startingProblemsV2(found, record) {
  const problems = [];
  if (isPrivateRecord(record)) {
    if (found.name !== record.template_name || canonicalJson(found.object?.custom) !== canonicalJson({fingerprint: ''}) ||
        canonicalJson(found.object?.metadata) !== canonicalJson({name: 'Receipt'})) problems.push('its private agreement template fields differ');
    return problems;
  }
  if (found.name !== `signudoc-agreement-${record.business_ref.toLowerCase()}`) problems.push('it is not named for this agreement');
  const custom = found?.object?.custom;
  const keys = v2Keys(record.stages?.[0]?.snapshot);
  if (!isObject(custom) || Object.keys(custom).length !== keys.length || !keys.every((key) => Object.hasOwn(custom, key) && custom[key] === '')) {
    problems.push('its object does not start with all expected fields empty');
  }
  const metadata = found?.object?.metadata;
  if (!isObject(metadata) || metadata.category !== 'signudoc-agreement' || metadata.name !== `SignuDoc agreement ${record.business_ref}`) {
    problems.push("its object's metadata does not name this agreement");
  }
  return problems;
}

/** Everything wrong with a published record on its own, before Dual is asked anything. */
export function recordProblems(record) {
  if (!isObject(record)) return ['the record is not a JSON object'];
  if (isV2Record(record)) return recordProblemsV2(record);
  const problems = [];
  if (record.record_schema !== RECORD_SCHEMA) problems.push('unknown record schema');
  if (record.snapshot_schema !== SNAPSHOT_SCHEMA) problems.push('unknown snapshot schema');
  if (ruleOf(record) === 'unknown') problems.push('the record names a policy this page does not know');
  problems.push(...identityProblems(record));
  if (!Array.isArray(record.stages) || record.stages.length !== STAGES.length) {
    problems.push('the record does not have exactly four stages');
    return problems;
  }
  record.stages.forEach((entry, index) => {
    const stage = STAGES[index];
    if (!isObject(entry) || entry.stage !== stage) {
      problems.push(`stage ${index + 1} is not ${stage}`);
      return;
    }
    if (!ACTION_ID.test(entry.action_id ?? '')) problems.push(`${stage}: the action id is not one Dual issues`);
    if (!Number.isSafeInteger(entry.nonce) || entry.nonce < 0) problems.push(`${stage}: the action number is missing`);
    problems.push(...snapshotProblems(entry.snapshot, stage, record));
  });
  problems.push(...sequenceProblems(record.stages));
  for (let index = 1; index < STAGES.length; index += 1) {
    const before = record.stages[index - 1]?.snapshot;
    const after = record.stages[index]?.snapshot;
    if (isObject(before) && isObject(after) && !HASH_KEYS.every((key) => before[key] === '' || after[key] === before[key])) {
      problems.push(`${STAGES[index]} does not carry the earlier digests forward`);
    }
  }
  if (record.stages[3]?.snapshot?.final_sha256 !== record.final_sha256) problems.push('the final digest is not the completed snapshot\'s');
  // Under the owner rule the object's history is checked change by change against these.
  if (ruleOf(record) === 'owner') problems.push(...stateChainProblems(record.stages, STAGES));
  return problems;
}

/**
 * Everything wrong with an object's public history against a record: it must show that nothing
 * but the record's actions (four, or a v2 record's N + 2) ever happened to the object. A permit,
 * a grant or a transfer is one more change, so one more, or a cursor to more, fails. Changes are
 * taken in next_nonce order, 1 to the last, not in Dual's listing order; each must be the action
 * named (a mint, then updates) on this object, leave it with the account named, and go from and
 * to the state hashes the record names.
 * While Dual has not settled the last action fewer may be listed, but those listed must be these.
 * `strict` (a record made under the owner rule from the start) also holds each change to the state
 * change the record names, and to the nonce it moved the object on from; and fewer listed, each of
 * them right, once every action has settled, is Dual not having listed the latest yet (`lagging`:
 * not verified yet, never a pass), as the app itself reads it.
 */
function historyProblemsOf(record, stages, history, behind, strict) {
  const historyProblems = [];
  let lagging = false;
  const listed = isObject(history.json) && Array.isArray(history.json.state_changes) ? history.json.state_changes : null;
  if (history.status !== 200) historyProblems.push(`Dual answered ${history.status} for the object's history`);
  else if (!listed || !listed.every(isObject)) historyProblems.push("Dual did not list the object's history");
  else {
    const more = history.json.next;
    if (more !== undefined && more !== null && more !== '') historyProblems.push('Dual has more history for the object than it listed');
    if (strict && !behind && listed.length < stages.length) lagging = true;
    else if (listed.length > stages.length || (!behind && listed.length !== stages.length)) {
      historyProblems.push(`Dual lists ${listed.length} changes to the object, not its ${inWords(stages.length)} actions`);
    }
    const rows = [...listed].sort((a, b) => nonceOf(a.next_nonce) - nonceOf(b.next_nonce)).slice(0, stages.length);
    rows.forEach((row, index) => {
      const entry = record.stages[index];
      const at = `change ${index + 1}`;
      if (nonceOf(row.next_nonce) !== index + 1) historyProblems.push(`${at} does not take the object to nonce ${index + 1}`);
      if (row.object_id !== record.object_id) historyProblems.push(`${at} is to another object`);
      if (row.action_id !== entry.action_id || row.action_name !== (index === 0 ? 'mint' : 'update')) {
        historyProblems.push(`${at} is not the ${entry.stage} action`);
      }
      if (!sameAddress(row.current_owner, record.owner)) historyProblems.push(`${at} leaves the object with a different account`);
      const from = index === 0 ? noState(row.prev_state_hash) && noState(entry.prev_state_hash) : sameHash(row.prev_state_hash, entry.prev_state_hash);
      if (!from || !sameHash(row.next_state_hash, entry.next_state_hash)) historyProblems.push(`${at} does not go from and to the states the record names`);
      if (index > 0 && !sameHash(row.prev_state_hash, rows[index - 1].next_state_hash)) historyProblems.push(`${at} does not continue from the one before`);
      if (strict) {
        if (!statedId(row.id) || String(row.id) !== String(entry.state_change_id)) historyProblems.push(`${at} is not the state change the record names`);
        // A mint's previous nonce is 0, however Dual spells "none".
        const absent = row.prev_nonce === undefined || row.prev_nonce === null || row.prev_nonce === '';
        if ((absent ? (index === 0 ? 0 : NaN) : nonceOf(row.prev_nonce)) !== index) historyProblems.push(`${at} does not move the object on from nonce ${index}`);
      }
    });
  }
  return { problems: historyProblems, lagging: lagging && historyProblems.length === 0 };
}

function check(id, title) {
  return { id, title, status: 'not_run', detail: '' };
}

/**
 * Reads Dual and compares. `getJson(url)` resolves to { status, json } or throws when the
 * request could not be made. `sealHolds` is false when the file's seal did not hold on this
 * device: the record and the file are still checked, but Dual is not asked anything. Returns
 * { outcome, checks } where outcome is one of
 *   pass         every check holds
 *   fail         something differs: not this agreement, or not this file
 *   behind       nothing differs, but Dual has not settled the last action yet
 *   unavailable  Dual could not be read; nothing is concluded
 *   not_read     the record and the file hold, but the seal does not, so Dual was not read
 */
export async function checkAgainstDual({ record, fileSha256, getJson, sealHolds = true }) {
  const rule = ruleOf(record);
  const repair = rule === 'repair';
  const v2 = rule === 'owner-v2';
  // Made under Dual's owner rule from the start: an owner-update-v1 record, and every v2 record.
  const owner = rule === 'owner' || v2;
  const readsHistory = repair || owner;
  const stages = stagesOf(record);
  const actionCount = stages ? inWords(stages.length) : null;
  const checks = {
    record: check('record', 'What this site published about the agreement is consistent'),
    file: check('file', "This file's SHA-256 is the final digest of the record"),
    object: check('object', 'The object is the one named, owned by the account named, holding the completed record'),
    template: v2
      ? check('template', "The template is this agreement's, starts empty, allows one object, already made, and only a private mint and an update under Dual's owner rule")
      : readsHistory
        ? check('template', "The template allows one object, already made, and only a private mint and an update under Dual's owner rule")
        : check('template', 'The template allows one object, and only mint and update, both private'),
    actions: check('actions', `Each of ${actionCount ? `the ${actionCount}` : 'its'} actions is the one named, settled, taken by that account, and commits to its stage`),
  };
  if (readsHistory) checks.history = check('history', `The object's whole public history is ${actionCount ? `those ${actionCount}` : 'its'} actions, and it never left that account`);
  if (v2 && record.stages?.[0]?.snapshot?.correction !== undefined) {
    checks.correction = check('correction', 'Dual confirms the original issuance and withdrawal for this replacement');
  }
  const predecessor = v2 && record.stages?.[0]?.snapshot?.predecessor;
  if (predecessor !== undefined && v2) checks.predecessor = check('predecessor', 'This agreement names a signed predecessor and its completion on Dual');
  const list = () => Object.values(checks);
  const fail = (key, detail) => {
    checks[key].status = 'fail';
    checks[key].detail = detail;
  };
  const pass = (key, detail = '') => {
    checks[key].status = 'pass';
    checks[key].detail = detail;
  };

  const problems = recordProblems(record);
  // A v2 record's own commitments too: each stage's data_hash is exactly its snapshot's digest.
  const privateMode = isPrivateRecord(record);
  const origin = receiptOrigin(record);
  if (!origin) problems.push('This agreement does not name a supported network and matching Dual gateway.');
  let nativeSnapshots;
  if (problems.length === 0) {
    nativeSnapshots = await Promise.all(record.stages.map(async ({snapshot}) => privateMode
      ? {fingerprint: await privateAgreementFingerprint({issuer: record.owner, salt: record.salt, snapshot, network: record.network})}
      : snapshot));
  }
  if (v2 && problems.length === 0) {
    for (const [index, entry] of record.stages.entries()) {
      if (entry.data_hash !== (await dataHash(nativeSnapshots[index]))) problems.push(`${stages[index]}: the action's digest is not its snapshot's`);
    }
  }
  if (problems.length > 0) {
    fail('record', problems.join('; '));
    return { outcome: 'fail', checks: list() };
  }
  pass(
    'record',
    v2
      ? `${record.business_ref}, organization ${record.organization_id}, owner ${record.owner}, ${record.signer_count} guest${record.signer_count === 1 ? '' : 's'}${record.stages?.[0]?.snapshot?.routing_plan ? `, signing groups ${record.stages[0].snapshot.routing_plan}` : ''}.`
      : `${record.business_ref}, organization ${record.organization_id}, owner ${record.owner}.`,
  );

  if (fileSha256 !== record.final_sha256) {
    fail('file', 'The SHA-256 of this file is not the final digest of this agreement: it is not the recorded file.');
    return { outcome: 'fail', checks: list() };
  }
  pass('file', fileSha256);

  if (!sealHolds) {
    for (const key of ['object', 'template', 'actions', 'history', 'correction', 'predecessor']) {
      if (checks[key]) checks[key].detail = 'Not read: the seal on this file does not hold, so the Dual network was not asked.';
    }
    return { outcome: 'not_read', checks: list() };
  }

  const read = async (path, query = {}) => {
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    url.searchParams.set('_cb', `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);
    return getJson(url.href);
  };

  let object;
  let template;
  let history;
  const logs = [];
  try {
    object = await read(`/public/objects/${record.object_id}`);
    template = await read(`/public/templates/${record.template_id}`);
    for (const entry of record.stages) logs.push(await read('/public/action-logs', { id: entry.action_id, limit: '1' }));
    // One more than the record's actions (5, or a v2 record's N + 3, at most 13), so one more change shows.
    if (readsHistory) history = await read(`/public/objects/${record.object_id}/state-changes`, { limit: String(stages.length + 1) });
  } catch {
    for (const key of ['object', 'template', 'actions', 'history', 'correction', 'predecessor']) {
      if (!checks[key]) continue;
      checks[key].status = 'unavailable';
      checks[key].detail = 'The Dual network could not be read from this device.';
    }
    return { outcome: 'unavailable', checks: list() };
  }

  const completed = nativeSnapshots.at(-1);
  let behind = false;

  // The object.
  if (object.status !== 200 || !isObject(object.json)) {
    fail('object', `Dual answered ${object.status} for the object.`);
  } else {
    const found = object.json;
    const objectProblems = [];
    if (privateMode && canonicalJson(found.metadata) !== canonicalJson({name: 'Receipt'})) objectProblems.push('the public display metadata differs');
    if (found.id !== record.object_id) objectProblems.push('Dual returned a different object');
    if (found.template_id !== record.template_id) objectProblems.push('it was made from a different template');
    if (!sameAddress(found.owner, record.owner)) objectProblems.push('it is owned by a different account');
    const custom = isObject(found.custom) ? found.custom : null;
    if (!custom) objectProblems.push('it shows no custom data');
    else if (canonicalJson(custom) !== canonicalJson(completed)) {
      const keys = privateMode ? ['fingerprint'] : v2 ? v2Keys(completed) : SNAPSHOT_KEYS;
      const differences = keys.filter((key) => custom[key] !== completed[key]);
      const extra = Object.keys(custom).filter((key) => !keys.includes(key));
      // Still exactly one of the record's earlier stages: Dual is behind, nothing differs yet.
      const earlier = v2
        ? nativeSnapshots.slice(0, -1).some((snapshot) => canonicalJson(snapshot) === canonicalJson(custom))
        : custom.stage && custom.stage !== 'completed' && differences.every((key) => ['stage', 'second_sha256', 'final_sha256', 'first_sha256'].includes(key)) && extra.length === 0;
      if (earlier) {
        behind = true;
      } else {
        objectProblems.push(`its custom data is not the completed record (${[...differences, ...extra].join(', ')})`);
      }
    } else if (!privateMode && custom.final_sha256 !== fileSha256) objectProblems.push('its final digest is not this file');
    if (objectProblems.length > 0) fail('object', objectProblems.join('; '));
    else if (!behind) pass('object', `Object ${record.object_id}, owned by ${record.owner}, holds the completed record of this file.`);
  }

  // The template.
  if (template.status !== 200 || !isObject(template.json)) {
    fail('template', `Dual answered ${template.status} for the template.`);
  } else {
    const found = template.json;
    const templateProblems = [];
    if (found.id !== record.template_id) templateProblems.push('Dual returned a different template');
    if (repair) {
      // Exactly as repaired, compared raw: anything added to either action, or any other action, fails.
      if (found?.factory?.max_supply !== 1 || found?.factory?.minted_count !== 1) templateProblems.push('it does not allow exactly one object, already made');
      if (canonicalJson(found.actions) !== canonicalJson(OWNER_RULE_ACTIONS)) {
        templateProblems.push("its actions are not exactly a private mint and an update under Dual's owner rule");
      }
    } else if (owner) {
      // The same, compared raw in name order.
      if (found?.factory?.max_supply !== 1 || found?.factory?.minted_count !== 1) templateProblems.push('it does not allow exactly one object, already made');
      const actions = Array.isArray(found.actions)
        ? [...found.actions].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0))
        : null;
      if (!actions || canonicalJson(actions) !== canonicalJson(OWNER_RULE_ACTIONS)) {
        templateProblems.push("its actions are not exactly a private mint and an update under Dual's owner rule");
      }
      if (v2) templateProblems.push(...startingProblemsV2(found, record));
    } else {
      if (found?.factory?.max_supply !== 1) templateProblems.push('it does not allow exactly one object');
      const actions = Array.isArray(found.actions)
        ? found.actions.map((action) => `${action?.name}:${action?.access?.type ?? ''}`).sort()
        : [];
      if (canonicalJson(actions) !== canonicalJson(['mint:private', 'update:private'])) templateProblems.push('its actions are not exactly mint and update, both private');
    }
    if (templateProblems.length > 0) fail('template', templateProblems.join('; '));
    else if (repair) {
      pass(
        'template',
        `Template ${record.template_id}. Its update has no access setting of its own, so Dual's default owner rule applies: accepted for this one test agreement only, with the object's whole history read below.`,
      );
    } else if (owner) {
      pass(
        'template',
        `Template ${record.template_id}${privateMode ? ', with one public fingerprint' : v2 ? `, named for ${record.business_ref}, its object starting with all expected fields empty` : ' signing in turn'}. Its update has no access setting of its own, so Dual's default owner rule applies (the object's owner, or a permit that owner granted), as this agreement's record says: the object's whole history is read below.`,
      );
    } else pass('template', `Template ${record.template_id}.`);
  }

  // The actions.
  const actionProblems = [];
  let previousNext = null;
  let lastAction = null;
  for (const [index, entry] of record.stages.entries()) {
    const stage = stages[index];
    const answer = logs[index];
    let items = null;
    if (answer.status === 200) {
      if (Array.isArray(answer.json)) items = answer.json;
      else if (isObject(answer.json) && Array.isArray(answer.json.action_logs)) items = answer.json.action_logs;
      else if (isObject(answer.json)) {
        const lists = Object.values(answer.json).filter(Array.isArray);
        items = lists.length === 1 ? lists[0] : null;
      }
    }
    if (!items) {
      actionProblems.push(`${stage}: Dual answered ${answer.status} for its action`);
      continue;
    }
    if (items.length === 0) {
      behind = true;
      continue;
    }
    const log = items[0];
    if (items.length !== 1 || !isObject(log) || log.id !== entry.action_id) {
      actionProblems.push(`${stage}: Dual returned a different action`);
      continue;
    }
    if (log.status === 'pending') behind = true;
    else if (log.status !== 'completed') actionProblems.push(`${stage}: the action is ${String(log.status)}`);
    if (!sameAddress(log.account, record.owner)) actionProblems.push(`${stage}: the action was taken by a different account`);
    // A v2 record's action numbers are read as strictly as the app reads them: a number or decimal text.
    if ((v2 ? nonceOf(log.nonce) : Number(log.nonce)) !== entry.nonce) actionProblems.push(`${stage}: the action number is not the one published`);
    if (log.name !== (index === 0 ? 'mint' : 'update')) actionProblems.push(`${stage}: the action is not ${index === 0 ? 'a mint' : 'an update'}`);
    const expected = await dataHash(nativeSnapshots[index]);
    if (!sameHash(log?.params?.data_hash, expected) || !sameHash(entry.data_hash, expected)) actionProblems.push(`${stage}: the action does not commit to its stage's snapshot`);
    const affected = Array.isArray(log.affected_objects) ? log.affected_objects : [];
    if (affected.length !== 1 || affected[0]?.id !== record.object_id) actionProblems.push(`${stage}: the action does not touch exactly this object`);
    const next = affected[0]?.next_state_hash ?? null;
    const prev = affected[0]?.prev_state_hash ?? null;
    if (!next) actionProblems.push(`${stage}: the action has no resulting state`);
    if (index > 0 && previousNext && prev !== previousNext) actionProblems.push(`${stage}: the action does not continue from the one before`);
    if (privateMode && (affected[0]?.template_id !== record.template_id ||
        (index === 0 ? log.params?.template_id !== record.template_id || nonceOf(log.params?.num) !== 1 ||
          (log.params?.to != null && !sameAddress(log.params.to, record.owner)) : log.params?.id !== record.object_id))) {
      actionProblems.push(`${stage}: the action parameters do not match the recorded object and template`);
    }
    if (owner) {
      // The record, this exact action and (below) the object's history must name the same change.
      if (!statedId(affected[0]?.state_change_id) || String(affected[0].state_change_id) !== String(entry.state_change_id)) {
        actionProblems.push(`${stage}: the action's state change is not the one the record names`);
      }
      const from = index === 0 ? noState(prev) && noState(entry.prev_state_hash) : sameHash(prev, entry.prev_state_hash);
      if (!from || !sameHash(next, entry.next_state_hash)) actionProblems.push(`${stage}: the action does not go from and to the states the record names`);
    }
    previousNext = next;
    if (index === stages.length - 1) lastAction = { status: log.status, next };
  }
  if (actionProblems.length > 0) fail('actions', actionProblems.join('; '));
  else if (!behind) pass('actions', record.stages.map((entry) => `${entry.stage} ${entry.action_id} (#${entry.nonce})`).join(', '));

  // The object's state. Settled is not enough: the object must be in exactly the state the last
  // action left it in. Dual states that state twice, as the object's state_hash and as the
  // action's next_state_hash for it; both must be stated, and be the same hash (any 0x and
  // letter case aside). An object that has moved on since, even by an action that left custom as
  // it was, does not show this record. While that action is pending, nothing is compared yet.
  if (lastAction?.status === 'completed' && checks.object.status === 'pass') {
    const stateHash = object.json.state_hash;
    if (!statedHash(stateHash)) fail('object', 'Dual states no state_hash for the object, so it cannot be tied to the last action.');
    else if (!statedHash(lastAction.next)) fail('object', 'The last action states no next_state_hash, so the object cannot be tied to it.');
    else if (!sameHash(stateHash, lastAction.next)) {
      fail('object', "The object's state_hash is not the last action's next_state_hash: it has moved on since the agreement was completed.");
    } else if (owner && nonceOf(object.json.nonce) !== stages.length) {
      // One change per action, and nothing else: a permit or a transfer moves the nonce on too.
      fail('object', `The object's nonce is not ${stages.length}: Dual shows it changed other than by its ${inWords(stages.length)} actions.`);
    }
  }

  // The object's history (historyProblemsOf), for the owner-rule repair and for records made
  // under the owner rule, which are also held to the state change ids and nonces they name.
  if (readsHistory) {
    const { problems: historyProblems, lagging } = historyProblemsOf(record, stages, history, behind, owner);
    if (historyProblems.length > 0) fail('history', historyProblems.join('; '));
    else if (lagging) {
      behind = true;
      checks.history.status = 'unavailable';
      checks.history.detail = 'Dual has not listed every change to the object yet. Check again in a minute or two.';
    } else if (!behind) {
      const changes = v2 ? `A mint, then ${inWords(stages.length - 1)} updates` : 'Mint, update, update, update';
      pass(
        'history',
        `${changes} (nonces 1 to ${stages.length}) on object ${record.object_id}, held by ${record.owner} after each, ${owner ? 'each the state change the record names, ' : ''}and nothing else.`,
      );
    }
  }

  const statuses = list().map((item) => item.status);
  if (statuses.includes('fail')) return { outcome: 'fail', checks: list() };
  if (behind) {
    for (const key of ['object', 'actions', 'history']) {
      if (checks[key]?.status === 'not_run') {
        checks[key].status = 'unavailable';
        checks[key].detail = 'Dual has not settled the last action yet. Check again in a minute or two.';
      }
    }
    return { outcome: 'behind', checks: list() };
  }
  if (checks.predecessor) {
    const [, kind, ref, id, action, digest] = PREDECESSOR.exec(predecessor);
    try {
      const obj = await read(`/public/objects/${id}`);
      const log = await read('/public/action-logs', { id: action, limit: '1' });
      const found = obj.json;
      const previous = await openedLinkedSnapshot(record.predecessor_opening, record.owner, found?.custom, record.network);
      const lists = Array.isArray(log.json) ? [log.json] : Object.values(log.json ?? {}).filter(Array.isArray);
      const row = lists.length === 1 && lists[0].length === 1 ? lists[0][0] : null;
      const target = row?.affected_objects?.length === 1 && row.affected_objects[0];
      if (obj.status >= 500 || log.status >= 500) throw new Error('unavailable');
      if (id === record.object_id || ref === record.business_ref || obj.status !== 200 || log.status !== 200 ||
          found?.id !== id || !sameAddress(found.owner, record.owner) || previous?.stage !== 'completed' ||
          previous.organization_id !== record.organization_id || previous.business_ref !== ref ||
          previous.final_sha256 !== digest || row?.id !== action || row.name !== 'update' || row.status !== 'completed' ||
          !sameAddress(row.account, record.owner) || !sameHash(row.params?.data_hash, await dataHash(found.custom)) ||
          target?.id !== id || !statedHash(found.state_hash) || !sameHash(target.next_state_hash, found.state_hash)) {
        fail('predecessor', 'The named predecessor object, signed PDF digest or completing action differs.');
        return { outcome: 'fail', checks: list() };
      }
      checks.predecessor.isOriginal = previous.predecessor === undefined && previous.correction === undefined;
      pass('predecessor', `${kind === 'renewal' ? 'Renewal' : 'Amendment'} of ${ref}. Predecessor object ${id}, completion ${action}, signed PDF SHA-256 ${digest}.`);
    } catch {
      checks.predecessor.status = 'unavailable';
      checks.predecessor.detail = 'The predecessor could not be read from Dual.';
      return { outcome: 'unavailable', checks: list() };
    }
  }
  if (checks.correction) {
    const correction = await checkCorrection({ read, record, canonicalJson, dataHash });
    if (correction.status !== 'pass') {
      checks.correction.status = correction.status === 'behind' ? 'unavailable' : correction.status;
      checks.correction.detail = correction.detail;
      return { outcome: correction.status, checks: list() };
    }
    pass('correction', correction.detail);
  }
  return { outcome: 'pass', checks: list() };
}
