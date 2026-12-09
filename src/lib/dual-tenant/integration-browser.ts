import { queryOne, type DbExecutor } from "../db/connection.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";

// A direct top-level visit must not inherit a framed signer's session in a
// browser that accepts SameSite=None but does not partition third-party cookies.
export function isEmbeddedNavigation(headers: Pick<Headers, "get">) {
  return (
    headers.get("sec-fetch-dest") === "iframe" ||
    (headers.get("sec-fetch-dest") === "empty" &&
      headers.get("sec-fetch-site") === "same-origin")
  );
}

export function approvedOrigin(input: unknown): string | null {
  if (typeof input !== "string") return null;
  try {
    const u = new URL(input);
    return u.protocol === "https:" &&
      u.origin === input &&
      /^[a-z0-9.-]+$/.test(u.hostname)
      ? u.origin
      : null;
  } catch {
    return null;
  }
}

export const browserCookie = (id: string) => "__Host-sd-embed-" + id;

export async function frameOrigin(
  db: DbExecutor,
  id: string,
  key: string | undefined,
  now: number,
) {
  if (
    !key ||
    !/^[\w-]{43}$/.test(key) ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
  )
    return null;
  const r = await queryOne<{ origin: string }>(
    db,
    `select g.origin from dual_integration_tickets t join dual_integration_drafts d using(envelope_id)
    join dual_integration_grants g on g.id=d.grant_id where t.session_id=$1 and t.session_sha256=$2 and t.session_expires_at>$3
    and g.expires_at>$3 and not g.revoke_requested`,
    [id, hashOpaqueToken(key), now],
  );
  return approvedOrigin(r?.origin);
}
