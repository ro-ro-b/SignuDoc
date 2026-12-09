import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { reviewedIssuers } from "../public/verify/statement/issuer-directory.mjs";
import { supportsDirectUploads } from "@/lib/services/storage/driver";
import { mainnetIssuers } from "./lib/demo-statement/mainnet-issuer.ts";
import {
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
  mainnetWorkspacePilotOrganizationId,
} from "./lib/dual-workspace/protocol.ts";
import {
  currentSignuDocApp,
  InvalidSignuDocApp,
  signuDocAppAllowsPath,
  type SignuDocApp,
} from "./lib/signudoc-app.ts";
import {
  signuDocRecordReturn,
  signuDocRecordReturnHeader,
} from "./lib/signudoc-record-return.ts";

const DEFAULT_PERMISSIONS_POLICY = [
  "accelerometer=()",
  "camera=()",
  "geolocation=()",
  "gyroscope=()",
  "microphone=()",
  "payment=()",
  "publickey-credentials-get=()",
  "serial=()",
  "usb=()",
].join(", ");

function isProductionEnvironment() {
  return process.env.NODE_ENV === "production";
}

// The comments toolbar that Vercel adds to preview deployments loads from
// these hosts. They are allowed on previews only, never in production.
// https://vercel.com/docs/vercel-toolbar/managing-toolbar
function isVercelPreview() {
  return process.env.VERCEL === "1" && process.env.VERCEL_ENV === "preview";
}

// With Vercel Blob the upload page sends the PDF straight to the Blob API,
// so the browser must be allowed to connect to it. The address is the one
// the Blob SDK uses, including its override for a stand-in API.
// https://vercel.com/docs/vercel-blob/vercel-signed-urls#presigned-uploads
const DEFAULT_BLOB_API_URL = "https://vercel.com/api/blob";

function resolveBlobUploadSource() {
  try {
    if (!supportsDirectUploads()) {
      return false;
    }
  } catch {
    return false;
  }

  const apiUrl =
    process.env.NEXT_PUBLIC_VERCEL_BLOB_API_URL?.trim() || DEFAULT_BLOB_API_URL;

  // The trailing slash limits the allowance to this path and below.
  return `${apiUrl.replace(/\/+$/, "")}/`;
}

function isIssuanceVerifyPage(pathname: string) {
  return (
    pathname === "/verify/statement" || pathname.startsWith("/verify/statement/")
  );
}

function isDualVerifyPage(pathname: string) {
  return (
    pathname === "/verify/dual" ||
    pathname.startsWith("/verify/dual/") ||
    pathname === "/verify/tenant" ||
    pathname.startsWith("/verify/tenant/") ||
    isIssuanceVerifyPage(pathname)
  );
}

function buildContentSecurityPolicy(pathname: string, frameOrigin?: string) {
  // The cross-site MCP authorization handoff is a script-free document.
  // Proxy headers take precedence over the route's matching policy.
  if (pathname === "/api/mcp-oauth/authorize") {
    return "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
  }
  const preview = isVercelPreview();
  const botProtection = process.env.NEXT_PUBLIC_BOTID === "1";
  const issuanceVerifier = isIssuanceVerifyPage(pathname);
  const mainnet =
    process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() === "mainnet";
  const issuerDeclarationSources = issuanceVerifier
    ? (
        mainnet
          ? mainnetIssuers().filter((issuer) => issuer.kind === "organisation")
          : reviewedIssuers
      ).map((issuer) => `https://${issuer.domain}/.well-known/signudoc-issuer.json`)
    : [];
  const directives: Array<[name: string, sources: Array<string | false>]> = [
    ["default-src", ["'self'"]],
    ["base-uri", ["'self'"]],
    ["frame-ancestors", [frameOrigin ?? "'none'"]],
    ["form-action", ["'self'"]],
    ["object-src", ["'none'"]],
    [
      "img-src",
      [
        "'self'",
        "data:",
        "blob:",
        preview && "https://vercel.live https://vercel.com",
      ],
    ],
    [
      "font-src",
      [
        "'self'",
        "data:",
        preview && "https://vercel.live https://assets.vercel.com",
      ],
    ],
    [
      "connect-src",
      [
        "'self'",
        // The field editor reads the just-uploaded PDF back from a blob: URL.
        "blob:",
        resolveBlobUploadSource(),
        isDualVerifyPage(pathname) &&
          !(issuanceVerifier && mainnet) &&
          DUAL_SANDBOX_ORIGIN,
        issuanceVerifier &&
          !mainnet &&
          "https://icbmatrix-signudoc-sandbox.vercel.app/api/verify/statement/",
        ...issuerDeclarationSources,
        ((issuanceVerifier && mainnet) ||
          pathname === "/verify/tenant" ||
          pathname.startsWith("/verify/tenant/")) &&
          DUAL_MAINNET_ORIGIN,
        preview && "https://vercel.live wss://ws-us3.pusher.com",
      ],
    ],
    [
      "frame-src",
      [
        preview && "https://vercel.live",
        // BotID's deeper check runs in a hidden frame on this same site.
        // Not yet confirmed against a live deployment; see the note on
        // BotID in docs/self-hosting.md.
        botProtection && "'self'",
        !preview && !botProtection && "'none'",
      ],
    ],
    ["worker-src", ["'self'", "blob:"]],
    [
      "style-src",
      ["'self'", "'unsafe-inline'", preview && "https://vercel.live"],
    ],
    [
      "script-src",
      [
        "'self'",
        "'unsafe-inline'",
        !isProductionEnvironment() && "'unsafe-eval'",
        preview && "https://vercel.live",
      ],
    ],
  ];

  return directives
    .map(
      ([name, sources]) =>
        `${name} ${sources.filter((source) => source !== false).join(" ")}`,
    )
    .join("; ");
}

function applySecurityHeaders(
  response: NextResponse,
  pathname: string,
  frameOrigin?: string,
) {
  // The OAuth handoff sets its own restrictive CSP and a response-specific
  // referrer policy. Proxy headers otherwise take precedence over the route.
  if (pathname !== "/api/workspace/enterprise/callback") {
    response.headers.set(
      "Content-Security-Policy",
      buildContentSecurityPolicy(pathname, frameOrigin),
    );
    response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  response.headers.set("Permissions-Policy", DEFAULT_PERMISSIONS_POLICY);
  response.headers.set("X-Content-Type-Options", "nosniff");
  if (!frameOrigin) response.headers.set("X-Frame-Options", "DENY");

  if (isProductionEnvironment()) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  if (
    !pathname.startsWith("/embed/") &&
    !pathname.startsWith("/api/integrations/") &&
    !pathname.startsWith("/intake/") &&
    !pathname.startsWith("/api/intake/") &&
    !pathname.startsWith("/sign/") &&
    !pathname.startsWith("/api/signing/") &&
    !pathname.startsWith("/api/download/") &&
    !pathname.startsWith("/download/") &&
    !pathname.startsWith("/api/mcp-oauth/") &&
    pathname !== "/api/a2a" &&
    !pathname.startsWith("/.well-known/oauth-") &&
    !pathname.startsWith("/workspace/agent-consent")
  ) {
    return response;
  }

  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");

  if (!response.headers.has("Cache-Control")) {
    response.headers.set("Cache-Control", "private, no-store");
  }

  return response;
}

// The sign-in and sign-up pages send someone already signed in on to their
// documents themselves (redirectIfSignedIn), after asking the auth server.
// This proxy does not: the cookie cache can still vouch for a session for a
// few minutes after it was ended or passed the install's session limits,
// and trusting it here would bounce that visitor between /login and
// /dashboard until it ran out.

// Both deployments expose the tenant workspace API and scoped MCP connections.
// Mainnet allows existing classic senders to sign in and manage their grant.
const MAINNET_API_PATHS = [
  /^\/api\/workspace\/funding\/card-quote(?:\/[a-f0-9]{24})?$/,
  /^\/api\/verify\/installation-seal$/,
  /^\/api\/verify\/statement\/SDOC-[A-F0-9]{20}(?:\/status)?$/,
  /^\/api\/workspace\/documents$/,
  /^\/api\/workspace\/(?:state|organization|signup|join|verify(?:\/resend)?|restart|sign-in(?:\/(?:code|choose|connect))?|sign-out|console-access\/setup|networks\/mainnet|agent-access)$/,
  /^\/api\/workspace\/console\/(?:overview|activity|objects|templates|funding)$/,
  /^\/api\/workspace\/progress\/(?:agreements|jobs)\/[a-f\d-]{36}$/,
  /^\/api\/workspace\/agreements(?:\/[a-f\d-]{36}(?:\/(?:mainnet-review|document|fields|download|audit|approval|archive|delegation|invitations|reminder-timers|template))?)?$/i,
  /^\/api\/workspace\/agreements\/(?:from-library|import)$/,
  /^\/api\/workspace\/jobs(?:\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}(?:\/invoice)?)?$/i,
  /^\/api\/workspace\/(?:agreement-templates|bulk-send|contracts|negotiations|intake)(?:\/[a-f\d-]{36}(?:\/(?:pdf|receipt))?)?$/i,
  /^\/api\/workspace\/negotiations\/[a-f\d-]{36}\/counterpart-review$/i,
  /^\/api\/workspace\/(?:team|approval-members|retention|verified-events|integrations|hubspot|agent-jobs)$/,
  /^\/api\/workspace\/agent-repeat\/[a-f\d-]{36}$/i,
  /^\/api\/workspace\/agent-draft-requests$/,
  /^\/api\/workspace\/provider-console\/(?:profile|invitations|packages|(?:clients|packages|handoffs)\/[a-f\d-]{36})$/i,
  /^\/api\/workspace\/service-providers(?:\/(?:handoffs\/)?[a-f\d-]{36})?$/i,
  /^\/api\/workspace\/enterprise\/(?:start|callback|policy(?:\/check)?)$/,
  /^\/api\/brand\/(?:public|logo)$/,
  /^\/api\/integrations\/(?:v1\/(?:drafts|launches)|sign\/[a-f\d-]{36}\/[a-z/-]+)$/i,
  /^\/api\/intake\/[^/]+$/,
  /^\/api\/agent-jobs\/mcp$/,
  /^\/api\/a2a(?:\/extensions\/private-jobs\/v1)?$/,
  /^\/api\/(?:mcp(?:\/connect)?|classic-mcp|account\/agent-access)$/,
  /^\/api\/mcp-oauth\/(?:register|authorize|token|consent)$/,
  /^\/\.well-known\/oauth-(?:authorization-server|protected-resource(?:\/api\/mcp\/connect)?)$/,
  /^\/api\/auth\/(?:sign-in\/email|sign-out|get-session|two-factor\/(?:verify-totp|verify-backup-code|send-otp|verify-otp))$/,
  /^\/api\/private-agent-jobs\/[a-f\d-]{36}(?:\/(?:seller|proof))?$/i,
  /^\/api\/signing\/[^/]+(?:\/(?:verify(?:\/email-code)?|consent|document|submit|progress|completion|decline|provider\/start))?$/,
  /^\/api\/signing\/provider\/return$/,
  /^\/api\/download\/[^/]+(?:\/renew)?$/,
  /^\/api\/dual-tenant\/verify\/(?:holder|version-status|registry|SDT-[A-Z0-9]+)$/,
  /^\/api\/internal\/(?:dual-tenant|dual-tenant-kickoffs|retention|backup)$/,
];
export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const network = process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase();
  let app: SignuDocApp | null;
  try {
    app = currentSignuDocApp();
  } catch (error) {
    if (!(error instanceof InvalidSignuDocApp)) throw error;
    return applySecurityHeaders(
      new NextResponse("SignuDoc is unavailable.", {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      }),
      pathname,
    );
  }
  // The receiving service has its own Sandbox deployment and public origin.
  if (process.env.SIGNUDOC_RECEIVER_DESK === "1") {
    if (app !== "agents" || network !== "sandbox") {
      return applySecurityHeaders(new NextResponse(null, {status: 404}), pathname);
    }
    if (pathname === "/" || pathname === "/workspace") {
      return applySecurityHeaders(NextResponse.redirect(new URL("/workspace/receiving-desk", request.url)), pathname);
    }
    const allowed = /^(?:\/workspace\/(?:receiving-desk|start|switch|enterprise)|\/api\/outcome-receiver|\/api\/workspace\/(?:receiving-desk|state|sign-out|restart|organization|signup|join)|\/(?:privacy|terms|accessibility|icon\.svg))$/.test(pathname)
      || /^\/api\/workspace\/(?:sign-in|verify|enterprise)(?:\/|$)/.test(pathname)
      || pathname.startsWith("/brand/") || pathname.startsWith("/api/brand/");
    if (!allowed) return applySecurityHeaders(new NextResponse(null, {status:404, headers:{"Cache-Control":"no-store"}}),pathname);
  }
  if (
    !signuDocAppAllowsPath(app, pathname, network)
  ) {
    const headers = { "Cache-Control": "no-store" };
    const response = pathname.startsWith("/api/")
      ? NextResponse.json({ error: "Not found." }, { status: 404, headers })
      : new NextResponse("Not found.", { status: 404, headers });
    return applySecurityHeaders(response, pathname);
  }
  if (network === "mainnet") {
    if (
      mainnetWorkspacePilotOrganizationId() &&
      /^\/api\/workspace\/(?:signup|organization)$/.test(pathname)
    ) {
      return applySecurityHeaders(NextResponse.json({error: "Sign in with the invited organization’s owner account."}, {status: 403}), pathname);
    }
    if (pathname === "/" && !app) {
      return NextResponse.redirect(new URL("/workspace", request.url));
    }
    const initialSetup = pathname === "/api/setup" && !process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID && Boolean(process.env.SETUP_TOKEN);
    if (pathname.startsWith("/api/") && !initialSetup && !MAINNET_API_PATHS.some(pattern => pattern.test(pathname))) {
      return applySecurityHeaders(NextResponse.json(
        {error: "This feature is available on the Sandbox installation."}, {status: 404, headers: {"Cache-Control": "no-store"}},
      ), pathname);
    }
  }
  const session = /^\/embed\/session\/([0-9a-f-]{36})$/.exec(pathname)?.[1];
  if (session) return embeddedHeaders(request, pathname, session);
  const header = signuDocRecordReturnHeader;
  const recordReturn =
    app &&
    (signuDocRecordReturn(pathname + request.nextUrl.search, app, network) ??
      signuDocRecordReturn(pathname, app, network));
  if (recordReturn || request.headers.has(header)) {
    const headers = new Headers(request.headers);
    if (recordReturn) headers.set(header, recordReturn);
    else headers.delete(header);
    return applySecurityHeaders(
      NextResponse.next({ request: { headers } }),
      pathname,
    );
  }
  return applySecurityHeaders(NextResponse.next(), pathname);
}

async function embeddedHeaders(
  request: NextRequest,
  pathname: string,
  session: string,
) {
  let audience: string | null = null;
  try {
    const { frameOrigin, browserCookie, isEmbeddedNavigation } =
      await import("./lib/dual-tenant/integration-browser.ts");
    if (!isEmbeddedNavigation(request.headers))
      return applySecurityHeaders(NextResponse.next(), pathname);
    const { getDb } = await import("./lib/db/connection.ts");
    audience = await frameOrigin(
      getDb(),
      session,
      request.cookies.get(browserCookie(session))?.value,
      Date.now(),
    );
  } catch {
    /* An unknown or closed session keeps the default frame denial. */
  }
  return applySecurityHeaders(
    NextResponse.next(),
    pathname,
    audience ?? undefined,
  );
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml).*)",
  ],
};
