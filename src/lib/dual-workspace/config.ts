import {
  isLocalDeployment,
  readEnv,
  resolveAppUrl,
  resolveAuthSecret,
  resolveAuthUrl,
  type EnvSource,
} from "../utils/env.ts";
import { deriveWorkspaceKey } from "./crypto.ts";
import {
  DUAL_CONSOLE_ORIGIN,
  DUAL_IDENTITY_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
  type WorkspaceBases,
  type WorkspaceNetwork,
} from "./protocol.ts";

// Whether workspaces are on, and the few things they need.
//
//   DUAL_WORKSPACES                 on unless "0", "off" or "false"
//   DUAL_WORKSPACE_SECRET           optional: a dedicated key (32+ characters)
//                                   for the sealed sessions. Without it the key
//                                   is derived from the app's auth secret with
//                                   its own label, so it is never the same key.
//   DUAL_WORKSPACE_FQDN_SUFFIX      optional: the domain new organizations'
//                                   names hang off. Defaults to this site's
//                                   own host.
//   DUAL_CONSOLE_ORG_URL            optional: Dual Console's link for one
//                                   organization, with {organization_id}.
//                                   Defaults to
//                                   https://console.dual.network/{organization_id}.
//   DUAL_WORKSPACE_STAND_IN_URL     only for a build run on this machine: a
//                                   local stand-in for both Dual hosts.
//
// Anything wrong makes the mode "invalid": the entry points are hidden and
// every workspace route refuses, rather than half-working.

export type { WorkspaceBases } from "./protocol.ts";

export type WorkspaceConfig = {
  /** Where requests go. The real Dual hosts, or a local stand-in. */
  bases: WorkspaceBases;
  /** Dual Console's address for one organization. */
  consoleUrlTemplate: string;
  /** The suffix of the domain name a new organization is created with. */
  fqdnSuffix: string;
  /** The key sessions are sealed with, and a short name for it. */
  key: Buffer;
  keyId: string;
  /** __Host- cookies need HTTPS. */
  secureCookies: boolean;
  /** Scope the shared local Sandbox cookie to this installation key. */
  localCookieScope?: string;
  /** Enable proved owner connections from this local Sandbox installation. */
  sandboxOrganizationConnection?: true;
  /** True when the stand-in is in use (a build run on this machine). */
  standIn: boolean;
};

export type WorkspaceMode =
  | { state: "off" }
  | { problems: string[]; state: "invalid" }
  | { config: WorkspaceConfig; state: "on" };

const DOMAIN_PATTERN =
  /^(?=.{1,200}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// Dual Console's own address for one organization: the organization id is
// the path (verified in authenticated Dual Build and the standalone
// Console). Console sends frame-ancestors 'self', so it is only ever linked
// to, in a new tab, never framed or proxied.
export const DEFAULT_CONSOLE_URL_TEMPLATE = `${DUAL_CONSOLE_ORIGIN}/{organization_id}`;

const MINIMUM_DEDICATED_SECRET_LENGTH = 32;

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

/** True unless workspaces were switched off. */
export function isWorkspaceRequested(env: EnvSource = process.env): boolean {
  const value = readEnv(env, "DUAL_WORKSPACES")?.toLowerCase();

  return !(value === "0" || value === "off" || value === "false");
}

function readConsoleTemplate(
  env: EnvSource,
  problems: string[],
): string | null {
  const configured = readEnv(env, "DUAL_CONSOLE_ORG_URL");

  if (!configured) {
    return DEFAULT_CONSOLE_URL_TEMPLATE;
  }

  try {
    const url = new URL(configured.replaceAll("{organization_id}", "x"));
    const firstParty =
      url.hostname === "dual.network" || url.hostname.endsWith(".dual.network");

    if (
      url.protocol !== "https:" ||
      !firstParty ||
      url.username ||
      url.password ||
      !configured.includes("{organization_id}")
    ) {
      throw new Error("not a first-party Console link");
    }

    return configured;
  } catch {
    problems.push(
      "DUAL_CONSOLE_ORG_URL must be an https link on dual.network containing {organization_id}",
    );

    return null;
  }
}

function readFqdnSuffix(env: EnvSource, problems: string[]): string | null {
  const configured = readEnv(env, "DUAL_WORKSPACE_FQDN_SUFFIX")?.toLowerCase();

  if (configured) {
    if (!DOMAIN_PATTERN.test(configured)) {
      problems.push(
        "DUAL_WORKSPACE_FQDN_SUFFIX must be a domain name such as workspaces.example.com",
      );

      return null;
    }

    return configured;
  }

  const appUrl = resolveAppUrl(env) ?? resolveAuthUrl(env);
  let host: string | null = null;

  try {
    host = appUrl ? new URL(appUrl).hostname.toLowerCase() : null;
  } catch {
    host = null;
  }

  if (host && DOMAIN_PATTERN.test(host)) {
    return host;
  }

  // A build run on this machine talks to the stand-in, which accepts
  // anything that looks like a domain.
  if (isLocalDeployment(env) || (host !== null && isLoopback(host))) {
    return "signudoc.test";
  }

  problems.push(
    "set APP_URL (or DUAL_WORKSPACE_FQDN_SUFFIX) so new organizations get a domain name",
  );

  return null;
}

function readBases(
  env: EnvSource,
  problems: string[],
  network: WorkspaceNetwork,
): { bases: WorkspaceBases; standIn: boolean } | null {
  const standIn = readEnv(env, "DUAL_WORKSPACE_STAND_IN_URL");

  if (!standIn) {
    return {
      bases: { identity: DUAL_IDENTITY_ORIGIN, sandbox: DUAL_SANDBOX_ORIGIN, network },
      standIn: false,
    };
  }

  // A stand-in is for a production build run and tested on this machine,
  // like the signing provider's in the end-to-end test. Anywhere else it
  // would be a way to point real sessions somewhere else.
  try {
    const url = new URL(standIn);

    if (
      !isLocalDeployment(env) ||
      !isLoopback(url.hostname) ||
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("not a local stand-in");
    }

    const base = url.toString().replace(/\/+$/, "");

    return {
      bases: { identity: `${base}/identity`, mainnet: `${base}/mainnet`, sandbox: `${base}/sandbox`, network },
      standIn: true,
    };
  } catch {
    problems.push(
      "DUAL_WORKSPACE_STAND_IN_URL is only for a build run on this machine (APP_URL on localhost), as an http://127.0.0.1 address",
    );

    return null;
  }
}

function readKey(
  env: EnvSource,
  problems: string[],
  network: WorkspaceNetwork,
): { key: Buffer; keyId: string } | null {
  const dedicated = readEnv(env, "DUAL_WORKSPACE_SECRET");

  if (dedicated) {
    if (dedicated.length < MINIMUM_DEDICATED_SECRET_LENGTH) {
      problems.push(
        `DUAL_WORKSPACE_SECRET must be at least ${String(MINIMUM_DEDICATED_SECRET_LENGTH)} characters`,
      );

      return null;
    }

    return deriveWorkspaceKey(network === "mainnet" ? `mainnet:dedicated:${dedicated}` : `dedicated:${dedicated}`);
  }

  if (network === "mainnet") {
    problems.push("set a dedicated DUAL_WORKSPACE_SECRET for the Mainnet installation");
    return null;
  }

  let authSecret: string | undefined;

  try {
    authSecret = resolveAuthSecret(env);
  } catch {
    authSecret = undefined;
  }

  if (!authSecret) {
    problems.push(
      "set DUAL_WORKSPACE_SECRET or BETTER_AUTH_SECRET so workspace sessions can be sealed",
    );

    return null;
  }

  // Derived with its own label: never the auth secret itself, and never a
  // key Better Auth or anything else in the app uses.
  return deriveWorkspaceKey(`derived:${authSecret}`);
}

export function readWorkspaceMode(env: EnvSource = process.env): WorkspaceMode {
  const requested = readEnv(env, "DUAL_WORKSPACES")?.toLowerCase();

  if (!isWorkspaceRequested(env)) {
    return { state: "off" };
  }

  const problems: string[] = [];

  if (
    requested !== undefined &&
    requested !== "1" &&
    requested !== "on" &&
    requested !== "true"
  ) {
    problems.push('DUAL_WORKSPACES must be "on" or "off"');
  }

  const consoleUrlTemplate = readConsoleTemplate(env, problems);
  const fqdnSuffix = readFqdnSuffix(env, problems);
  const selected = readEnv(env, "DUAL_WORKSPACE_NETWORK")?.toLowerCase() ?? "sandbox";
  if (selected !== "sandbox" && selected !== "mainnet") {
    return { state: "invalid", problems: ["DUAL_WORKSPACE_NETWORK must be sandbox or mainnet"] };
  }
  const bases = readBases(env, problems, selected);
  const key = readKey(env, problems, selected);
  const authUrl = resolveAppUrl(env) ?? resolveAuthUrl(env);

  if (
    problems.length > 0 ||
    !consoleUrlTemplate ||
    !fqdnSuffix ||
    !bases ||
    !key
  ) {
    return { problems, state: "invalid" };
  }

  const localSandboxInstall =
    selected === "sandbox" &&
    readEnv(env, "SIGNUDOC_LOCAL_INSTALL") === "1" &&
    isLocalDeployment(env);

  return {
    config: {
      bases: bases.bases,
      consoleUrlTemplate,
      fqdnSuffix,
      key: key.key,
      keyId: key.keyId,
      secureCookies: authUrl ? authUrl.startsWith("https://") : true,
      ...(localSandboxInstall && {
        localCookieScope: key.keyId,
        sandboxOrganizationConnection: true as const,
      }),
      standIn: bases.standIn,
    },
    state: "on",
  };
}

/** Dual Console's address for one organization, opened in a new tab. */
export function consoleUrlFor(
  config: Pick<WorkspaceConfig, "consoleUrlTemplate">,
  organizationId: string,
): string {
  return config.consoleUrlTemplate.replaceAll(
    "{organization_id}",
    encodeURIComponent(organizationId),
  );
}
