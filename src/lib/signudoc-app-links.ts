import { currentSignuDocApp } from "./signudoc-app.ts";

type App = NonNullable<ReturnType<typeof currentSignuDocApp>>;
type PublicOrigins = Partial<Record<App, string>>;

const originVariables = {
  issuance: "SIGNUDOC_ISSUANCE_URL",
  agreements: "SIGNUDOC_AGREEMENTS_URL",
  agents: "SIGNUDOC_AGENTS_URL",
} as const;

/** Public, operator-configured destinations. Cookies and grants stay with the origin that issued them. */
export function signuDocAppLinks(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PublicOrigins {
  const origins: PublicOrigins = {};
  for (const app of Object.keys(originVariables) as App[]) {
    const key = originVariables[app];
    const value = env[key]?.trim();
    if (!value) continue;
    const url = new URL(value);
    const local =
      env.VERCEL !== "1" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error(
        `${key} must be a public HTTPS origin or a local development origin.`,
      );
    }
    origins[app] = url.origin;
  }
  return origins;
}

/** Return the same record path on its owning app. The combined installation keeps local bookmarks. */
export function signuDocProductHref(
  owner: App,
  path: string,
): string | undefined {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    /\s/.test(path) ||
    [...path].some((ch) => ch.charCodeAt(0) < 32)
  ) {
    throw new Error("A product link must be an absolute local path.");
  }
  const app = currentSignuDocApp();
  if (!app || owner === app) return path;
  const origin = signuDocAppLinks()[owner];
  return origin ? new URL(path, origin).href : undefined;
}
