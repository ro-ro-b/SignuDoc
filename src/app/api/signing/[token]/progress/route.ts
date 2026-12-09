import { ZodError } from "zod";
import { assertSameOrigin, readJsonObject, workspaceErrorResponse } from "@/lib/dual-workspace/http";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { getClientIpAddress } from "@/lib/security/request";
import { applyRateLimit, buildRateLimitKey } from "@/lib/security/route-controls";
import { logRouteError } from "@/lib/security/logging";
import {
  saveSigningProgressForToken, SigningAccessError, SigningMutationError,
  SigningVerificationRequiredError,
} from "@/lib/signing";
import { verificationRequiredResponse, verifiedMethodsForRequest } from "@/lib/signing-route";

const headers = { "cache-control": "private, no-store" };
export const maxDuration = 30;

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const ipAddress = getClientIpAddress(request.headers);
  try {
    assertSameOrigin(request);
    const limit = await applyRateLimit({
      category: "signing_progress", key: buildRateLimitKey(["signing-progress", token, ipAddress ?? "unknown"]),
      limit: 30, request, windowMs: 10 * 60 * 1000,
    });
    if (limit) return limit;
    const input = await readJsonObject(request, 2 * 1024 * 1024);
    const saved = await saveSigningProgressForToken(token, input, {
      verifiedMethods: verifiedMethodsForRequest(token, request),
    });
    return Response.json(saved, { headers });
  } catch (error) {
    if (error instanceof ZodError)
      return Response.json({ error: "The saved answers could not be read." }, { headers, status: 400 });
    if (error instanceof SigningVerificationRequiredError) return verificationRequiredResponse(error);
    if (error instanceof SigningAccessError)
      return Response.json({ error: error.message, state: error.state }, { headers, status: error.statusCode });
    if (error instanceof SigningMutationError)
      return Response.json({ error: error.message }, { headers, status: error.statusCode });
    if (error instanceof WorkspaceError) return workspaceErrorResponse(error, request, "signing_progress", null);
    logRouteError(error, {
      category: "signing_progress_failure", ipAddress,
      message: "Could not save signing progress.", path: "/api/signing/[token]/progress",
    });
    return Response.json({ error: "Progress could not be saved. Try again shortly." }, { headers, status: 500 });
  }
}
