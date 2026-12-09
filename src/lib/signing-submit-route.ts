import { after } from "next/server";

import { tenantContextOrNull } from "./dual-tenant/context.ts";
import { kickTenantAgreement } from "./dual-tenant/worker.ts";
import { resumeProviderSigning } from "./provider-signing.ts";
import { getClientIpAddress, getRequestUserAgent } from "./security/request.ts";
import { verifiedMethodsForRequest } from "./signing-route.ts";

/** A committed signature wakes the same journalled worker from every signing route. */
export function scheduleSigningSettlement(
  envelopeId: string,
  workDeadlineMs: number,
) {
  after(() =>
    kickTenantAgreement(tenantContextOrNull(), envelopeId, workDeadlineMs),
  );
}

export async function resumeProviderSigningForRequest(
  request: Request,
  sessionId: string,
  workDeadlineMs: number,
  options: { smartDemoPoll?: boolean } = {},
) {
  const result = await resumeProviderSigning(
    sessionId,
    new URL(request.url).searchParams,
    {
      ...options,
      requestMeta: {
        ipAddress: getClientIpAddress(request.headers),
        userAgent: getRequestUserAgent(request.headers),
      },
      verifiedMethodsFor: (token) => verifiedMethodsForRequest(token, request),
    },
  );
  if ("envelopeId" in result)
    scheduleSigningSettlement(result.envelopeId, workDeadlineMs);
  return result;
}
