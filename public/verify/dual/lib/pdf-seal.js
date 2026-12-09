import { fromHex, latin1 } from './bytes.js';

/**
 * Where the seal sits in a PDF, read from the file's own bytes. The same rules as the
 * command-line seal check (sandbox-proof/seal-check/src/structure.js), kept in step by a test.
 *
 * A PDF signature signs two stretches of the file, named by /ByteRange [a b c d]: b bytes from
 * a, and d bytes from c. Whatever lies between them is not signed. In an honest file that gap is
 * exactly the signature value, a hex string after /Contents, and the second stretch runs to the
 * last byte. Anything else means some bytes were left outside the signature, so this module
 * measures the layout exactly and leaves the judging to the caller.
 *
 * It is byte arithmetic on purpose: a reader that rebuilt the object tree could be steered by
 * the file it is reading.
 */

/** The detached CMS kinds this check understands. The install uses the first. */
export const DETACHED_SUBFILTERS = Object.freeze(['ETSI.CAdES.detached', 'adbe.pkcs7.detached']);

const ANY_BYTE_RANGE = /\/ByteRange(?![0-9A-Za-z])/g;
const WELL_FORMED_BYTE_RANGE = /\/ByteRange\s*\[\s*(\d{1,15})\s+(\d{1,15})\s+(\d{1,15})\s+(\d{1,15})\s*\]/g;
const SUBFILTER = /\/SubFilter\s*\/([0-9A-Za-z.]+)/;

/** The whole file as text, one character per byte. */
export function fileText(bytes) {
  return latin1(bytes);
}

/**
 * Finds every signature byte range in the file.
 * `count` includes ones that do not parse, so "one seal" can be told from "one seal and
 * something odd".
 */
export function findByteRanges(text) {
  const count = text.match(ANY_BYTE_RANGE)?.length ?? 0;
  const wellFormed = [];
  for (const match of text.matchAll(WELL_FORMED_BYTE_RANGE)) {
    wellFormed.push({ at: match.index, numbers: match.slice(1, 5).map(Number) });
  }
  return { count, wellFormed };
}

/**
 * Measures one seal. Every field is a plain fact; `coversWholeFile` is true only when all of
 * them hold.
 */
export function measureSeal(bytes, text, byteRange) {
  const [firstAt, firstLength, secondAt, secondLength] = byteRange.numbers;
  const fileBytes = bytes.length;
  const startsAtZero = firstAt === 0;
  const ordered = firstLength > 0 && secondAt > firstLength && secondLength > 0;
  const reachesEnd = secondAt + secondLength === fileBytes;
  const withinFile = secondAt <= fileBytes && firstLength <= fileBytes;

  // The unsigned gap: [firstLength, secondAt).
  let gapIsHexString = false;
  let gapFollowsContents = false;
  let hex = '';
  if (startsAtZero && ordered && withinFile) {
    const inner = text.slice(firstLength + 1, secondAt - 1);
    gapIsHexString =
      text[firstLength] === '<' && text[secondAt - 1] === '>' && inner.length % 2 === 0 && /^[0-9A-Fa-f]+$/.test(inner);
    gapFollowsContents = /\/Contents\s*$/.test(text.slice(Math.max(0, firstLength - 64), firstLength));
    if (gapIsHexString) hex = inner;
  }

  // The byte range and the signature value must be entries of one and the same object.
  const objectStart = text.lastIndexOf(' obj', byteRange.at);
  const objectEnd = text.indexOf('endobj', byteRange.at);
  const sameObject =
    objectStart >= 0 && objectEnd > byteRange.at && firstLength > objectStart && secondAt <= objectEnd && firstLength > 0;
  const subFilter = sameObject ? (SUBFILTER.exec(text.slice(objectStart, objectEnd))?.[1] ?? null) : null;

  const coversWholeFile =
    startsAtZero && ordered && withinFile && reachesEnd && gapIsHexString && gapFollowsContents && sameObject;

  return {
    byteRange: byteRange.numbers,
    fileBytes,
    startsAtZero,
    ordered,
    reachesEnd,
    gapIsHexString,
    gapFollowsContents,
    sameObject,
    subFilter,
    signedBytes: withinFile ? firstLength + Math.max(0, Math.min(secondLength, fileBytes - secondAt)) : 0,
    unsignedBytes: ordered ? secondAt - firstLength : 0,
    bytesAfterSignedRange: Math.max(0, fileBytes - (secondAt + secondLength)),
    coversWholeFile,
    hex,
  };
}

/** Says in words which bytes a seal leaves unsigned, for a layout that does not cover the file. */
export function describeCoverageGap(layout) {
  const reasons = [];
  if (!layout.startsAtZero) reasons.push('the signed range does not begin at the first byte');
  if (!layout.ordered) reasons.push('the two signed stretches are empty or out of order');
  if (layout.bytesAfterSignedRange > 0) {
    reasons.push(`${layout.bytesAfterSignedRange} byte(s) follow the signed range, as after a later addition to the file`);
  } else if (!layout.reachesEnd) {
    reasons.push('the signed range runs past the end of the file');
  }
  if (layout.ordered && layout.startsAtZero && !layout.gapIsHexString) {
    reasons.push('the unsigned gap holds more than the signature value');
  }
  if (layout.gapIsHexString && !layout.gapFollowsContents) reasons.push('the unsigned gap is not the /Contents entry');
  if (!layout.sameObject) reasons.push('the byte range and the signature value are not in one signature object');
  return reasons;
}

/**
 * The CMS structure inside the signature value. The value is padded with zero bytes to a fixed
 * size, so the structure's own length says where it ends; everything after must be zero.
 * Returns { der, paddingBytes } or { problem }.
 */
export function extractCms(hex) {
  const value = fromHex(hex);
  if (value === null || value.length < 4 || value[0] !== 0x30) return { problem: 'the signature value is not a DER sequence' };
  const first = value[1];
  let header = 2;
  let length = first;
  if (first === 0x80) return { problem: 'the signature value uses an indefinite length, which this check does not read' };
  if (first > 0x80) {
    const size = first & 0x7f;
    if (size > 4 || value.length < 2 + size) return { problem: 'the signature value has an unreadable length' };
    length = 0;
    for (let i = 0; i < size; i += 1) length = length * 256 + value[2 + i];
    header = 2 + size;
  }
  const total = header + length;
  if (total > value.length) return { problem: 'the signature value is shorter than it says it is' };
  for (let i = total; i < value.length; i += 1) {
    if (value[i] !== 0) return { problem: 'bytes after the signature structure are not zero padding' };
  }
  return { der: value.subarray(0, total), paddingBytes: value.length - total };
}
