import type { DbExecutor } from "../db/connection.ts";
import { readWorkspaceMode } from "../dual-workspace/config.ts";
import {
  workspaceNetwork,
  type WorkspaceNetwork,
} from "../dual-workspace/protocol.ts";
import { createEmailService, type EmailService } from "../services/email.ts";
import { recordedMainnetApproval } from "./mainnet-authority.ts";
import {
  configuredMainnetSingleAgreement,
  singleAgreementSenderEnv,
} from "./mainnet-review.ts";
import { readOwnTenantAgreement } from "./store.ts";

/** Delivery uses the reviewed draft, its recorded approval and its workspace. */
export async function agreementEmailService({
  database,
  envelopeId,
  workspaceId,
  network,
  fallback,
}: {
  database: DbExecutor;
  envelopeId: string;
  workspaceId: string | null;
  network?: WorkspaceNetwork;
  fallback: () => EmailService;
}): Promise<EmailService> {
  const scope = configuredMainnetSingleAgreement();
  if (!workspaceId || scope?.envelopeId !== envelopeId) return fallback();

  const senderEnv = singleAgreementSenderEnv();
  if (senderEnv === process.env) return fallback();
  if (!network) {
    const mode = readWorkspaceMode();
    if (mode.state === "on") network = workspaceNetwork(mode.config.bases);
  }
  if (network !== "mainnet") return fallback();

  const agreement = await readOwnTenantAgreement(database, workspaceId, envelopeId);
  if (
    agreement?.nativeMode !== "private-fingerprint-v1" ||
    agreement.organizationId !== scope.organizationId ||
    (await recordedMainnetApproval(database, envelopeId, workspaceId, scope.organizationId)) !== scope.reviewSha256
  ) {
    return fallback();
  }
  if (senderEnv === null) {
    throw new Error("The Mainnet agreement's AgentMail sender is only partially configured.");
  }
  return createEmailService({ env: senderEnv });
}
