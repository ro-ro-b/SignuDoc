import "server-only";

import { cookies } from "next/headers";

import { workspaceContextOrNull } from "../dual-workspace/http.ts";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import {
  workspaceCookieName,
  type WorkspaceContext,
} from "../dual-workspace/session.ts";
import {
  managedProvidersConfigured,
  providerConsoleAllowed,
} from "./feature.ts";
import {
  consoleAccessFor,
  hasClientRelationships,
  requireReady,
  resolveProviderActor,
  type ProviderActor,
  type ProviderConsoleAccess,
  type ReadyProviderActor,
} from "./relations.ts";

export type { ProviderConsoleAccess } from "./relations.ts";

// The provider console's server-side entry point. Pages call these on every
// request, immediately before they use the result; nothing is cached across
// requests, and nothing here may be passed to a client component whole.
//
// The operations and billing loaders take the verified providerWorkspaceId,
// network and client projection. Each projected client carries independent
// permissions and the grant's approval time. Actor and grant records are for
// server-side authority checks.

async function cookieToken(context: WorkspaceContext): Promise<string | null> {
  const store = await cookies();

  return store.get(workspaceCookieName(context.config))?.value ?? null;
}

/**
 * The signed-in provider's verified access, or null: workspaces off, signed
 * out, not a listed provider, not set up, or Dual could not confirm a
 * teammate just now. Read from the database and the session on each call.
 */
export async function getProviderConsoleAccess(): Promise<ProviderConsoleAccess | null> {
  const resolved = await readProviderConsole();

  return resolved.state === "ready" ? resolved.access : null;
}

export type ProviderConsoleState =
  | { state: "off" }
  | { state: "unavailable" }
  | { state: "setup"; actor: ProviderActor; context: WorkspaceContext }
  | {
      state: "ready";
      access: ProviderConsoleAccess;
      actor: ReadyProviderActor;
      /** This request's own context, for the page's scoped reads. */
      context: WorkspaceContext;
    };

/**
 * Where the signed-in person stands with the provider console: "off" for
 * everyone it is not for (the page then does not exist for them), "setup"
 * for a listed provider's owner who has not set it up yet.
 */
export async function readProviderConsole(): Promise<ProviderConsoleState> {
  const context = workspaceContextOrNull();

  if (!context) return { state: "off" };

  let actor: ProviderActor;

  try {
    actor = await resolveProviderActor(context, await cookieToken(context));
  } catch (error) {
    if (
      error instanceof WorkspaceError &&
      (error.code === "dual_unavailable" || error.code === "dual_rate_limited")
    ) {
      return { state: "unavailable" };
    }

    if (error instanceof WorkspaceError) return { state: "off" };

    throw error;
  }

  if (!actor.profile) return { actor, context, state: "setup" };

  const ready = requireReady(actor);

  return {
    access: await consoleAccessFor(context.database, ready),
    actor: ready,
    context,
    state: "ready",
  };
}

/** The workspace context and cookie for a page that reads with an actor. */
export async function providerPageContext(): Promise<{
  context: WorkspaceContext;
  token: string | null;
} | null> {
  const context = workspaceContextOrNull();

  return context ? { context, token: await cookieToken(context) } : null;
}

/**
 * Navigation only: whether to offer the provider console and the client's
 * Service providers page. Every page and route checks for itself. A client
 * keeps its page while it has any provider relationship, so access can
 * always be reviewed and revoked, even after the operator stops listing
 * providers.
 */
export async function providerNavigation(identity: {
  workspace: { id: string; organizationId: string };
}): Promise<{ providerConsole: boolean; serviceProviders: boolean }> {
  const providerConsole = providerConsoleAllowed(
    identity.workspace.organizationId,
  );

  if (managedProvidersConfigured()) {
    return { providerConsole, serviceProviders: true };
  }

  const context = workspaceContextOrNull();
  const serviceProviders = context
    ? await hasClientRelationships(
        context.database,
        identity.workspace.id,
      ).catch(() => false)
    : false;

  return { providerConsole, serviceProviders };
}
