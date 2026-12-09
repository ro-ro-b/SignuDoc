/**
 * A strict reader for DER, the encoding of signatures and certificates.
 *
 * It reads; it never repairs. Lengths must be definite and minimal, and an element must end
 * exactly where its parent says it does. Anything else is refused, because a lenient reader
 * can be shown one structure while a strict one sees another.
 */

export class DerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DerError';
  }
}

export const TAG = Object.freeze({
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8_STRING: 0x0c,
  SEQUENCE: 0x30,
  SET: 0x31,
  PRINTABLE_STRING: 0x13,
  T61_STRING: 0x14,
  IA5_STRING: 0x16,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  BMP_STRING: 0x1e,
});

/**
 * Reads one element starting at `offset`, which must end at or before `limit`.
 * Returns where it starts and ends and where its content lies; it copies nothing.
 */
export function readElement(bytes, offset = 0, limit = bytes.length) {
  if (offset + 2 > limit) throw new DerError('element runs past the end of its container');
  const tag = bytes[offset];
  if ((tag & 0x1f) === 0x1f) throw new DerError('multi-byte tags are not read');
  const first = bytes[offset + 1];
  let headerLength = 2;
  let length = first;
  if (first === 0x80) throw new DerError('indefinite lengths are not DER');
  if (first > 0x80) {
    const size = first & 0x7f;
    if (size > 4) throw new DerError('length is too large');
    if (offset + 2 + size > limit) throw new DerError('length runs past the end of its container');
    length = 0;
    for (let i = 0; i < size; i += 1) length = length * 256 + bytes[offset + 2 + i];
    if (bytes[offset + 2] === 0 || length < 0x80) throw new DerError('length is not minimally encoded');
    headerLength = 2 + size;
  }
  const contentStart = offset + headerLength;
  const end = contentStart + length;
  if (end > limit) throw new DerError('element runs past the end of its container');
  return { tag, constructed: (tag & 0x20) !== 0, start: offset, contentStart, end };
}

/** The elements inside a constructed element, which together must fill it exactly. */
export function childrenOf(bytes, element) {
  if (!element.constructed) throw new DerError('element is not constructed');
  const out = [];
  let at = element.contentStart;
  while (at < element.end) {
    const child = readElement(bytes, at, element.end);
    out.push(child);
    at = child.end;
  }
  return out;
}

/** Reads the single top-level element of a buffer, which must fill it exactly. */
export function readWhole(bytes) {
  const element = readElement(bytes, 0, bytes.length);
  if (element.end !== bytes.length) throw new DerError('bytes follow the structure');
  return element;
}

export function expectTag(element, tag, what) {
  if (!element || element.tag !== tag) throw new DerError(`${what} is not where it should be`);
  return element;
}

/** The element's own bytes, header included. */
export function elementBytes(bytes, element) {
  return bytes.subarray(element.start, element.end);
}

export function contentBytes(bytes, element) {
  return bytes.subarray(element.contentStart, element.end);
}

/** An object identifier as dotted text, for example "1.2.840.113549.1.7.2". */
export function readOid(bytes, element) {
  expectTag(element, TAG.OID, 'an object identifier');
  const content = contentBytes(bytes, element);
  if (content.length === 0 || content.length > 32) throw new DerError('object identifier has an unusable length');
  const parts = [];
  let value = 0;
  let started = false;
  for (let i = 0; i < content.length; i += 1) {
    const byte = content[i];
    if (!started && byte === 0x80) throw new DerError('object identifier is not minimally encoded');
    started = true;
    value = value * 128 + (byte & 0x7f);
    if (value > Number.MAX_SAFE_INTEGER) throw new DerError('object identifier arc is too large');
    if ((byte & 0x80) === 0) {
      if (parts.length === 0) {
        const firstArc = value < 40 ? 0 : value < 80 ? 1 : 2;
        parts.push(firstArc, value - firstArc * 40);
      } else {
        parts.push(value);
      }
      value = 0;
      started = false;
    }
  }
  if (started) throw new DerError('object identifier is cut short');
  return parts.join('.');
}

/** Text of one of the string types used in certificate names. Best effort, for display only. */
export function readText(bytes, element) {
  const content = contentBytes(bytes, element);
  if (element.tag === TAG.BMP_STRING) {
    let out = '';
    for (let i = 0; i + 1 < content.length; i += 2) out += String.fromCharCode(content[i] * 256 + content[i + 1]);
    return out;
  }
  if (element.tag === TAG.UTF8_STRING) return new TextDecoder('utf-8').decode(content);
  let out = '';
  for (let i = 0; i < content.length; i += 1) out += String.fromCharCode(content[i]);
  return out;
}

/** A UTCTime or GeneralizedTime as an ISO date, or null when it is not in the usual form. */
export function readTime(bytes, element) {
  const text = readText(bytes, element);
  let match;
  if (element.tag === TAG.UTC_TIME) {
    match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
    if (!match) return null;
    const year = Number(match[1]) < 50 ? 2000 + Number(match[1]) : 1900 + Number(match[1]);
    return `${year}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  }
  if (element.tag === TAG.GENERALIZED_TIME) {
    match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
    if (!match) return null;
    return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  }
  return null;
}
