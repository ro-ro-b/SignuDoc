import { mainnetDeliveryConfigured } from "../dual-tenant/mainnet-review.ts";
import { buildBranding } from "../branding.ts";
import {
  checkedDraft,
  type RequestDraft,
} from "../../../scripts/agent-private-jobs/request-draft.mjs";
import { TenantError } from "../dual-tenant/protocol.ts";
import { validateWorkflowDeclaration } from "../agent-workflows/definition.ts";
import { verifiedPrivateRequester } from "./authority.ts";
import { deliveryDatePassed } from "./compose.ts";
import { privateJobsOrigin } from "./installation.ts";
import { createPrivateJob } from "../private-agent-room/store.ts";
import { getBranding, resolveSettings } from "../settings.ts";
import { sendInvitationOnce, invitationEmail } from "./mail.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";

export async function issuePrivateRequest(input: {
  context: TenantContext;
  presence: SenderPresence;
  body: Record<string, unknown>;
}) {
  const { context, presence, body } = input;
  if (
    Object.keys(body).some(
      (k) => !["jobId", "draft", "delivery", "expectedWorkspace"].includes(k),
    ) ||
    typeof body.jobId !== "string" ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(body.jobId) ||
    !["link", "email"].includes(String(body.delivery))
  )
    throw new TenantError(
      "invalid_request",
      "Review the invitation and choose how to share it.",
      400,
    );
  if (body.expectedWorkspace !== presence.workspace.id)
    throw new TenantError(
      "invalid_request",
      "Your workspace changed. Reopen the request before sharing it.",
      409,
    );
  let draft: RequestDraft;
  let workflow: ReturnType<typeof validateWorkflowDeclaration> | undefined;
  try {
    draft = checkedDraft(body.draft, true);
    if (draft.workflow) workflow = validateWorkflowDeclaration(draft.workflow);
  } catch (e) {
    throw new TenantError(
      "invalid_request",
      e instanceof Error ? e.message : "Review the request.",
      400,
    );
  }
  if (workflow && (draft.pricing !== "unpaid" || body.delivery !== "link"))
    throw new TenantError(
      "invalid_request",
      "Choose an unpaid request and create a private link for the reviewer.",
      400,
    );
  if (deliveryDatePassed(draft.deadline, context.now()))
    throw new TenantError(
      "invalid_request",
      "Choose today or a future delivery date.",
      400,
    );
  const origin = privateJobsOrigin();
  if (!origin)
    throw new TenantError(
      "not_ready",
      "Set the public address for this workspace first.",
      409,
    );
  if (
    body.delivery === "email" &&
    context.transport.bases.network === "mainnet" &&
    !(await mainnetDeliveryConfigured())
  ) {
    throw new TenantError(
      "not_ready",
      "Choose a private link until your Mainnet invitation sender is connected.",
      409,
    );
  }
  const requesterName = await verifiedPrivateRequester(presence);
  const requestDraft = { ...draft, workflow };
  const created = await createPrivateJob(context, {
    ...requestDraft,
    jobId: body.jobId,
    workspaceId: presence.workspace.id,
    requesterName,
    criteria: draft.criteria
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean),
  });
  const url = new URL(created.invitationUrl, origin);
  if (
    url.origin !== origin ||
    url.pathname !== "/agent-jobs/" + body.jobId ||
    url.search ||
    !url.hash.startsWith("#invite=")
  )
    throw Error("Unexpected job link");
  const emailStatus =
    body.delivery === "email"
      ? await sendInvitationOnce(
          context.database,
          context.email(),
          body.jobId,
          invitationEmail(
            requesterName,
            draft,
            url.href,
            await getBranding().catch(() =>
              buildBranding(resolveSettings(null)),
            ),
          ),
        )
      : null;
  return { jobId: created.jobId, invitationUrl: url.href, emailStatus };
}
