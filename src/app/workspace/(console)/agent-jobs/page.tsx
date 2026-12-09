import { notFound } from "next/navigation";
import {
  readConsoleIdentity,
  ownerPageOnly,
} from "@/lib/dual-workspace/page-session";
import { readWorkspaceMode } from "@/lib/dual-workspace/config";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import {
  invitationSenderConfigured,
  mainnetDeliveryConfigured,
} from "@/lib/dual-tenant/mainnet-review";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { cookies } from "next/headers";
import { senderPresence } from "@/lib/dual-tenant/authority";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import { workspaceCookieName } from "@/lib/dual-workspace/session";
import {
  followUpReference,
  workFollowUp,
} from "@/lib/agent-workbench/follow-up";
import { readWorkCase } from "@/lib/agent-workbench/store";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import { parseJobIntent } from "@/lib/agent-job-requests/intents";
import { RequestComposer } from "@/components/agent-jobs/request-composer";
export default async function WorkspaceJobs({
  searchParams,
}: {
  searchParams: Promise<{
    intent?: string | string[];
    followUp?: string | string[];
  }>;
}) {
  const installationOrigin = privateJobsOrigin();
  const mode = readWorkspaceMode();
  if (!installationOrigin || mode.state !== "on") notFound();
  const network = workspaceNetwork(mode.config.bases);
  await ownerPageOnly();
  const v = await readConsoleIdentity();
  if (v.state !== "active" || v.identity.role !== "owner") notFound();
  const emailAvailable = await (network === "mainnet"
    ? mainnetDeliveryConfigured()
    : invitationSenderConfigured());
  const params = await searchParams;
  const intent = parseJobIntent(params.intent);
  let followUp: ReturnType<typeof workFollowUp>;
  if (params.followUp !== undefined) {
    const ref = followUpReference(params.followUp);
    if (
      !ref ||
      network !== "sandbox" ||
      currentSignuDocApp() !== "agents" ||
      intent !== "research"
    )
      notFound();
    try {
      const context = requireTenantContext();
      const token =
        (await cookies()).get(workspaceCookieName(context.workspace.config))
          ?.value ?? null;
      const { workspace } = await senderPresence(context, token);
      if (workspace.id !== v.identity.workspace.id) notFound();
      const record = await readWorkCase(
        context.database,
        workspace,
        ref.caseId,
        ref.version,
      );
      followUp = workFollowUp(record);
    } catch (error) {
      if (error instanceof TenantError && error.code === "not_found")
        notFound();
      throw error;
    }
    if (!followUp) notFound();
  }
  return (
    <RequestComposer
      key={[network, v.identity.workspace.id, intent, followUp?.reference].join(
        ":",
      )}
      installationOrigin={installationOrigin}
      network={network}
      emailAvailable={emailAvailable}
      intent={intent}
      followUp={followUp}
      workspace={{
        id: v.identity.workspace.id,
        name: v.identity.workspace.name,
      }}
    />
  );
}
