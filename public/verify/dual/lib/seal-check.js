import { concatBytes, sha256Hex } from './bytes.js';
import { CmsProblem, verifyDetachedCms } from './cms.js';
import { DETACHED_SUBFILTERS, describeCoverageGap, extractCms, fileText, findByteRanges, measureSeal } from './pdf-seal.js';

/**
 * The seal check, in the browser.
 *
 * An install seals a finished PDF with a key of its own. The seal is a detached CMS signature
 * over the file. This check answers one question about a PDF someone was handed: is it, byte
 * for byte, what the holder of the pinned certificate sealed?
 *
 * It says yes only when all of these hold:
 *   1. the file carries exactly one signature;
 *   2. the signature covers every byte of the file except its own value;
 *   3. the signature is a detached CMS signature of a kind this check verifies;
 *   4. it verifies under the certificate inside it, and its signed attributes name this
 *      content and that certificate;
 *   5. that certificate has the pinned SHA-256 fingerprint.
 *
 * The verdicts and reasons are those of the command-line seal check
 * (sandbox-proof/seal-check). There, openssl verifies the signature; here the browser's own
 * cryptography does. Nothing is sent anywhere: the file is read from memory and the answer is
 * computed on this device.
 */

export const TOOL = Object.freeze({ name: 'dual-seal-check-browser', version: '1.0.0' });

export const VERDICT = Object.freeze({
  VALID_PINNED: 'SEAL_VALID_PINNED',
  INTACT_UNPINNED: 'SEAL_INTACT_UNPINNED',
  REJECTED: 'REJECTED',
  UNRECOGNISED: 'UNRECOGNISED',
});

const TITLES = Object.freeze({
  seal_present: 'The file carries exactly one signature',
  covers_every_byte: 'The signature covers every byte except its own value',
  signature_kind: 'The signature is a detached CMS signature',
  signature_verifies: 'The signature verifies, and its signed attributes name this content and this certificate',
  signer_matches_pin: 'The certificate that made it is the pinned one',
});

const SHOWS_PINNED = Object.freeze([
  'Every byte of this file, except the signature value itself, is what was sealed.',
  'The seal was made with the private key of the pinned certificate.',
]);
const SHOWS_UNPINNED = Object.freeze([
  'Every byte of this file, except the signature value itself, is what was sealed by whoever holds the key of the certificate inside it.',
]);

const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** A fingerprint as people write it: hex, with or without colons, either case. */
export function normaliseFingerprint(text) {
  const value = String(text).trim().replace(/^sha-?256[:=\s]*/i, '').replace(/[:\s]/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(value) ? value : null;
}

/**
 * Runs the whole check on a file already in memory.
 *
 * bytes      the whole file, as a Uint8Array
 * pinSha256  the pinned certificate fingerprint (lower-case hex), or null
 *
 * @param {{ bytes: Uint8Array, pinSha256?: string | null, pinSource?: string }} input
 */
export async function checkSeal(input) {
  return checkOneSeal(input, null);
}

// Long-term validation may append a security store and a timestamp. SignuDoc
// then seals every byte again. Check both installation seals against the same
// trusted key; the timestamp's trust status remains a separate PDF-reader check.
export async function checkWorkspaceSeal(input) {
  const text = fileText(input.bytes);
  const ranges = findByteRanges(text);
  // Older releases could add validation material after the installation seal.
  // Recognise only exact recorded files, without treating an uncovered tail as sealed.
  const original = ranges.wellFormed[0];
  if (original && ranges.count === ranges.wellFormed.length && ranges.count <= 2 && input.expectedFileSha256) {
    const end = original.numbers[2] + original.numbers[3];
    const tail = text.slice(end);
    if (end > 0 && end < input.bytes.length && /\/DSS\b/.test(tail) &&
        (ranges.count === 1 || measureSeal(input.bytes, text, ranges.wellFormed[1]).subFilter === 'ETSI.RFC3161') &&
        await sha256Hex(input.bytes) === input.expectedFileSha256) {
      const inner = await checkOneSeal({ ...input, bytes: input.bytes.subarray(0, end) }, original);
      if (inner.verdict === VERDICT.VALID_PINNED) return {
        ...inner, verdict: VERDICT.UNRECOGNISED, reason: 'LEGACY_VALIDATION_REVISION', coverage: null, shows: [],
        checks: [{ id: 'original_seal', title: 'Original installation seal', status: 'pass', detail: 'The earlier PDF revision matches the pinned sealing certificate.' }],
        summary: 'This exact recorded PDF contains validation data after the installation seal. Use a signature-aware PDF reader to check those later revisions.',
      };
    }
  }
  if (ranges.count === 1 || ranges.count !== ranges.wellFormed.length ||
      (ranges.count !== 2 && ranges.count !== 3)) return checkSeal(input);
  const first = ranges.wellFormed[0];
  const last = ranges.wellFormed.at(-1);
  const end = first.numbers[2] + first.numbers[3];
  if (end >= last.at || end >= last.numbers[1]) return checkSeal(input);
  const inner = await checkOneSeal({ ...input, bytes: input.bytes.subarray(0, end) }, first);
  if (inner.verdict !== VERDICT.VALID_PINNED) return inner;
  const outer = await checkOneSeal(input, last);
  if (outer.verdict === VERDICT.VALID_PINNED) {
    outer.checks[0].title = 'Original and final installation seals';
    outer.checks[0].detail = 'The original PDF and the complete file with its validation data were sealed by the same pinned certificate.';
  }
  return outer;
}

// A tenant certificate agreement has one CAdES signature for each ordered guest,
// followed by the install seal. Each revision must cover the entire revision
// before it and the installation must sign the final byte of the actual file.
export async function checkCertificateAgreement(input, guestCount) {
  const text = fileText(input.bytes);
  const ranges = findByteRanges(text);
  const invalid = (summary) => ({ verdict: VERDICT.REJECTED, reason: 'INVALID_CERTIFICATE_REVISIONS', summary, checks: [] });
  if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > 10 ||
      ranges.count !== guestCount + 1 || ranges.wellFormed.length !== ranges.count) {
    return invalid('The number of signed revisions differs from the recorded certificate policy.');
  }
  let previousEnd = 0;
  for (const [i, range] of ranges.wellFormed.entries()) {
    const [, firstLength, secondAt, secondLength] = range.numbers;
    const end = secondAt + secondLength;
    const last = i === guestCount;
    if (range.at <= previousEnd || firstLength <= previousEnd || end > input.bytes.length ||
        (last && end !== input.bytes.length)) return invalid('The signature revisions do not cover the file in order.');
    const revision = input.bytes.subarray(0, end);
    const result = await checkOneSeal({ ...input, bytes: revision, pinSha256: last ? input.pinSha256 : null }, range);
    if (result.seal?.sub_filter !== 'ETSI.CAdES.detached' ||
        result.verdict !== (last ? VERDICT.VALID_PINNED : VERDICT.INTACT_UNPINNED)) {
      return invalid(last ? 'The pinned installation seal failed.' : `Guest ${i + 1} certificate signature failed.`);
    }
    if (last) {
      result.checks[0].title = 'Ordered guest certificate signatures and installation seal';
      result.checks[0].detail = `Verified ${guestCount} guest certificate signature(s) and the final installation seal.`;
      return result;
    }
    previousEnd = end;
  }
}

async function checkOneSeal({ bytes, pinSha256 = null, pinSource = 'published by this site' }, selectedRange) {
  const checks = [];
  const report = {
    tool: TOOL,
    verdict: VERDICT.REJECTED,
    reason: null,
    summary: '',
    seal: null,
    coverage: null,
    signed_attributes: null,
    signer_certificate: null,
    signer_certificate_sha256: null,
    pin: { given: pinSha256 !== null, source: pinSha256 === null ? null : pinSource, sha256: pinSha256, matches: null },
    checks,
    shows: [],
  };
  const add = (id, status, detail) => checks.push({ id, title: TITLES[id], status, detail });
  const finish = (verdict, reason, summary) => {
    for (const id of Object.keys(TITLES)) {
      if (!checks.some((check) => check.id === id)) add(id, 'not_run', 'Not reached.');
    }
    report.verdict = verdict;
    report.reason = reason;
    report.summary = summary;
    report.shows = verdict === VERDICT.VALID_PINNED ? SHOWS_PINNED : verdict === VERDICT.INTACT_UNPINNED ? SHOWS_UNPINNED : [];
    return report;
  };

  // 1. Exactly one signature.
  const text = fileText(bytes);
  const found = selectedRange ? { count: 1, wellFormed: [selectedRange] } : findByteRanges(text);
  if (found.count === 0) {
    add('seal_present', 'fail', 'The file has no signature byte range: it is not sealed.');
    return finish(VERDICT.REJECTED, 'NO_SEAL', 'This file carries no seal.');
  }
  if (found.count !== 1 || found.wellFormed.length !== 1) {
    add(
      'seal_present',
      'unrecognised',
      `Found ${found.count} signature byte range(s), ${found.wellFormed.length} of them readable. This check handles a file sealed once, in one revision.`,
    );
    return finish(
      VERDICT.UNRECOGNISED,
      found.count > 1 ? 'MORE_THAN_ONE_SIGNATURE' : 'MALFORMED_SEAL',
      'The file does not have the one-seal layout this check understands, so nothing is concluded from it.',
    );
  }
  add('seal_present', 'pass', 'One signature byte range.');

  // 2. It covers the whole file.
  const layout = measureSeal(bytes, text, found.wellFormed[0]);
  report.seal = { sub_filter: layout.subFilter, byte_range: layout.byteRange, cms_bytes: null, padding_bytes: null };
  report.coverage = {
    covers_whole_file: layout.coversWholeFile,
    signed_bytes: layout.signedBytes,
    unsigned_bytes: layout.unsignedBytes,
    bytes_after_signed_range: layout.bytesAfterSignedRange,
    unsigned_bytes_are_the_signature_value: layout.gapIsHexString && layout.gapFollowsContents,
  };
  if (!layout.coversWholeFile) {
    const reasons = describeCoverageGap(layout);
    add('covers_every_byte', 'fail', `Not covered: ${reasons.join('; ') || 'the layout is not the expected one'}.`);
    return finish(
      VERDICT.REJECTED,
      'NOT_FULLY_COVERED',
      'Part of this file lies outside the seal, so the seal says nothing about the file as a whole.',
    );
  }
  add('covers_every_byte', 'pass', `${layout.signedBytes} signed byte(s); the ${layout.unsignedBytes} unsigned byte(s) are the signature value.`);

  // 3. A kind of signature this check can verify.
  if (!DETACHED_SUBFILTERS.includes(layout.subFilter)) {
    add('signature_kind', 'unrecognised', `Sub-filter ${layout.subFilter ?? '(none)'} is not one this check verifies.`);
    return finish(VERDICT.UNRECOGNISED, 'UNSUPPORTED_SIGNATURE_KIND', 'The signature is of a kind this check does not verify.');
  }
  const cms = extractCms(layout.hex);
  if (cms.problem) {
    add('signature_kind', 'fail', `Unreadable signature value: ${cms.problem}.`);
    return finish(VERDICT.REJECTED, 'CHANGED_OR_INVALID', 'The signature value is damaged or was changed.');
  }
  report.seal.cms_bytes = cms.der.length;
  report.seal.padding_bytes = cms.paddingBytes;
  add('signature_kind', 'pass', `${layout.subFilter}, ${cms.der.length} byte(s) of CMS.`);

  // 4. The signature verifies over the signed bytes, and says so about this content.
  const [, firstLength, secondAt, secondLength] = layout.byteRange;
  const content = concatBytes(bytes.subarray(0, firstLength), bytes.subarray(secondAt, secondAt + secondLength));
  let verified;
  try {
    verified = await verifyDetachedCms({
      cmsDer: cms.der,
      content,
      // A CAdES signature must name its certificate in what it signs.
      requireSigningCertificate: layout.subFilter === 'ETSI.CAdES.detached',
    });
  } catch (error) {
    if (!(error instanceof CmsProblem)) throw error;
    if (error.kind === 'unrecognised') {
      add('signature_verifies', 'unrecognised', `${sentence(error.message)}.`);
      return finish(VERDICT.UNRECOGNISED, error.code, 'The signature is one this page cannot judge, so nothing is concluded from it.');
    }
    add('signature_verifies', 'fail', `${sentence(error.message)}.`);
    return finish(
      VERDICT.REJECTED,
      'CHANGED_OR_INVALID',
      'The signature does not verify: the file was changed after it was sealed, or the seal is not genuine.',
    );
  }
  report.signed_attributes = {
    content_type: verified.signedAttributes.contentType,
    message_digest: verified.signedAttributes.messageDigest,
    signing_certificate: verified.signedAttributes.signingCertificate,
    signing_time: verified.signedAttributes.signingTime,
    digest_algorithm: verified.digestAlgorithm,
    signature_algorithm: verified.signatureAlgorithm,
  };
  report.signer_certificate = {
    sha256: verified.certificate.sha256,
    subject: verified.certificate.subject,
    issuer: verified.certificate.issuer,
    self_issued: verified.certificate.selfIssued,
    not_before: verified.certificate.notBefore,
    not_after: verified.certificate.notAfter,
    public_key: verified.certificate.publicKey,
  };
  report.signer_certificate_sha256 = verified.certificate.sha256;
  add(
    'signature_verifies',
    'pass',
    `${verified.signatureAlgorithm} with ${verified.digestAlgorithm}, checked by this browser. Signed attributes: content type ${verified.signedAttributes.contentType}; digest ${verified.signedAttributes.messageDigest}; signing certificate ${verified.signedAttributes.signingCertificate}.`,
  );

  // 5. Whose seal. Only the pin can say.
  if (pinSha256 === null) {
    add('signer_matches_pin', 'not_run', 'No pin was given, so nothing is known about whose seal this is.');
    return finish(
      VERDICT.INTACT_UNPINNED,
      'NO_PIN',
      'Intact since it was sealed, but no pin was given: this does not show whose seal it is. Not a pass.',
    );
  }
  report.pin.matches = report.signer_certificate_sha256 === pinSha256;
  if (!report.pin.matches) {
    add('signer_matches_pin', 'fail', `The seal was made by certificate ${report.signer_certificate_sha256}, not the pinned ${pinSha256}.`);
    return finish(VERDICT.REJECTED, 'WRONG_SEAL', 'The file is intact, but it was sealed by a different key than the pinned one.');
  }
  add('signer_matches_pin', 'pass', `Certificate ${pinSha256} (${pinSource}).`);
  return finish(VERDICT.VALID_PINNED, null, 'Intact, and sealed by the pinned certificate.');
}
