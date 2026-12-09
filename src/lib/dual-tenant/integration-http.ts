import {
  clientAddress,
  limitRequest,
  readJsonObject,
} from "../dual-workspace/http.ts";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { requireTenantContext } from "./context.ts";
import {
  createLaunch,
  integrationDraft,
  unavailable,
  withCredential,
} from "./integration.ts";
import { TenantError } from "./protocol.ts";

export const privateHeaders = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};
export const integrationLimit = (
  request: Request,
  action: string,
  key: string,
  limit: number,
) =>
  limitRequest(request, [
    {
      category: "integration-" + action + "-ip",
      key: [clientAddress(request)],
      limit: limit * 3,
      windowMs: 60000,
    },
    {
      category: "integration-" + action,
      key: [hashOpaqueToken(key)],
      limit,
      windowMs: 60000,
    },
  ]);
export function closedResponse(error: unknown) {
  const status =
    error instanceof WorkspaceError
      ? error.status
      : error instanceof TenantError &&
          ["conflict", "invalid_request"].includes(error.code)
        ? error.status
        : 404;
  return Response.json(
    {
      error:
        status === 409
          ? "This request conflicts with an existing operation."
          : "The request is unavailable.",
    },
    { status, headers: privateHeaders },
  );
}
export async function serviceRequest(
  request: Request,
  kind: "draft" | "launch" | "preflight",
) {
  try {
    const token =
      /^Bearer (sdi_[\w-]{43})$/.exec(
        request.headers.get("authorization") ?? "",
      )?.[1] ?? "";
    const limited = await integrationLimit(
      request,
      kind,
      token,
      kind === "draft" ? 10 : 30,
    );
    if (limited) return limited;
    if (!token) throw unavailable();
    const c = requireTenantContext(),
      body =
        kind === "preflight"
          ? { envelopeId: new URL(request.url).searchParams.get("envelopeId") }
          : await readJsonObject(request, 4096);
    const result = await withCredential<object>(
      c,
      token,
      request.headers.get("origin"),
      (db, g) =>
        kind === "draft"
          ? integrationDraft(c, db, g, body)
          : createLaunch(c, db, g, body, kind),
    );
    return Response.json(result, { headers: privateHeaders });
  } catch (error) {
    return closedResponse(error);
  }
}
