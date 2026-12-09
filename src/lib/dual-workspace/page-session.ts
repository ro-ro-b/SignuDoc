import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { currentSignuDocApp } from "../signudoc-app.ts";
import {
  signuDocEnterprisePath,
  signuDocRecordReturn,
  signuDocRecordReturnHeader,
} from "../signudoc-record-return.ts";
import {
  identityFor,
  requireWorkspaceViewer,
  type WorkspaceIdentity,
} from "./console.ts";
import { readView, type WorkspaceView } from "./flow.ts";
import { workspaceContextOrNull } from "./http.ts";
import { WorkspaceError } from "./protocol.ts";
import {
  loadSession,
  workspaceCookieName,
  type WorkspaceContext,
} from "./session.ts";
import type { WorkspaceRole } from "./store.ts";

// For server-rendered pages: where this browser's workspace sign-in stands,
// read from the database (and, for a teammate, Dual's word that they are
// still a member), so that a page can send the person to the right place
// before anything is drawn.

async function cookieToken(context: WorkspaceContext): Promise<string | null> {
  const store = await cookies();

  return store.get(workspaceCookieName(context.config))?.value ?? null;
}

/** Null when workspaces are off on this site. */
export async function readWorkspacePageView(): Promise<{
  view: WorkspaceView;
} | null> {
  const context = workspaceContextOrNull();

  if (!context) {
    return null;
  }

  try {
    const { view } = await readView(context, await cookieToken(context));

    return { view };
  } catch (error) {
    // A page that cannot read the database still shows the way in.
    console.error("[workspace] Could not read the workspace session:", error);

    return { view: { step: "start" } };
  }
}

/** The signed-in workspace for the console's pages, or why there is none. */
export async function readConsoleIdentity(): Promise<
  | { identity: WorkspaceIdentity; state: "active" }
  | { state: "off" | "signed-out" | "unavailable" | "unfinished" | "enterprise" }
> {
  const context = workspaceContextOrNull();

  if (!context) {
    return { state: "off" };
  }

  try {
    const { role, session, workspace } = await requireWorkspaceViewer(
      context,
      await cookieToken(context),
    );

    return {
      identity: identityFor(context, session, workspace, role),
      state: "active",
    };
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "enterprise_required") {
      return { state: "enterprise" };
    }
    if (error instanceof WorkspaceError && error.code === "wrong_step") {
      return { state: "unfinished" };
    }

    // Dual could not vouch for a teammate just now: not signed out.
    if (
      error instanceof WorkspaceError &&
      (error.code === "dual_unavailable" || error.code === "dual_rate_limited")
    ) {
      return { state: "unavailable" };
    }

    if (!(error instanceof WorkspaceError)) {
      console.error("[workspace] Could not read the workspace session:", error);
    }

    return { state: "signed-out" };
  }
}

/** Keep the same sign-in return when both the console layout and page check access. */
export async function requireConsolePageIdentity() {
  const state = await readConsoleIdentity();
  if (state.state === "active") return state;
  if (state.state === "unavailable") return { state: state.state };
  if (state.state === "off") notFound();

  const app = currentSignuDocApp();
  const resume = app
    ? signuDocRecordReturn(
        (await headers()).get(signuDocRecordReturnHeader),
        app,
      )
    : undefined;

  if (state.state === "enterprise") redirect(signuDocEnterprisePath(resume));
  if (resume)
    redirect(`/workspace/start?mode=sign-in&resume=${encodeURIComponent(resume)}`);
  redirect(
    state.state === "unfinished"
      ? "/workspace/start"
      : "/workspace/start?mode=sign-in",
  );
}

/**
 * The signed-in session's role, from the database only: for sending a
 * teammate past pages that are the owner's. Never an authorization on its
 * own; every request those pages make checks for itself.
 */
export async function readSessionRole(): Promise<WorkspaceRole | null> {
  const context = workspaceContextOrNull();

  if (!context) {
    return null;
  }

  try {
    const session = await loadSession(context, await cookieToken(context));

    return session?.row.stage === "active" ? session.row.role : null;
  } catch {
    return null;
  }
}

/** Send teammates who open an owner-only page back to their dashboard. */
export async function ownerPageOnly(): Promise<void> {
  if ((await readSessionRole()) === "member") {
    redirect("/workspace");
  }
}
