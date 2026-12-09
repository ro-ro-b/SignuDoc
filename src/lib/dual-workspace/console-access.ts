import { callDual } from "./client.ts";
import { requireActiveWorkspace, WorkspaceAccess } from "./console.ts";
import { parseAccount, parseOrganization } from "./contract.ts";
import { dualFailure, sameMailbox } from "./flow.ts";
import { WorkspaceError } from "./protocol.ts";
import type { WorkspaceContext } from "./session.ts";

export async function requestConsoleSetupEmail(
  context: WorkspaceContext,
  token: string | null,
  input: { confirm: unknown; expectedEmail: unknown; organizationId: unknown },
): Promise<{ requested: true }> {
  const { session, workspace } = await requireActiveWorkspace(context, token);
  if (input.confirm !== true) {
    throw new WorkspaceError(
      "invalid_request",
      "Choose Email me a setup link to continue.",
      400,
    );
  }
  if (
    input.organizationId !== workspace.organizationId ||
    typeof input.expectedEmail !== "string" ||
    !sameMailbox(input.expectedEmail, session.secrets.email)
  ) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Your signed-in workspace or email has changed. Reload this page before requesting a link.",
      409,
    );
  }

  const access = await WorkspaceAccess.open(context, session, workspace);
  const [account, organization] = await Promise.all([
    access.read("readAccount", {}, parseAccount, "your account"),
    access.read(
      "readOrganization",
      { params: { organizationId: workspace.organizationId } },
      parseOrganization,
      "your organization",
    ),
  ]);
  if (account.state !== "ok" || organization.state !== "ok") {
    throw new WorkspaceError(
      "dual_unavailable",
      "Dual could not confirm your account and workspace. Check the connection and try again.",
      503,
    );
  }
  const email = account.data.email;
  if (
    account.data.id !== workspace.walletId ||
    account.data.disabled ||
    !account.data.emailVerified ||
    !email ||
    !sameMailbox(email, session.secrets.email) ||
    organization.data.id !== workspace.organizationId ||
    organization.data.ownerId !== workspace.walletId
  ) {
    throw new WorkspaceError(
      "forbidden",
      "Sign in again with your verified workspace owner account to request a password link.",
      403,
    );
  }

  // Owners are network-scope accounts. The recipient comes only from
  // Dual's verified account read. Dual delivers and consumes the link.
  const outcome = await callDual(
    "sendConsolePasswordEmail",
    {
      body: { email },
      credential: { kind: "none" },
    },
    context.transport,
  );
  if (outcome.kind !== "ok")
    throw dualFailure(outcome, "send your Console password link");
  return { requested: true };
}
