import type { DbExecutor } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { readSignedGuest } from "../dual-tenant/signed-guest.ts";
import type { StorageService } from "../services/storage.ts";
import type { SignerCheckMethod } from "../signer-checks.ts";
import { quoteIdFromTitle, readQuoteVersion } from "./quote-version.ts";

export function readGuestQuote(
  db: DbExecutor,
  envelopeId: string,
  title: string,
  storage?: () => StorageService,
) {
  return quoteIdFromTitle(title)
    ? readQuoteVersion(db, envelopeId, storage)
    : null;
}

/** A consumed signing link no longer opens the document. Only the verified
 * browser for the same guest's current, signed invitation can see its receipt. */
export async function readSignedGuestQuote(
  tenant: TenantContext | null,
  token: string,
  verified: readonly SignerCheckMethod[],
) {
  if (!tenant) return null;
  const guest = await readSignedGuest(tenant, token, verified);
  if (!guest || (guest.status !== "sent" && guest.status !== "completed"))
    return null;
  return readGuestQuote(
    tenant.database,
    guest.envelopeId,
    guest.title,
    tenant.storage,
  );
}
