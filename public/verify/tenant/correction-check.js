import { linkedNativeSnapshot, openedLinkedSnapshot } from './linked-agreement.js';
import { agreementTypeMatchesLinks, supportsAgreementType } from './private-receipt-check.js';
const pointerPattern = /^v[12]:([0-9a-f]{24}):([A-Za-z0-9_-]{1,128}):([0-9a-f]{24}):([A-Za-z0-9_-]{1,128})$/;
const sha = /^[0-9a-f]{64}$/;
const objectIdPattern = /^[0-9a-f]{24}$/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonce = (value) => Number.isSafeInteger(value) ? value : typeof value === 'string' && /^(0|[1-9][0-9]{0,14})$/.test(value) ? Number(value) : NaN;
const noState = (value) => value == null || (typeof value === 'string' && /^(0x)?0*$/i.test(value));
const state = (value) => typeof value === 'string' && /^(0x)?[a-f0-9]{64}$/i.test(value) ? value.toLowerCase().replace(/^0x/, '') : null;
const ownedBy = (value, owner) => typeof value === 'string' && value.toLowerCase() === owner;
const result = (status, detail) => ({ status, detail });

function validIssued(snapshot, record, issued) {
  if (!object(snapshot) || snapshot.stage !== 'issued' || snapshot.organization_id !== record.organization_id ||
      !/^SDT-[0-9A-Z]{12}$/.test(snapshot.business_ref) || snapshot.business_ref === record.business_ref ||
      !sha.test(snapshot.manifest_sha256) || !sha.test(snapshot.source_sha256) ||
      snapshot.source_sha256 !== issued.source_sha256 || snapshot.final_sha256 !== '') return false;

  const keys = ['schema', 'business_ref', 'stage', 'organization_id', 'source_sha256', 'manifest_sha256', 'final_sha256'];
  if (snapshot.schema === 'signudoc-tenant-agreement-v1') {
    keys.push('first_sha256', 'second_sha256');
    if (snapshot.first_sha256 !== '' || snapshot.second_sha256 !== '') return false;
  } else if (snapshot.schema === 'signudoc-tenant-agreement-v2') {
    keys.push('signer_count', 'signed_count', 'evidence_sha256', 'previous_evidence_sha256');
    if (!/^(?:[1-9]|10)$/.test(snapshot.signer_count) || snapshot.signed_count !== '0' ||
        snapshot.evidence_sha256 !== '' || snapshot.previous_evidence_sha256 !== '') return false;
    if (Object.hasOwn(snapshot, 'routing_plan')) {
      keys.push('routing_plan');
      const groups = typeof snapshot.routing_plan === 'string' ? snapshot.routing_plan.split(',') : [];
      if (groups.length !== Number(snapshot.signer_count) || groups[0] !== '1' ||
          groups.some((g, i) => !/^(?:[1-9]|10)$/.test(g) || (i && (Number(g) < Number(groups[i - 1]) || Number(g) > Number(groups[i - 1]) + 1)))) return false;
    }
    if (Object.hasOwn(snapshot, 'correction')) {
      keys.push('correction');
      if (!pointerPattern.test(snapshot.correction) || snapshot.correction.startsWith('v2:')) return false;
    }
    if (Object.hasOwn(snapshot, 'agreement_type')) {
      keys.push('agreement_type');
      if (!record.correction_opening || !supportsAgreementType(record) ||
          !agreementTypeMatchesLinks(snapshot.agreement_type, snapshot.predecessor, snapshot.correction)) return false;
    }
  } else return false;
  return Object.keys(snapshot).length === keys.length && keys.every((key) => Object.hasOwn(snapshot, key) && typeof snapshot[key] === 'string');
}

// Both the action receipt and the object's full history must identify the same sole mint.
async function readMint(read, objectId, actionId, owner, dataHash) {
  const label = `Object ${objectId}, mint ${actionId}`;
  const [obj, log, history] = await Promise.all([
    read(`/public/objects/${objectId}`),
    read('/public/action-logs', { id: actionId, limit: '1' }),
    read(`/public/objects/${objectId}/state-changes`, { limit: '2' }),
  ]);
  if ([obj, log, history].some((answer) => answer.status !== 200)) return result('unavailable', `${label}: Dual could not return all three public reads.`);
  const item = obj.json;
  if (!object(item) || item.id !== objectId || !objectIdPattern.test(item.template_id) || !ownedBy(item.owner, owner) ||
      nonce(item.nonce) !== 1 || !state(item.state_hash) || !object(item.custom)) return result('fail', `${label}: object identity, ownership or state differs.`);
  const actions = Array.isArray(log.json) ? log.json : log.json?.action_logs;
  const changes = history.json?.state_changes;
  if (!Array.isArray(actions) || actions.length > 1 || !Array.isArray(changes) || changes.length > 1 ||
      (history.json.next != null && history.json.next !== '')) return result('fail', `${label}: Dual did not return exactly the expected mint history.`);
  const change = changes[0];
  const stateHash = state(item.state_hash);
  if (changes.length && (!object(change) || change.object_id !== objectId || change.action_id !== actionId || change.action_name !== 'mint' ||
      !ownedBy(change.current_owner, owner) || nonce(change.prev_nonce) !== 0 || nonce(change.next_nonce) !== 1 ||
      !noState(change.prev_state_hash) || state(change.next_state_hash) !== stateHash ||
      !(typeof change.id === 'string' && change.id.length > 0 || Number.isSafeInteger(change.id) && change.id >= 0))) {
    return result('fail', `${label}: the state change differs from the object's mint.`);
  }
  const action = actions[0];
  const digest = await dataHash(item.custom);
  if (actions.length && (!object(action) || action.id !== actionId || action.name !== 'mint' || !ownedBy(action.account, owner) ||
      !(nonce(action.nonce) >= 0) || action.params?.data_hash !== digest ||
      action.params?.template_id !== item.template_id || nonce(action.params?.num) !== 1 ||
      (action.params?.to != null && !ownedBy(action.params.to, owner)) ||
      !['completed', 'pending'].includes(action.status))) return result('fail', `${label}: the mint differs from the expected owner, template or snapshot.`);
  if (action?.status === 'completed') {
    const affected = action.affected_objects;
    if (!Array.isArray(affected) || affected.length !== 1 || affected[0]?.id !== objectId ||
        affected[0].template_id !== item.template_id || !noState(affected[0].prev_state_hash) ||
        state(affected[0].next_state_hash) !== stateHash || typeof affected[0].state_change_id !== 'string' ||
        !affected[0].state_change_id || (change && affected[0].state_change_id !== String(change.id))) {
      return result('fail', `${label}: the settled mint does not match the object's state and history.`);
    }
  }
  if (!change || action?.status !== 'completed') return result('behind', `${label}: Dual has yet to list the completed mint and its state change.`);
  return { status: 'pass', snapshot: item.custom, digest };
}

export function validPriorSignatures(prior) {
  return (
    Array.isArray(prior) &&
    prior.length >= 1 &&
    prior.length <= 9 &&
    prior.every(
      (item) =>
        object(item) &&
        Object.keys(item).length === 2 &&
        typeof item.actionId === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(item.actionId) &&
        typeof item.evidenceSha256 === 'string' &&
        sha.test(item.evidenceSha256),
    )
  );
}

// A native object exposes its latest custom data. Reconstruct each historical snapshot from
// the immutable source, manifest and the published salted evidence digests, then check its
// actual owner's action receipt and the uninterrupted state changes, from mint to withdrawal.
async function readPrefix(read, record, issued, oldId, oldAction, withdrawalAction, canonicalJson, dataHash) {
  const prior = record.previous_signatures;
  const fail = () =>
    result('fail', 'The original version, signature evidence or native action history differs.');
  if (!validPriorSignatures(prior)) return fail();
  const actions = [oldAction, ...prior.map((p) => p.actionId)];
  if (
    new Set([...actions, withdrawalAction, ...record.stages.map((s) => s.action_id)]).size !==
    actions.length + 1 + record.stages.length
  )
    return fail();
  const [obj, history, ...logs] = await Promise.all([
    read(`/public/objects/${oldId}`),
    read(`/public/objects/${oldId}/state-changes`, { limit: String(actions.length + 1) }),
    ...actions.map((id) => read('/public/action-logs', { id, limit: '1' })),
  ]);
  if ([obj, history, ...logs].some((r) => r.status !== 200))
    return result('unavailable', 'Original signature history is unavailable on Dual.');
  const item = obj.json;
  if (
    !object(item) ||
    item.id !== oldId ||
    !ownedBy(item.owner, record.owner) ||
    !objectIdPattern.test(item.template_id) ||
    nonce(item.nonce) !== actions.length ||
    !state(item.state_hash) ||
    !object(item.custom)
  )
    return fail();
  const opening = record.correction_opening;
  const issue = opening ? opening.snapshot : {
    ...item.custom,
    stage: 'issued',
    signed_count: '0',
    previous_evidence_sha256: '',
    evidence_sha256: '',
  };
  if (
    issue?.schema !== 'signudoc-tenant-agreement-v2' ||
    issue.correction !== undefined ||
    !validIssued(issue, record, issued) ||
    Number(issue.signer_count) !== record.signer_count + prior.length
  )
    return fail();
  if (issue.routing_plan !== undefined) {
    const groups = issue.routing_plan.split(',').slice(prior.length).map(Number);
    if (issued.routing_plan !== groups.map((g) => g - groups[0] + 1).join(',')) return fail();
  } else if (issued.routing_plan !== undefined) return fail();

  const tr = await read(`/public/templates/${item.template_id}`);
  if (tr.status !== 200) return result('unavailable', 'The original Dual template is unavailable.');
  const template = tr.json;
  if (
    !object(template) ||
    template.id !== item.template_id ||
    template.name !== (opening ? opening.template_name : `signudoc-agreement-${issue.business_ref.toLowerCase()}`) ||
    template.factory?.max_supply !== 1 ||
    template.factory?.minted_count !== 1 ||
    !Array.isArray(template.actions) ||
    canonicalJson([...template.actions].sort((a, b) => String(a?.name).localeCompare(String(b?.name)))) !==
      canonicalJson([{ name: 'mint', access: { type: 'private' } }, { name: 'update' }]) ||
    canonicalJson(template.object?.custom) !==
      canonicalJson(opening ? {fingerprint: ''} : Object.fromEntries(Object.keys(issue).map((k) => [k, ''])))
  )
    return fail();

  const changes = history.json?.state_changes;
  if (
    !Array.isArray(changes) ||
    changes.length > actions.length ||
    (history.json.next != null && history.json.next !== '')
  )
    return fail();
  if (changes.length < actions.length)
    return result('behind', 'Dual has yet to index the original signature history.');
  const rows = [...changes].sort((a, b) => nonce(a?.next_nonce) - nonce(b?.next_nonce));
  let previousState = null,
    previousNonce = -1,
    digest;
  const changeIds = new Set();
  for (const [i, actionId] of actions.entries()) {
    const snapshot =
      i === 0
        ? issue
        : {
            ...issue,
            stage: `signed_${i}`,
            signed_count: String(i),
            evidence_sha256: prior[i - 1].evidenceSha256,
            previous_evidence_sha256: i > 1 ? prior[i - 2].evidenceSha256 : '',
          };
    const native = await linkedNativeSnapshot(opening, record.owner, snapshot, record.network);
    if (!native) return fail();
    digest = await dataHash(native);
    if (i === actions.length - 1 && canonicalJson(native) !== canonicalJson(item.custom)) return fail();
    const reply = logs[i].json;
    const entries = Array.isArray(reply) ? reply : reply?.action_logs;
    if (!Array.isArray(entries) || entries.length > 1) return fail();
    if (!entries.length || entries[0]?.status === 'pending')
      return result('behind', 'Dual has yet to settle the original signature history.');
    const log = entries[0],
      row = rows[i],
      affected = log?.affected_objects?.[0];
    const name = i === 0 ? 'mint' : 'update';
    if (
      !object(log) ||
      log.id !== actionId ||
      log.name !== name ||
      log.status !== 'completed' ||
      !ownedBy(log.account, record.owner) ||
      !(nonce(log.nonce) > previousNonce) ||
      log.params?.data_hash !== digest ||
      (i === 0
        ? log.params?.template_id !== item.template_id ||
          nonce(log.params?.num) !== 1 ||
          (log.params?.to != null && !ownedBy(log.params.to, record.owner))
        : log.params?.id !== oldId) ||
      !Array.isArray(log.affected_objects) ||
      log.affected_objects.length !== 1 ||
      affected?.id !== oldId ||
      affected.template_id !== item.template_id ||
      !object(row) ||
      row.object_id !== oldId ||
      row.action_id !== actionId ||
      row.action_name !== name ||
      !ownedBy(row.current_owner, record.owner) ||
      !((typeof row.id === 'string' && row.id) || (Number.isSafeInteger(row.id) && row.id >= 0)) ||
      changeIds.has(String(row.id)) ||
      affected.state_change_id !== String(row.id) ||
      nonce(row.prev_nonce) !== i ||
      nonce(row.next_nonce) !== i + 1 ||
      (i === 0
        ? !noState(row.prev_state_hash) || !noState(affected.prev_state_hash)
        : state(row.prev_state_hash) !== previousState || state(affected.prev_state_hash) !== previousState) ||
      !state(row.next_state_hash) ||
      state(row.next_state_hash) === previousState ||
      state(row.next_state_hash) !== state(affected.next_state_hash)
    )
      return fail();
    previousState = state(row.next_state_hash);
    previousNonce = nonce(log.nonce);
    changeIds.add(String(row.id));
  }
  if (previousState !== state(item.state_hash)) return fail();
  return { status: 'pass', snapshot: issue, digest, step: `signed_${prior.length}`, lastAction: actions.at(-1) };
}

/** The public record and its issued snapshot have already passed the normal v2 checks. */
export async function checkCorrection({ read, record, canonicalJson, dataHash }) {
  const issued = record?.stages?.[0]?.snapshot;
  const pointer = typeof issued?.correction === 'string' && pointerPattern.exec(issued.correction);
  if (!pointer || !['signudoc-tenant-record-v2', 'signudoc-private-agreement-receipt-v1'].includes(record.record_schema) || !/^0x[0-9a-f]{40}$/.test(record.owner)) return result('fail', 'The replacement does not identify a valid correction.');
  const [, oldId, oldAction, withdrawalId, withdrawalAction] = pointer;
  if (new Set([oldId, withdrawalId, record.object_id]).size !== 3 || oldAction === withdrawalAction ||
      record.stages.some((stage) => stage.action_id === oldAction || stage.action_id === withdrawalAction)) return result('fail', 'The correction reuses an object or action.');
  let original, withdrawal;
  try {
    [original, withdrawal] = await Promise.all([
      issued.correction.startsWith('v2:') ? readPrefix(read, record, issued, oldId, oldAction, withdrawalAction, canonicalJson, dataHash)
        : readMint(read, oldId, oldAction, record.owner, dataHash),
      readMint(read, withdrawalId, withdrawalAction, record.owner, dataHash),
    ]);
  } catch {
    return result('unavailable', 'Dual could not be read from this device.');
  }
  if (original.status === 'pass' && !issued.correction.startsWith('v2:') && record.correction_opening) {
    original.snapshot = await openedLinkedSnapshot(record.correction_opening, record.owner, original.snapshot, record.network);
  }
  if (original.status === 'pass' && !validIssued(original.snapshot, record, issued)) return result('fail', `Original object ${oldId} does not hold issuance for the same source document and organization.`);
  for (const status of ['fail', 'unavailable', 'behind']) {
    const problem = [original, withdrawal].find((mint) => mint.status === status);
    if (problem) return problem;
  }
  const expected = {
    schema: 'signudoc-withdrawal-v1', business_ref: original.snapshot.business_ref, organization_id: record.organization_id,
    owner_address: record.owner, agreement_object_id: oldId, source_sha256: issued.source_sha256,
    manifest_sha256: original.snapshot.manifest_sha256, confirmed_step: original.step ?? 'issued', confirmed_action_id: original.lastAction ?? oldAction,
    confirmed_data_hash: original.digest, withdrawal: 'withdrawn',
  };
  if (canonicalJson(withdrawal.snapshot) !== canonicalJson(expected)) return result('fail', `Withdrawal object ${withdrawalId} does not match original issuance ${oldAction}.`);
  if (original.step) return result('pass', `Original version ${original.snapshot.business_ref}, manifest SHA-256 ${original.snapshot.manifest_sha256}, object ${oldId}: issuance ${oldAction} and original signature actions ${record.previous_signatures.map(p=>p.actionId).join(', ')} confirmed. Withdrawal ${withdrawalId} (${withdrawalAction}) closes that version. The replacement records the remaining recipients separately.`);
  return result('pass', `Original object ${oldId} (issue ${oldAction}) and withdrawal object ${withdrawalId} (mint ${withdrawalAction}) match this replacement's source document and owner.`);
}
