import { setDualLabel } from "../../brand/dual-label.js";
import { sha256Hex } from '../dual/lib/bytes.js';
import { VERDICT as SEAL } from '../dual/lib/seal-check.js';
import { checkAgainstDual, checkTenantFileSeal, recordProblems, receiptOrigin } from './record-check.js';
import { readVersionStatus, versionStatusText } from './version-status.js';
import { AGREEMENT_TYPE_LABELS, canonicalJson, isPrivateRecord } from './private-receipt-check.js';
import { MAX_FILE_BYTES, MAX_JSON_BYTES, splitVerificationBundle } from './verification-bundle.js';

const $ = (id) => document.getElementById(id);
const REF_PATTERN = /^SDT-[0-9A-Z]{12}$/;
const references = new URL(location.href).searchParams.getAll('ref');
const wanted = references[0] ?? null;
const invalidLink = references.length > 1 || (wanted !== null && !REF_PATTERN.test(wanted));
const state = { busy: false, current: null, currentPdf: null, receipt: null, receiptFileSha256: null, bundleReceipt: false, openPdf: null };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) {
    if (tag === 'code' || tag === 'option') node.textContent = text;
    else setDualLabel(node, text);
  }
  return node;
}

function setStatus(text, phase = '') {
  setDualLabel($('status'), text);
  $('status').dataset.phase = phase;
}

async function readJson(url, { site }) {
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: site ? 'same-origin' : 'omit',
    headers: { accept: 'application/json' },
    method: 'GET',
    mode: site ? 'same-origin' : 'cors',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  });
  const text = await response.text();
  if (text.length > MAX_JSON_BYTES) throw new Error('answer too large');
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

// Only the public object, template, history and action-log lookups used by the verifier.
const DUAL_READS = /^\/public\/(objects|templates)\/[0-9a-f]{24}$|^\/public\/objects\/[0-9a-f]{24}\/(state-changes|attributes)$|^\/public\/action-logs$/;

async function getDualJson(href, record) {
  const url = new URL(href);
  if (url.origin !== receiptOrigin(record) || !DUAL_READS.test(url.pathname)) {
    throw new Error('refused: not a public read on the agreement’s network');
  }
  const answer = await readJson(url.href, { site: false });
  if (answer.status === 408 || answer.status === 429 || answer.status >= 500) {
    throw new Error('Public Dual read temporarily unavailable');
  }
  return answer;
}

const STATE_WORDS = Object.freeze({
  pass: 'Passed',
  fail: 'Failed',
  unavailable: 'Could not be read',
  unrecognised: 'Not recognised',
  not_run: 'Not reached',
});
const STATE_MARKS = Object.freeze({ pass: '✓', fail: '✕', unavailable: '!', unrecognised: '?', not_run: '–' });

function checkItem({ title, status, detail }) {
  const normal = Object.hasOwn(STATE_WORDS, status) ? status : 'fail';
  const item = el('li', 'check');
  item.dataset.status = normal;
  const mark = el('span', 'check-mark', STATE_MARKS[normal]);
  mark.ariaHidden = 'true';
  item.append(mark);
  const head = el('div');
  head.append(el('span', 'check-title', title), document.createTextNode(' '), el('span', 'check-state', STATE_WORDS[normal]));
  item.append(head);
  if (detail) item.append(el('p', 'check-detail', detail));
  return item;
}

// All strings from a file, a certificate or a public record stay text, including the filename.
function showVerdict(tone, heading, summary, { retry = false, focus = true, checks = [] } = {}) {
  if (tone !== 'pass') {
    $('version-status').hidden = $('previous-version').hidden = true;
    clearPdfPreview();
  }
  $('verdict-box').dataset.tone = tone;
  $('verdict-mark').textContent = tone === 'pass' ? '✓' : tone === 'fail' ? '×' : '!';
  setDualLabel($('verdict'), heading);
  setDualLabel($('verdict-summary'), summary);
  $('verification-checks').replaceChildren(...checks.map(checkItem));
  $('verification-checks').hidden = checks.length === 0;
  $('recheck').hidden = !retry;
  $('result').hidden = false;
  if (focus) $('verdict').focus();
}

function showVersionStatus(version) {
  const panel = $('version-status');
  panel.dataset.status = version.status;
  const { title, detail } = versionStatusText(version);
  $('version-title').textContent = title;
  $('version-note').textContent = detail;
  const link = $('later-version');
  link.hidden = !version.successor;
  link.href = version.successor ? '/verify/tenant?ref=' + encodeURIComponent(version.successor) : '';
  link.textContent = version.status === 'linked_renewal' ? 'Check the signed renewal' : 'Check the signed amendment';
  panel.hidden = false;
}

function showPublicRecord(record, dual, requestedDual) {
  const reference = `Agreement ${record.business_ref}: organization ${record.organization_id}, object ${record.object_id}.`;
  const origin = receiptOrigin(record);
  let provenance = origin ? 'This browser made no request to Dual.' : 'No public network read was made.';
  if (requestedDual && origin) {
    const host = new URL(origin).host;
    provenance = dual.outcome === 'pass'
      ? `Public record read from ${host} by this browser.`
      : dual.outcome === 'unavailable'
        ? `This browser requested the public record from ${host} but could not complete the lookup.`
        : `This browser queried ${host}. See the individual checks below.`;
  }
  setDualLabel($('dual-about'), `${reference} ${provenance}`);
  $('dual-checks').replaceChildren(...dual.checks.map(checkItem));
  $('dual-details').hidden = false;
}

function clearPdfPreview() {
  if (state.openPdf) URL.revokeObjectURL(state.openPdf);
  state.openPdf = null;
  $('open-pdf').hidden = true;
  $('open-pdf').href = '';
}

async function setHolderReceipt(file, caption, { fromBundle = false } = {}) {
  if (file.size > MAX_JSON_BYTES) throw new Error('Holder receipt is too large');
  const receiptBytes = await file.arrayBuffer();
  const parsed = JSON.parse(new TextDecoder().decode(receiptBytes));
  if (!isPrivateRecord(parsed) || recordProblems(parsed).length) throw new Error('Holder receipt is not recognised');
  state.receiptFileSha256 = await sha256Hex(new Uint8Array(receiptBytes));
  state.receipt = parsed;
  state.bundleReceipt = fromBundle;
  $('independent-check').hidden = false;
  $('remove-receipt').hidden = false;
  $('receipt-name').textContent = caption;
}

function clearHolderReceipt() {
  state.receipt = null;
  state.receiptFileSha256 = null;
  state.bundleReceipt = false;
  $('independent-check').hidden = true;
  $('remove-receipt').hidden = true;
  $('receipt-name').textContent = 'For private agreements without a bundle';
}

function setBusy(busy) {
  state.busy = busy;
  $('sheet').ariaBusy = String(busy);
  for (const id of ['choose', 'choose-receipt', 'remove-receipt', 'trusted-receipt']) {
    $(id).disabled = busy;
  }
}

async function findPublicRecord(sha256) {
  // A link names exactly one legacy agreement. Without a link, look up the locally computed
  // fingerprint in the full public registry. No part of the PDF or its name is sent.
  let ref = wanted;
  if (ref === null) {
    setStatus('Finding the published agreement…', 'busy');
    const registry = await readJson('/api/dual-tenant/verify/registry', { site: true });
    if (registry.status !== 200 || !Array.isArray(registry.json?.agreements)) {
      showVerdict('wait', 'Agreement list unavailable', 'The published agreement list could not be read. Try the check again.', { retry: true });
      return;
    }
    const matches = registry.json.agreements.filter(entry =>
      REF_PATTERN.test(entry?.business_ref) && entry.final_sha256 === sha256,
    );
    if (matches.length === 0) {
      showVerdict('wait', 'No matching agreement', 'Try the original sealed PDF and the verification link from the sender. For a private agreement, use the verification bundle or add the holder receipt that came with the PDF.');
      return;
    }
    if (matches.length > 1) {
      showVerdict('wait', 'Agreement link needed', 'More than one agreement has this fingerprint. Open the verification link for the agreement you want to check.');
      return;
    }
    ref = matches[0].business_ref;
  }
  setStatus('Reading the published agreement…', 'busy');
  const answer = await readJson(`/api/dual-tenant/verify/${encodeURIComponent(ref)}`, { site: true });
  if (answer.status !== 200 || !answer.json) {
    showVerdict('wait', 'Agreement record unavailable', `This site’s published record for ${ref} could not be read.`, { retry: true });
    return;
  }
  return answer.json;
}

async function run(file) {
  if (!file || state.busy || invalidLink || !globalThis.crypto?.subtle) return;
  const isBundle = file.name.toLowerCase().endsWith('.signudoc');
  setBusy(true);
  if (file !== state.current && (state.bundleReceipt || (isBundle && state.receipt))) {
    clearHolderReceipt();
    $('trusted-receipt').value = '';
  }
  state.current = file;
  state.currentPdf = isBundle ? null : file;
  $('sheet-empty').hidden = true;
  $('sheet-file').hidden = false;
  $('file-name').textContent = file.name;
  $('file-size').textContent = `${file.size.toLocaleString('en')} bytes`;
  $('choose-label').textContent = 'Change file';
  clearPdfPreview();
  $('result').hidden = true;
  $('previous-version').hidden = true;
  $('previous-version').href = '';
  $('dual-details').open = $('seal-details').open = false;
  $('dual-details').hidden = $('seal-details').hidden = true;
  $('seal-checks').replaceChildren();
  setStatus(isBundle ? 'Opening the verification bundle on this device…' : 'Reading the PDF on this device…', 'busy');

  const checks = [];
  try {
    let pdf = file;
    if (isBundle) {
      try {
        const contents = await splitVerificationBundle(file);
        await setHolderReceipt(contents.receipt, 'Holder receipt included in the bundle', { fromBundle: true });
        pdf = new File([contents.pdf], `${state.receipt.business_ref}-sealed.pdf`, { type: 'application/pdf' });
        state.currentPdf = pdf;
      } catch {
        clearHolderReceipt();
        showVerdict('fail', 'Verification bundle not recognised', 'Download the bundle again or choose the sealed PDF and its holder receipt separately.');
        return;
      }
    }

    if (pdf.size === 0) {
      showVerdict('fail', 'This file is empty', 'Choose the sealed PDF you received from the sender.');
      return;
    }
    if (pdf.size > MAX_FILE_BYTES) {
      showVerdict('fail', 'This file is too large', 'The verifier can read a PDF up to 64 MiB.');
      return;
    }
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    const sha256 = await sha256Hex(bytes);
    $('file-sha256').textContent = sha256;
    $('seal-details').hidden = false;

    const record = state.receipt ?? await findPublicRecord(sha256);
    if (!record) return;
    const origin = receiptOrigin(record);
    if (!origin) {
      showVerdict('fail', 'Network mismatch', 'The agreement’s network and verification address do not match a supported Dual network.');
      return;
    }
    const ref = wanted ?? record.business_ref;
    if (record.business_ref !== ref) {
      if (state.receipt) {
        showVerdict('fail', 'Receipt is for another agreement', `This link is for ${ref}. The holder receipt names ${record.business_ref}. Ask the sender for the verification bundle or matching PDF and receipt for ${ref}.`);
      } else {
        showVerdict('fail', 'Agreement record does not match this link', `The published record does not match agreement ${ref}. Ask the sender for the verification link for this PDF.`);
      }
      return;
    }

    const trustedPin = $('trusted-receipt').value.trim().toLowerCase();
    const independentReceipt = Boolean(state.receipt && trustedPin);
    if (independentReceipt && (!/^[a-f0-9]{64}$/.test(trustedPin) || state.receiptFileSha256 !== trustedPin)) {
      showVerdict('fail', 'Receipt fingerprint mismatch', 'The selected receipt does not match the fingerprint you supplied. Check it with the sender.');
      return;
    }
    if (state.receipt && !independentReceipt) {
      setStatus('Confirming the holder receipt with SignuDoc…', 'busy');
      const receiptSha256 = await sha256Hex(new TextEncoder().encode(canonicalJson(record)));
      const response = await fetch('/api/dual-tenant/verify/holder', {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', headers: {'content-type':'application/json'},
        body: JSON.stringify({objectId: record.object_id, receiptSha256}),
      }).catch(() => null);
      const confirmation = response?.ok ? await response.json().catch(() => null) : null;
      if (typeof confirmation?.confirmed !== 'boolean') {
        showVerdict('wait', 'Verification incomplete', 'SignuDoc could not confirm the holder receipt. Try again later or use the receipt fingerprint you got separately from the sender.', { retry: true });
        return;
      }
      if (!confirmation.confirmed) {
        showVerdict('fail', 'Not verified', 'This installation could not confirm that it issued this holder receipt.');
        return;
      }
    }
    setStatus('Checking the PDF seal on this device…', 'busy');
    const seal = await checkTenantFileSeal(record, bytes, independentReceipt ? 'in the independently matched receipt' : state.receipt ? 'in the confirmed holder receipt' : `published by this site for ${ref}`);
    const sealPass = seal.verdict === SEAL.VALID_PINNED && seal.pin?.matches === true && seal.coverage?.covers_whole_file === true;
    $('seal-checks').replaceChildren(...seal.checks.map(checkItem));
    if (sealPass) {
      const algorithm = seal.signed_attributes?.signature_algorithm;
      const title = algorithm === 'ML-DSA-65' ? 'PDF seal (NIST FIPS 204 ML-DSA-65)'
        : algorithm === 'RSASSA-PKCS1-v1_5' ? 'PDF seal (RSA)' : 'PDF seal';
      checks.push({ title, status: 'pass', detail: 'The installation seal covers the entire PDF.' });
    }

    // The verifier decides whether the local file and published record permit any direct read.
    let requestedDual = false;
    const dual = await checkAgainstDual({
      record, fileSha256: sha256, sealHolds: sealPass,
      getJson: (url) => {
        if (!requestedDual) setStatus('Checking the public record on Dual…', 'busy');
        requestedDual = true;
        return getDualJson(url, record);
      },
    });
    if (state.receipt && dual.outcome === 'pass') {
      const attributes = await getDualJson(`${origin}/public/objects/${record.object_id}/attributes?limit=1`, record).catch(() => null);
      const list = attributes?.json?.attributes;
      const check = { id: 'attributes', title: 'The object has no public attributes' };
      if (attributes?.status !== 200 || !Array.isArray(list)) {
        dual.checks.push({ ...check, status: 'unavailable', detail: 'Dual’s public attributes could not be read.' });
        dual.outcome = 'unavailable';
      } else {
        const empty = list.length === 0 && !attributes.json.next;
        dual.checks.push({ ...check, status: empty ? 'pass' : 'fail',
          detail: empty ? 'Dual lists no extra attributes on this object.' : 'Dual lists extra public attributes on this object.' });
        if (!empty) dual.outcome = 'fail';
      }
    }
    showPublicRecord(record, dual, requestedDual);
    setStatus(dual.outcome === 'unavailable' ? `Check incomplete for ${ref}.` : `Checked ${file.name} against ${ref}.`);
    if (sealPass && dual.outcome === 'pass') {
      if (state.receipt && record.agreement_type) {
        checks.push({ title: 'Agreement type', status: 'pass', detail: AGREEMENT_TYPE_LABELS[record.agreement_type] });
      }
      checks.push({
        title: 'Agreement record on Dual',
        status: 'pass',
        detail: state.receipt
          ? 'The holder receipt matches the fingerprints recorded for the agreement on Dual.'
          : 'The PDF fingerprint matches the sender’s completed agreement on Dual.',
      });
      state.openPdf = URL.createObjectURL(new Blob([bytes], {type: 'application/pdf'}));
      $('open-pdf').href = state.openPdf;
      $('open-pdf').hidden = false;
      const parent = dual.checks.find(item => item.id === 'predecessor' && item.status === 'pass');
      if (parent) {
        const ref = record.stages[0].snapshot.predecessor.split(':')[1];
        if (REF_PATTERN.test(ref)) {
          const link = $('previous-version');
          link.href = record.predecessor_opening ? '/verify/tenant' : '/verify/tenant?ref=' + encodeURIComponent(ref);
          link.textContent = parent.isOriginal ? 'Check the signed original' : 'Check the previous signed version';
          if (record.predecessor_opening) link.textContent += ' with its holder receipt';
          link.hidden = false;
        }
      }
      const policy = record.stages[0].snapshot.signer_assurance;
      const assurance = policy
        ? 'The receipt records ' + (policy === 'sk-smart-id-demo-v1' ? 'SK Smart-ID Demo' : 'certificate signing') + '. Certificate-chain trust and revocation require a separate check.'
        : 'An email code shows access to the invited mailbox. This file check does not establish signer authority or which pages were read.';
      let viewReport = 'This record does not say whether a signer’s browser reported the displayed document.';
      if (state.receipt && Array.isArray(record.browser_view_reports)) {
        viewReport = record.browser_view_reports.length
          ? 'The receipt records a browser report of the PDF and fields presented for signer positions ' + record.browser_view_reports.join(', ') + '.'
          : 'The receipt records no signer browser reports of the displayed document.';
      }
      showVerdict('pass', 'File unchanged since sealing', `${assurance} ${viewReport}`, { checks });
      $('version-status').dataset.status = 'checking';
      $('version-title').textContent = 'Checking for a later signed version…';
      $('version-note').textContent = '';
      $('later-version').hidden = true;
      $('version-status').hidden = false;
      showVersionStatus(await readVersionStatus({
        record,
        independentReceipt,
        receiptSha256: state.receipt
          ? await sha256Hex(new TextEncoder().encode(canonicalJson(record)))
          : undefined,
        get: async (path, options) => {
          const response = await fetch(path, {
            ...options, credentials: 'omit', cache: 'no-store', redirect: 'error',
            referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(30000),
          });
          if (!response.ok) return null;
          const body = await response.text();
          return body.length <= 4096 ? JSON.parse(body) : null;
        },
      }));
    } else if (dual.checks.some(item => item.id === 'file' && item.status === 'fail')) {
      const pairing = state.receipt ? 'holder receipt' : 'agreement link';
      const replacement = state.receipt ? 'verification bundle or matching PDF and receipt' : 'original sealed PDF and its verification link';
      showVerdict('fail', 'PDF differs from the sealed copy', `This PDF’s fingerprint differs from the sealed copy for ${ref}. It may have been changed or paired with the wrong ${pairing}. Use the sender’s ${replacement}.`);
    } else if (seal.verdict === SEAL.REJECTED || dual.outcome === 'fail') {
      const summary = [seal.verdict === SEAL.REJECTED && seal.summary, dual.checks.find(item => item.status === 'fail')?.detail]
        .filter(Boolean).join(' ');
      showVerdict('fail', 'Not verified', summary, { checks });
    } else if (dual.outcome === 'behind') {
      showVerdict('wait', 'The public record is still settling', 'Dual has yet to settle the last action. Check again in a minute or two.', { retry: true, checks });
    } else if (dual.outcome === 'unavailable') {
      showVerdict('wait', 'Dual lookup unavailable', `The PDF seal passed on this device. The public record for ${ref} could not be checked on Dual. Select Check again in a few minutes.`, { retry: true, checks });
    } else {
      showVerdict('wait', 'Verification incomplete', seal.summary, { retry: true, checks });
    }
  } catch {
    showVerdict('wait', 'Verification incomplete', 'The file or a public record could not be read. Try again or choose another PDF.', { retry: true, checks });
  } finally {
    if ($('status').dataset.phase === 'busy') setStatus('');
    setBusy(false);
  }
}

function start() {
  if (invalidLink) {
    $('reset-reference').hidden = false;
    showVerdict('fail', 'Invalid agreement link', 'Ask the sender for the verification link for this agreement.', { focus: false });
    return;
  }
  if (wanted !== null) {
    $('ref-value').textContent = wanted;
    $('ref').hidden = false;
  }
  if (!globalThis.crypto?.subtle) {
    showVerdict('wait', 'Secure connection required', 'Open this page over HTTPS to check a seal on this device.', { focus: false });
    return;
  }

  $('choose').disabled = false;
  $('choose').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', async (event) => {
    const [file] = event.target.files;
    event.target.value = '';
    await run(file);
  });
  $('choose-receipt').addEventListener('click', () => $('receipt').click());
  $('receipt').addEventListener('change', async (event) => {
    const [file] = event.target.files;
    event.target.value = '';
    if (!file || state.busy) return;
    setBusy(true);
    try {
      await setHolderReceipt(file, `Holder receipt: ${file.name}`);
    } catch {
      clearPdfPreview();
      clearHolderReceipt();
      $('dual-details').hidden = $('seal-details').hidden = $('previous-version').hidden = true;
      $('receipt-name').textContent = 'That holder receipt could not be read';
      showVerdict('fail', 'Holder receipt not recognised', 'Choose the holder receipt supplied with the sealed PDF.', { focus: true });
      return;
    } finally {
      setBusy(false);
    }
    if (state.currentPdf) await run(state.currentPdf);
  });
  $('remove-receipt').addEventListener('click', async () => {
    clearHolderReceipt();
    $('trusted-receipt').value = '';
    if (state.currentPdf) await run(state.currentPdf);
  });
  $('trusted-receipt').addEventListener('input', () => {
    clearPdfPreview();
    $('result').hidden = true;
    setStatus('Select Check with this fingerprint to verify again.');
  });
  $('apply-receipt-pin').addEventListener('click', () => {
    if (state.current) void run(state.current);
    else setStatus('Choose the sealed PDF to check it with the receipt.');
  });
  $('recheck').addEventListener('click', () => run(state.current));
  const sheet = $('sheet');
  for (const type of ['dragenter', 'dragover']) {
    sheet.addEventListener(type, (event) => {
      event.preventDefault();
      if (!state.busy) sheet.classList.add('is-over');
    });
  }
  sheet.addEventListener('dragleave', (event) => {
    if (!sheet.contains(event.relatedTarget)) sheet.classList.remove('is-over');
  });
  sheet.addEventListener('drop', (event) => {
    event.preventDefault();
    sheet.classList.remove('is-over');
    run(event.dataTransfer?.files?.[0]);
  });
  for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
}

start();
