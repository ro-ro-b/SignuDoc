const READ_PATH = '/api/dual-tenant/verify/version-status';
const REF = /^SDT-[0-9A-Z]{12}$/;
const STATUSES = new Set([
  'quote_total_superseded',
  'linked_amendment',
  'linked_renewal',
  'no_later_version_found',
]);

/**
 * Used by both the holder's browser and the local MCP verifier.
 * @param {{
 *   record: { business_ref: string, object_id: string },
 *   receiptSha256?: string,
 *   get: (path: string, options: RequestInit) => Promise<any>,
 *   independentReceipt?: boolean
 * }} input
 */
export async function readVersionStatus({ record, receiptSha256, get, independentReceipt = false }) {
  if (independentReceipt) return { status: 'version_status_unavailable' };
  const holder = Boolean(receiptSha256);
  try {
    const body = holder
      ? { objectId: record.object_id, receiptSha256 }
      : { businessRef: record.business_ref };
    const result = await get(READ_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (STATUSES.has(result?.status) && (holder || result.status !== 'no_later_version_found')) {
      const version = { status: result.status };
      if (!holder && ['quote_total_superseded', 'linked_amendment', 'linked_renewal'].includes(result.status) &&
          typeof result.successor === 'string' && REF.test(result.successor) && result.successor !== record.business_ref) {
        version.successor = result.successor;
      }
      return version;
    }
  } catch {
    // The original verification can succeed even if the status lookup fails.
  }
  return { status: 'version_status_unavailable' };
}

/** @param {{ status: string, successor?: string }} version */
export function versionStatusText({ status, successor }) {
  switch (status) {
    case 'quote_total_superseded':
      return {
        title: 'Quote total superseded',
        detail: successor
          ? 'A signed amendment replaced the amount in this copy. Check the signed amendment before using the quote. The amendment says the other original terms continue.'
          : 'A signed amendment replaced the amount in this copy. Ask the sender for the signed amendment before using the quote. The amendment says the other original terms continue.',
      };
    case 'linked_amendment':
      return {
        title: 'Later signed amendment found',
        detail: 'Some terms in this copy may have changed. Check the signed amendment or ask the sender which terms apply.',
      };
    case 'linked_renewal':
      return {
        title: 'Later signed renewal found',
        detail: 'Check the renewal with the sender to confirm when its terms apply.',
      };
    case 'no_later_version_found':
      return {
        title: 'No later signed version found',
        detail: 'SignuDoc checked only signed versions of this agreement visible to you as the holder.',
      };
    default:
      return {
        title: 'Current terms unconfirmed',
        detail: 'This check could not establish which terms apply today. Ask the sender for the applicable signed copy.',
      };
  }
}
