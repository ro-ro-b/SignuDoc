import { canonicalJson } from "./utils/canonical-json.ts";
import type { SigningPayload } from "./schemas/signing.ts";

/** The PDF bytes and ordered field layers available to this signer. */
export function signingViewDocument(
  sourceSha256: string,
  view: Pick<SigningPayload, "currentSignerFields" | "visibleFields">,
) {
  return canonicalJson({
    schema: "signudoc-presented-view-v1",
    sourceSha256,
    currentSignerFields: view.currentSignerFields,
    visibleFields: view.visibleFields,
  });
}
