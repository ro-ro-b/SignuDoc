import { TenantError } from "./protocol.ts";

// Version, original object, original issue action, withdrawal object, withdrawal mint action.
// A colon cannot occur in any Dual identifier accepted by this application.
export const CORRECTION_POINTER =
  /^v[12]:[0-9a-f]{24}:[A-Za-z0-9_-]{1,128}:[0-9a-f]{24}:[A-Za-z0-9_-]{1,128}$/;

export function frozenCorrectionOf(manifest: Uint8Array): string | undefined {
  const value = JSON.parse(Buffer.from(manifest).toString("utf8")) as Record<
    string,
    unknown
  >;
  if (!Object.hasOwn(value, "correction")) return undefined;
  if (
    typeof value.correction !== "string" ||
    !CORRECTION_POINTER.test(value.correction)
  ) {
    throw new TenantError(
      "mismatch",
      "The recorded correction link is invalid.",
      409,
    );
  }
  return value.correction;
}
