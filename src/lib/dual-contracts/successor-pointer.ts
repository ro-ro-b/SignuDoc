import { TenantError } from "../dual-tenant/protocol.ts";

// Public fields only. The change text, dates and contacts are in the private PDF.
export const SUCCESSOR_POINTER =
  /^(amendment|renewal):(SDT-[0-9A-Z]{12}):([0-9a-f]{24}):([A-Za-z0-9_-]{1,128}):([a-f0-9]{64})$/;

export function predecessorOf(manifest: Uint8Array): string | undefined {
  const { predecessor } = JSON.parse(Buffer.from(manifest).toString("utf8"));
  if (predecessor === undefined) return undefined;
  if (typeof predecessor !== "string" || !SUCCESSOR_POINTER.test(predecessor)) {
    throw new TenantError(
      "mismatch",
      "The agreement’s predecessor is invalid.",
      409,
    );
  }
  return predecessor;
}
