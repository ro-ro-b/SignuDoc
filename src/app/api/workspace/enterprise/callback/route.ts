import { signuDocRecordReturn } from "@/lib/signudoc-record-return";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import { requireEnterpriseChallengeMember } from "@/lib/dual-workspace/console";
import { finishEnterprise } from "@/lib/dual-workspace/enterprise";
import {
  assertSameOrigin,
  clientAddress,
  limitRequest,
  readSessionToken,
  requireWorkspaceContext,
  sessionKey,
} from "@/lib/dual-workspace/http";
import { readLimitedBody } from "@/lib/utils/limited-body";
import { resolveAppUrl } from "@/lib/utils/env";

const headers = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const invalid = () =>
  new Response(
    "Enterprise sign-in could not finish. Return to your workspace and start again.",
    { status: 403, headers },
  );
const esc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

// A cross-site OAuth redirect does not receive the Strict Dual session cookie.
// Only present a same-origin form here. Its POST can use that cookie and must
// match the previously stored session, state and nonce before granting access.
export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (
    params.has("error") ||
    params.getAll("state").length !== 1 ||
    !/^[A-Za-z0-9_-]{43}$/.test(params.get("state")!) ||
    params.getAll("code").length !== 1 ||
    !params.get("code") ||
    params.get("code")!.length > 4096 ||
    params.getAll("iss").length > 1
  )
    return invalid();
  const inputs = ["code", "state", "iss"]
    .filter((k) => params.has(k))
    .map(
      (k) => `<input type="hidden" name="${k}" value="${esc(params.get(k)!)}">`,
    )
    .join("");
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Complete enterprise sign-in · SignuDoc</title><main><h1>Complete enterprise sign-in</h1><p>Continue to verify this identity for your signed-in Dual workspace.</p><form method="post" action="/api/workspace/enterprise/callback">${inputs}<button type="submit">Continue to workspace</button></form></main></html>`,
    {
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        // A form POST needs its browser Origin; the OAuth query must never
        // be sent as a Referer, even back to this same endpoint.
        "referrer-policy": "strict-origin",
      },
    },
  );
}
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    if (
      request.headers.get("content-type")?.split(";")[0] !==
      "application/x-www-form-urlencoded"
    )
      return invalid();
    const context = requireWorkspaceContext();
    const token = readSessionToken(request, context);
    const limited = await limitRequest(request, [
      {
        category: "enterprise-callback-ip",
        key: [clientAddress(request)],
        limit: 40,
        windowMs: 60000,
      },
      {
        category: "enterprise-callback-session",
        key: [sessionKey(token)],
        limit: 12,
        windowMs: 60000,
      },
    ]);
    if (limited) return limited;
    const bytes = await readLimitedBody(request, 16000);
    if (!bytes) return invalid();
    const { workspace, session } = await requireEnterpriseChallengeMember(
      context,
      token,
    );
    await finishEnterprise(
      context,
      workspace,
      session,
      new URLSearchParams(new TextDecoder().decode(bytes)),
    );
    const cookie = /(?:^|;\s*)signudoc_record_return=([^;]+)/.exec(
      request.headers.get("cookie") ?? "",
    );
    let resume: string | undefined;
    if (cookie) {
      try {
        resume = signuDocRecordReturn(
          decodeURIComponent(cookie[1]),
          currentSignuDocApp(),
        );
      } catch {
        /* Ignore a malformed return path. */
      }
    }
    return new Response(null, {
      status: 303,
      headers: {
        ...headers,
        location: new URL(resume ?? "/workspace", resolveAppUrl()).href,
        "set-cookie": "signudoc_record_return=; Path=/api/workspace/enterprise/callback; Max-Age=0; HttpOnly; SameSite=Lax",
      },
    });
  } catch {
    return invalid();
  }
}
