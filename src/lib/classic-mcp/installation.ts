import {
  isLocalDeployment,
  resolveAppUrl,
  resolveAuthSecret,
  resolveAuthUrl,
  type EnvSource,
} from "../utils/env.ts";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";

export type ClassicMcpInstallation = {
  origin: string;
  network: WorkspaceNetwork;
};

function configuredNetwork(env: EnvSource): WorkspaceNetwork | null {
  const value = env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase();
  if (!value || value === "sandbox") return "sandbox";
  if (value === "mainnet") return "mainnet";
  return null;
}

/**
 * Classic accounts are deliberately separate from Dual workspaces, but the
 * connector is still pinned to one installation and its network.  This lets a
 * provider operate a normal sender account on Mainnet without allowing a
 * Sandbox credential to cross into it.
 */
export function classicMcpInstallation(
  env: EnvSource = process.env,
): ClassicMcpInstallation | null {
  try {
    const setting = env.SIGNUDOC_CLASSIC_MCP?.trim().toLowerCase();
    const network = configuredNetwork(env);
    if (
      (setting && !["on", "true", "1"].includes(setting)) ||
      !network ||
      !resolveAuthSecret(env)
    )
      return null;
    const app = resolveAppUrl(env) ?? resolveAuthUrl(env);
    if (!app) return null;
    const url = new URL(app);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && isLocalDeployment(env)))
    )
      return null;
    return { origin: url.origin, network };
  } catch {
    return null;
  }
}

export function classicMcpOrigin(env: EnvSource = process.env): string | null {
  return classicMcpInstallation(env)?.origin ?? null;
}

export function trustedClassicMcpOrigin(request: Request) {
  const installation = classicMcpInstallation();
  const expected = installation?.origin;
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  return expected &&
    url.origin === expected &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password &&
    (!host || host.toLowerCase() === url.host) &&
    (origin === null || origin === expected)
    ? installation
    : null;
}
