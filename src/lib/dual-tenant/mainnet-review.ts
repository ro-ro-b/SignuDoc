import { SMART_DEMO_ID } from "../services/smart-id-demo.ts";
import { freshPredecessor } from "../dual-contracts/successors.ts";
import { freshCorrectionLink } from "./correction.ts";
import type { AgreementFacts } from "../dual-human/agreement.ts";
import { workspaceNetwork, workspaceSwitchUrl } from "../dual-workspace/protocol.ts";
import { getSettings } from "../settings.ts";
import { resolveEmailDriver } from "../services/email.ts";
import {
  extractEmailAddress,
  isResendTestSender,
} from "../services/email-addresses.ts";
import { readAgentMailConfig } from "../services/email-agentmail.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { readEnv, type EnvSource } from "../utils/env.ts";
import {
  readApprovalSetting,
  readFacts,
  tenantAgreementProblems,
  tenantV2AgreementProblems,
  verifiedSourceSha256,
  type TenantApprovalSetting,
} from "./agreement.ts";
import type { SenderPresence } from "./authority.ts";
import {
  readRoutingDecision,
  type RoutingDecision,
} from "./conditional-routing.ts";
import type { TenantContext } from "./context.ts";
import { readTenantEnvelopeRouting, requireTenantEnvelope } from "./draft.ts";
import {
  draftRecordVersionOf,
  routingGroupsOf,
  TenantError,
  type TenantRouting,
} from "./protocol.ts";
import { sha256Hex } from "./snapshot.ts";
import { readOwnTenantAgreement } from "./store.ts";

type ReviewScope = {
  workspaceId: string;
  organizationId: string;
  recordVersion: number;
  routing: TenantRouting;
  approval: TenantApprovalSetting | null;
  routingDecision?: RoutingDecision | null;
  predecessor?: string;
  correction?: string;
};

/** Stable across reads. A different owner organization, draft or routing policy needs fresh review. */
export function mainnetReviewDigest(
  facts: AgreementFacts,
  scope: ReviewScope,
): string {
  return sha256Hex(
    canonicalJson({
      schema: "signudoc.mainnet.record-review.v1",
      network: "mainnet",
      action: "record",
      facts,
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
      recordVersion: scope.recordVersion,
      routing: scope.routing,
      approval: scope.approval,
      routingDecision: scope.routingDecision ?? null,
      ...(scope.predecessor ? { predecessor: scope.predecessor } : {}),
      ...(scope.correction ? { correction: scope.correction } : {}),
    }),
  );
}

export function mainnetPilotOrganizationAllowed(
  organizationId: string,
  env: EnvSource = process.env,
): boolean {
  const pilotOrganizationId = readEnv(env, "SIGNUDOC_MAINNET_PILOT_ORG_ID");
  return !pilotOrganizationId || pilotOrganizationId === organizationId;
}

export function mainnetSingleAgreementAllowed(
  organizationId: string,
  envelopeId: string,
  reviewSha256: string | undefined,
  env: EnvSource = process.env,
): boolean {
  const scope = configuredMainnetSingleAgreement(env);
  return (
    scope !== null &&
    scope.organizationId === organizationId &&
    scope.envelopeId === envelopeId &&
    scope.reviewSha256 === reviewSha256
  );
}

export function configuredMainnetSingleAgreement(env: EnvSource = process.env) {
  const configured = readEnv(env, "SIGNUDOC_MAINNET_SINGLE_AGREEMENT");
  const parts = configured?.match(
    /^([0-9a-f]{24}):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([0-9a-f]{64})$/,
  );
  return parts
    ? { organizationId: parts[1]!, envelopeId: parts[2]!, reviewSha256: parts[3]! }
    : null;
}

/** The exact agreement uses its own inbox and key when either is configured. */
export function singleAgreementSenderEnv(env: EnvSource = process.env): EnvSource | null {
  const apiKey = readEnv(env, "SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_API_KEY");
  const inboxId = readEnv(env, "SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_INBOX_ID");
  if (!apiKey && !inboxId) return env;
  if (!apiKey || !inboxId) return null;
  return {
    ...env,
    EMAIL_DRIVER: "agentmail",
    AGENTMAIL_API_KEY: apiKey,
    AGENTMAIL_INBOX_ID: inboxId,
  };
}

export function mainnetSupportsDraft(
  facts: Awaited<ReturnType<typeof readFacts>>,
  scope: Pick<
    ReviewScope,
    "recordVersion" | "routing" | "approval" | "routingDecision"
  >,
  linked: boolean,
): boolean {
  // The v2 private fingerprint protocol already binds routing, assignments,
  // assurance and linked records. The same validators and exact readbacks run
  // on either ledger; network selection must not silently simplify a draft.
  void linked;
  return scope.recordVersion === 2 && !facts.paymentTerms && facts.envelope.signatureProvider !== SMART_DEMO_ID;
}

export function mainnetDeliveryEnabled(env: EnvSource = process.env): boolean {
  return readEnv(env, "SIGNUDOC_MAINNET_DELIVERY") === "on";
}

export async function mainnetDeliveryConfigured(
  env: EnvSource = process.env,
  readSettings: (
    env: EnvSource,
  ) => Promise<{ senderAddress: string | null }> = getSettings,
): Promise<boolean> {
  return (
    mainnetDeliveryEnabled(env) &&
    (await invitationSenderConfigured(env, readSettings))
  );
}

export async function invitationSenderConfigured(
  env: EnvSource = process.env,
  readSettings: (
    env: EnvSource,
  ) => Promise<{ senderAddress: string | null }> = getSettings,
): Promise<boolean> {
  try {
    const driver = resolveEmailDriver(env);
    if (driver === "agentmail") return readAgentMailConfig(env) !== null;
    if (driver !== "resend" || !readEnv(env, "RESEND_API_KEY")) return false;
    const sender =
      readEnv(env, "RESEND_FROM_EMAIL") ??
      (await readSettings(env)).senderAddress;
    return Boolean(
      sender &&
      /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(extractEmailAddress(sender)) &&
      !isResendTestSender(sender),
    );
  } catch {
    return false;
  }
}

export async function mainnetInvitationSenderConfigured(
  singleAgreementAllowed: boolean,
): Promise<boolean> {
  const env = singleAgreementAllowed ? singleAgreementSenderEnv() : process.env;
  return env !== null && (await invitationSenderConfigured(env));
}

export { workspaceSwitchUrl as mainnetSigningWorkspaceUrl };

export async function readMainnetAgreementReview(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  flow: "kickoff" | "bulk-send" = "kickoff",
) {
  const { database } = context;
  const workspaceId = presence.workspace.id;
  // Establish tenancy and draft status before touching the document, names or addresses.
  const envelope = await requireTenantEnvelope(database, workspaceId, id);
  if (envelope.status !== "draft") {
    throw new TenantError(
      "conflict",
      "This agreement has already left draft. Open its agreement page to see its current record.",
      409,
    );
  }
  const recordVersion = draftRecordVersionOf(envelope.recordVersion);
  const [facts, routing, approval, routingDecision, existing] =
    await Promise.all([
      readFacts(database, id),
      readTenantEnvelopeRouting(database, id),
      readApprovalSetting(database, id),
      recordVersion === 2 ? readRoutingDecision(database, id) : undefined,
      readOwnTenantAgreement(database, workspaceId, id),
    ]);
  if (facts.envelope.status !== "draft")
    throw new TenantError(
      "conflict",
      "The agreement changed. Reopen it from your workspace.",
      409,
    );
  const sourceSha256 = await verifiedSourceSha256(context.storage(), facts);
  const organizationId = presence.workspace.organizationId;
  const signingNetwork = workspaceNetwork(context.transport.bases);
  const groups = routingGroupsOf(routing, facts.signers.length);
  const problems =
    recordVersion === 2
      ? tenantV2AgreementProblems(facts)
      : tenantAgreementProblems(facts);
  const [predecessor, correction] = await Promise.all([
    freshPredecessor(context, presence, id),
    freshCorrectionLink(context, workspaceId, id),
  ]);
  if (signingNetwork === "mainnet" && !mainnetSupportsDraft(
    facts, { recordVersion, routing, approval, routingDecision }, Boolean(predecessor || correction),
  )) problems.push(facts.paymentTerms ? "Stripe test payment terms cannot be recorded as Mainnet settlement." : facts.envelope.signatureProvider === SMART_DEMO_ID ? "Fictional Smart-ID demo identities are available only in Sandbox." : "Mainnet recording requires a private version 2 agreement.");
  const approvalActions = approval?.policy === "route-v1" ? approval.route.length : approval ? 1 : 0;
  const digest = mainnetReviewDigest(facts, {
    workspaceId,
    organizationId,
    recordVersion,
    routing,
    approval,
    routingDecision,
    predecessor,
    correction,
  });
  const singleAgreementAllowed = signingNetwork === "mainnet" && flow === "kickoff" &&
    mainnetSingleAgreementAllowed(organizationId, id, digest);
  const deliveryConfigured = signingNetwork === "mainnet" &&
    (singleAgreementAllowed || mainnetDeliveryEnabled()) &&
    (await mainnetInvitationSenderConfigured(singleAgreementAllowed));
  return {
    id,
    title: facts.envelope.title,
    digest,
    signingNetwork,
    organizationId,
    organizationName: presence.workspace.organizationName,
    deliveryConfigured,
    pilotOrganizationAllowed: singleAgreementAllowed || mainnetPilotOrganizationAllowed(organizationId),
    dedicatedAppUrl:
      signingNetwork === "sandbox"
        ? workspaceSwitchUrl(process.env.SIGNUDOC_MAINNET_APP_URL)
        : null,
    document: {
      filename: facts.envelope.sourcePdfFilename,
      sha256: sourceSha256,
      sizeBytes: facts.envelope.sourcePdfSizeBytes,
      pages: facts.envelope.pageCount,
    },
    documents: facts.envelope.documentPackage?.documents ?? [],
    recipients: facts.signers.map((signer, i) => ({
      position: signer.signOrder,
      name: signer.name,
      email: signer.email,
      group: groups[i],
      ...(signer.signingWalletAddress ? { walletAddress: signer.signingWalletAddress } : {}),
    })),
    signatureProvider: facts.envelope.signatureProvider ?? null,
    fieldCount: facts.fields.length,
    routing,
    approvalPolicy: approval?.policy ?? null,
    approval,
    predecessor: predecessor ?? null,
    correction: correction ?? null,
    plannedActions: { record: 1, signatures: facts.signers.length, completion: 1, approvals: approvalActions, total: facts.signers.length + 2 + approvalActions },
    problems,
    recordStarted: existing !== null,
  };
}

export type MainnetAgreementReviewData = Awaited<
  ReturnType<typeof readMainnetAgreementReview>
>;
