/** JSON with sorted keys and undefined members left out: the app's canonical form. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const HEX = '0123456789abcdef';

export async function sha256Hex(text) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let out = '';
  for (const byte of bytes) out += HEX[byte >> 4] + HEX[byte & 15];
  return out;
}

export const PRIVATE_RECORD_SCHEMA = 'signudoc-private-agreement-receipt-v1';

export const AGREEMENT_TYPE_LABELS = Object.freeze({
  agreement: 'Agreement',
  service_quote: 'Service quote',
  service_quote_amendment: 'Service quote amendment',
  amendment: 'Amendment',
  renewal: 'Renewal',
  corrected_agreement: 'Corrected agreement',
});

/** A receipt type must agree with the linked workflow, if there is one. */
export function agreementTypeMatchesLinks(type, predecessor, correction) {
  if (correction) return !predecessor && type === 'corrected_agreement';
  if (typeof predecessor === 'string' && predecessor.startsWith('renewal:')) return type === 'renewal';
  if (typeof predecessor === 'string' && predecessor.startsWith('amendment:')) return type === 'amendment' || type === 'service_quote_amendment';
  return !predecessor && (type === 'agreement' || type === 'service_quote');
}

export function isPrivateRecord(record) {
  return record?.record_schema === PRIVATE_RECORD_SCHEMA;
}

export function supportsAgreementType(record) {
  return isPrivateRecord(record) && (record.network === 'dual-sandbox' || record.network === 'dual-mainnet');
}

export function receiptNetworkName(network) {
  if (network === 'dual-mainnet') return 'Dual Mainnet';
  if (network === 'dual-sandbox' || network === undefined) return 'Dual Sandbox';
  throw new Error('Unrecognised Dual receipt network');
}

export function privateAgreementFingerprint({issuer, salt, snapshot, network = 'dual-sandbox'}) {
  return sha256Hex(canonicalJson({
    format: 'signudoc.private-agreement-fingerprint.v1',
    network: receiptNetworkName(network),
    issuer: issuer.toLowerCase(),
    salt,
    snapshot,
  }));
}
