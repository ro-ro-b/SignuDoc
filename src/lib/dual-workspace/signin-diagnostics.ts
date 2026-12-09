import { logSecurityEvent } from "../security/logging.ts";
import type { DualOutcome } from "./client.ts";

// Dual echoes the UUID request id this client's transport supplies. Drop
// anything else rather than placing arbitrary response-header text in logs.
const REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Operator diagnostics only: never a credential, contact or response body. */
export function logSignInFailure(
  outcome: Exclude<DualOutcome, { kind: "ok" }>,
): void {
  logSecurityEvent("warn", {
    category: "dual_workspace_sign_in",
    message: "Dual did not complete the sign-in request.",
    path: "/api/workspace/sign-in",
    metadata: {
      providerHttpStatus: outcome.status,
      providerCode: Number.isSafeInteger(outcome.code) ? outcome.code : null,
      providerRequestId:
        outcome.requestId && REQUEST_ID.test(outcome.requestId)
          ? outcome.requestId
          : null,
    },
  });
}
