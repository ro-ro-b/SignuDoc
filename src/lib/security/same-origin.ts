import {
  resolveAppUrl,
  resolveDeploymentOrigins,
  type EnvSource,
} from "../utils/env.ts";

// A second check, behind the session cookie's SameSite=Lax, that a request
// which changes something came from one of this site's own pages and not
// from a form or script on another site.
//
// Current browsers say where every request comes from in Sec-Fetch-Site;
// when they do, only "same-origin" is accepted. Older browsers send Origin
// with a cross-origin request instead, and it must be this site's own. A
// request with neither header did not come from another site's page, which
// is what a cross-site request forgery needs.

function addOrigin(origins: Set<string>, value: string | null | undefined) {
  if (!value) {
    return;
  }

  try {
    origins.add(new URL(value).origin);
  } catch {
    // Not a URL: nothing to trust.
  }
}

export function isSameOriginRequest(
  request: Request,
  env: EnvSource = process.env,
): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();

  if (fetchSite) {
    return fetchSite === "same-origin";
  }

  const origin = request.headers.get("origin")?.trim();

  if (!origin) {
    return true;
  }

  const trusted = new Set<string>();

  addOrigin(trusted, request.url);

  try {
    addOrigin(trusted, resolveAppUrl(env));
  } catch {
    // An APP_URL that does not validate trusts nothing extra.
  }

  addOrigin(trusted, env.BETTER_AUTH_URL);

  for (const deploymentOrigin of resolveDeploymentOrigins(env)) {
    addOrigin(trusted, deploymentOrigin);
  }

  try {
    return trusted.has(new URL(origin).origin);
  } catch {
    // "null", or anything else that is not an origin.
    return false;
  }
}

/** True when the request says its body is JSON, as this app's pages send. */
export function hasJsonBody(request: Request): boolean {
  return (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .split(";")[0]!
    .trim()
    .endsWith("/json");
}
