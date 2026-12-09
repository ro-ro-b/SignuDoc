import { NextResponse } from "next/server";
import { GET as document } from "@/app/api/signing/[token]/document/route";
import { POST as consent } from "@/app/api/signing/[token]/consent/route";
import { POST as decline } from "@/app/api/signing/[token]/decline/route";
import { POST as progress } from "@/app/api/signing/[token]/progress/route";
import { POST as submit } from "@/app/api/signing/[token]/submit/route";
import { POST as verify } from "@/app/api/signing/[token]/verify/route";
import { POST as emailCode } from "@/app/api/signing/[token]/verify/email-code/route";
import { browserCookie } from "@/lib/dual-tenant/integration-browser";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import { unavailable, withBrowser } from "@/lib/dual-tenant/integration";
import {
  closedResponse,
  integrationLimit,
  privateHeaders,
} from "@/lib/dual-tenant/integration-http";
import {
  markEmailVerified,
  nativeProof,
  protectProof,
  proofCookie,
} from "@/lib/dual-tenant/integration-signer";
import { assertSameOrigin } from "@/lib/dual-workspace/http";
import { readCookie, verificationCookieName } from "@/lib/signer-checks";
import { resolveAppUrl } from "@/lib/utils/env";
import { readLimitedBody } from "@/lib/utils/limited-body";

const actions = new Map([
  ["GET document", document],
  ["POST consent", consent],
  ["POST decline", decline],
  ["POST progress", progress],
  ["POST submit", submit],
  ["POST verify", verify],
  ["POST verify/email-code", emailCode],
]);
type Args = { params: Promise<{ id: string; operation: string[] }> };
async function handle(request: Request, { params }: Args) {
  try {
    const { id, operation } = await params,
      op = operation.join("/"),
      handler = actions.get(request.method + " " + op);
    const site = request.headers.get("sec-fetch-site");
    if (!handler || (site && site !== "same-origin")) throw unavailable();
    if (request.method === "POST") {
      assertSameOrigin(request);
      if (request.headers.get("origin") !== new URL(resolveAppUrl()!).origin)
        throw unavailable();
    }
    const limited = await integrationLimit(request, "sign", id, 90);
    if (limited) return limited;
    const key = readCookie(request.headers.get("cookie"), browserCookie(id));
    const body =
      request.method === "POST"
        ? await readLimitedBody(request, 2 * 1024 * 1024)
        : undefined;
    if (body === null) throw unavailable();
    const c = requireTenantContext();
    return await withBrowser(c, id, key, async (db, token, t) => {
      const isCheck = op === "verify" || op === "verify/email-code";
      const proof =
        t.email_verified &&
        nativeProof(
          c,
          id,
          t.invitation_sha256,
          readCookie(request.headers.get("cookie"), proofCookie(id)),
        );
      if (!isCheck && !proof) throw unavailable();
      if (op === "verify") {
        const data = JSON.parse(new TextDecoder().decode(body));
        if (data?.method !== "email_code") throw unavailable();
      }
      // Only this browser session's successful native check supplies verification.
      const headers = new Headers(request.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      if (proof)
        headers.set(
          "cookie",
          verificationCookieName(t.invitation_sha256) + "=" + proof,
        );
      const native = await handler(
        new Request(request.url, {
          headers,
          method: request.method,
          ...(body && { body: new Uint8Array(body) }),
        }),
        { params: Promise.resolve({ token }) },
      );
      if (!native.ok)
        return new Response(native.body, {
          status: native.status,
          headers: privateHeaders,
        });
      if (op === "document") return native;
      const data = await native.json();
      if (op === "verify") {
        if (data.verified?.length !== 1 || data.verified[0] !== "email_code")
          throw unavailable();
        const sealed = protectProof(
          c,
          id,
          t.invitation_sha256,
          readCookie(
            native.headers.get("set-cookie"),
            verificationCookieName(t.invitation_sha256),
          ),
        );
        await markEmailVerified(db, t.id);
        const response = NextResponse.json(
          { verified: ["email_code"] },
          { headers: privateHeaders },
        );
        response.cookies.set(proofCookie(id), sealed, {
          secure: true,
          httpOnly: true,
          sameSite: "none",
          partitioned: true,
          path: "/",
          maxAge: Math.max(
            0,
            Math.floor((t.session_expires_at! - c.now()) / 1000),
          ),
        });
        return response;
      }
      if (op === "submit")
        return Response.json(
          { redirectPath: "/embed/session/" + id + "?done=1" },
          { headers: privateHeaders },
        );
      return Response.json(data, { headers: privateHeaders });
    });
  } catch (error) {
    return closedResponse(error);
  }
}
export const GET = handle;
export const POST = handle;
