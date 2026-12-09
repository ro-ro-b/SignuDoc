import { privateAgreementFingerprint } from './private-receipt-check.js';

/** An opening from a private child receipt is evidence only after it matches the parent's native commitment. */
export async function linkedNativeSnapshot(opening, owner, snapshot, network) {
  if (!opening) return snapshot;
  if (typeof opening.salt !== 'string' || !/^[0-9a-f]{64}$/.test(opening.salt) ||
      !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  return { fingerprint: await privateAgreementFingerprint({ issuer: owner, salt: opening.salt, snapshot, network }) };
}

export async function openedLinkedSnapshot(opening, owner, custom, network) {
  if (!opening) return custom;
  const expected = await linkedNativeSnapshot(opening, owner, opening.snapshot, network);
  return expected && custom && Object.keys(custom).length === 1 && custom.fingerprint === expected.fingerprint
    ? opening.snapshot : null;
}
