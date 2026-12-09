import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { verifiedPrivateRequester } from "../agent-job-requests/authority.ts";
import {
  validateWorkflowDeclaration,
  workflowDeclaration,
  workflowScalar,
} from "../agent-workflows/definition.ts";
import { withTenantWorkDeadline } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  acceptHostedReviewFlowDelivery,
  claimHostedReviewerJob,
  dispatchHostedReviewFlow,
  readHostedReviewFlow,
  recordHostedReviewFlowReceipt,
  submitHostedReviewerDelivery,
  verifyHostedReviewFlowDelivery,
  verifyHostedReviewFlowReceipt,
  type HostedReviewFlowAuthority,
  type HostedReviewFlowRole,
} from "../hosted-agent-reviewer/store.ts";
import { sha256, uuid } from "../private-agent-room/protocol.ts";
import { authorizeWorkspaceMcp, preflightWorkspaceMcp } from "./grants.ts";
import { domainResult, reading } from "./result.ts";
import { oauthToolScopes } from "./scope-challenge.ts";

const buyerScope = "jobs:flow-buyer";
const reviewerScope = "jobs:flow-reviewer";
const writing = { ...reading, readOnlyHint: false };
const confirm = z.literal(true);
const expectedVersion = z.number().int().nonnegative();
const mutation = { requestId: uuid, confirm };
const empty = z.strictObject({});
// The MCP SDK defaults to a 60-second request timeout.
const receiptToolBudgetMs = 47_000;

export const hostedReviewFlowToolNames = {
  buyer: [
    "dispatch_review_flow_job",
    "read_review_flow_job",
    "verify_review_flow_delivery",
    "accept_review_flow_delivery",
    "record_review_flow_receipt",
    "verify_review_flow_receipt",
  ],
  reviewer: [
    "read_review_flow_job",
    "claim_review_flow_job",
    "submit_review_flow_delivery",
    "verify_review_flow_receipt",
  ],
} as const;

async function authorizeFlow(
  request: Request,
  role: HostedReviewFlowRole | "discovery",
) {
  const scope =
    role === "discovery"
      ? (await preflightWorkspaceMcp(request)).flowScope
      : role === "buyer"
        ? buyerScope
        : reviewerScope;
  if (!scope)
    throw new TenantError(
      "forbidden",
      "Connect an approved one-job review first.",
      403,
    );
  const { context, grant, presence } = await authorizeWorkspaceMcp(
    request,
    scope,
  );
  if (
    grant.network !== "sandbox" ||
    grant.audiencePath !== "/api/mcp/connect" ||
    !grant.hostedReviewFlowId ||
    grant.scopes.length !== 1 ||
    grant.scopes[0] !== scope
  )
    throw new TenantError(
      "forbidden",
      "Use the approved Agents Sandbox connection for this job.",
      403,
    );
  const { workspace } = presence;
  const authority: HostedReviewFlowAuthority = {
    grantId: grant.id,
    flowId: grant.hostedReviewFlowId,
    role: scope === buyerScope ? "buyer" : "reviewer",
    workspaceId: workspace.id,
    organizationId: workspace.organizationId,
    ownerWalletId: workspace.walletId,
    origin: grant.origin,
  };
  return { context, presence, authority };
}

export function registerHostedReviewFlowTools(
  server: McpServer,
  request: Request,
  profile: HostedReviewFlowRole | "discovery",
) {
  const buyerMeta = oauthToolScopes(buyerScope);
  const reviewerMeta = oauthToolScopes(reviewerScope);
  const commonMeta =
    profile === "discovery"
      ? {
          securitySchemes: [
            ...buyerMeta.securitySchemes,
            ...reviewerMeta.securitySchemes,
          ],
        }
      : profile === "buyer"
        ? buyerMeta
        : reviewerMeta;

  server.registerTool(
    "read_review_flow_job",
    {
      description:
        "Read the brief, current version, delivery reference and status of this connection’s single review job.",
      annotations: reading,
      inputSchema: empty,
      _meta: commonMeta,
    },
    () =>
      domainResult(async () => {
        const { context, authority } = await authorizeFlow(request, profile);
        return readHostedReviewFlow(context, authority);
      }),
  );
  server.registerTool(
    "verify_review_flow_receipt",
    {
      description:
        "Read and verify the native Dual Sandbox receipt for this exact accepted review. Checks the signed file, buyer acceptance and original Dual records. Changes no records.",
      annotations: reading,
      inputSchema: empty,
      _meta: commonMeta,
    },
    () =>
      domainResult(async () => {
        const { context, presence, authority } = await authorizeFlow(
          request,
          profile,
        );
        return verifyHostedReviewFlowReceipt(
          context,
          presence.workspace,
          authority,
        );
      }),
  );
  if (profile !== "reviewer") registerBuyerTools(server, request, buyerMeta);
  if (profile !== "buyer") registerReviewerTools(server, request, reviewerMeta);
}

function registerBuyerTools(
  server: McpServer,
  request: Request,
  meta: ReturnType<typeof oauthToolScopes>,
) {
  server.registerTool(
    "dispatch_review_flow_job",
    {
      description:
        "Send one unpaid structured review brief to the reviewer approved for this connection. Set confirm to true to acknowledge the existing approval for this exact brief. Reuse the same brief if the reviewer is still connecting or the response is interrupted.",
      annotations: writing,
      inputSchema: z.strictObject({
        confirm,
        brief: z.strictObject({
          title: z.string().trim().min(1).max(160),
          request: z.string().trim().min(1).max(2400),
          deliverable: z.string().trim().min(1).max(1800),
          criteria: z.array(z.string().trim().min(1).max(200)).min(1).max(12),
          deadline: z.iso.date(),
          workflow: workflowDeclaration,
        }),
      }),
      _meta: meta,
    },
    ({ brief }) =>
      domainResult(async () => {
        const { context, presence, authority } = await authorizeFlow(
          request,
          "buyer",
        );
        let workflow;
        try {
          workflow = validateWorkflowDeclaration(brief.workflow);
        } catch (error) {
          throw new TenantError(
            "invalid_request",
            error instanceof Error ? error.message : "Enter a valid workflow.",
            400,
          );
        }
        return dispatchHostedReviewFlow(context, authority, {
          ...brief,
          workflow,
          requesterName: await verifiedPrivateRequester(presence),
        });
      }),
  );
  server.registerTool(
    "verify_review_flow_delivery",
    {
      description:
        "Verify the latest delivery for this job against the exact stored bytes, reviewer signature and workflow checks. Returns verified outputs, the file hash and the version to use when deciding on acceptance.",
      annotations: reading,
      inputSchema: z.strictObject({ deliveryId: uuid }),
      _meta: meta,
    },
    ({ deliveryId }) =>
      domainResult(async () => {
        const { context, authority } = await authorizeFlow(request, "buyer");
        return verifyHostedReviewFlowDelivery(context, authority, deliveryId);
      }),
  );
  server.registerTool(
    "accept_review_flow_delivery",
    {
      description:
        "Accept this job’s exact verified delivery under the existing one-job approval. Set confirm to true and bind the decision to the delivery ID, file SHA-256 and current room version. Reuse the same request ID and arguments after an interrupted response.",
      annotations: writing,
      inputSchema: z.strictObject({
        ...mutation,
        expectedVersion,
        deliveryId: uuid,
        sha256,
      }),
      _meta: meta,
    },
    (decision) =>
      domainResult(async () => {
        const { context, presence, authority } = await authorizeFlow(
          request,
          "buyer",
        );
        return acceptHostedReviewFlowDelivery(
          context,
          presence,
          authority,
          decision,
        );
      }),
  );
  server.registerTool(
    "record_review_flow_receipt",
    {
      description:
        "Record one private receipt for this accepted review on Dual Sandbox under the existing one-job approval. Set confirm to true. The call waits for the original mint and verifies the exact receipt. If Dual is still settling, continue with this same tool in the current task using the existing approval.",
      annotations: writing,
      inputSchema: z.strictObject({ confirm }),
      _meta: meta,
    },
    (_input, { signal }) =>
      domainResult(async () => {
        const deadlineMs = Date.now() + receiptToolBudgetMs;
        const { context, presence, authority } = await authorizeFlow(
          request,
          "buyer",
        );
        return recordHostedReviewFlowReceipt(
          withTenantWorkDeadline(context, deadlineMs),
          presence,
          authority,
          AbortSignal.any([request.signal, signal]),
        );
      }),
  );
}

function registerReviewerTools(
  server: McpServer,
  request: Request,
  meta: ReturnType<typeof oauthToolScopes>,
) {
  server.registerTool(
    "claim_review_flow_job",
    {
      description:
        "Claim the single review assigned to your connection. Reuse the same request ID if the response is interrupted.",
      annotations: writing,
      inputSchema: z.strictObject(mutation),
      _meta: meta,
    },
    ({ requestId }) =>
      domainResult(async () => {
        const { context, authority } = await authorizeFlow(request, "reviewer");
        return claimHostedReviewerJob(context, authority, {
          jobId: authority.flowId,
          requestId,
        });
      }),
  );
  server.registerTool(
    "submit_review_flow_delivery",
    {
      description:
        "Submit your own structured findings for the claimed review at its current room version. SignuDoc checks the workflow and signs the exact delivery for this reviewer connection. Reuse the same request ID and outputs after an interrupted response.",
      annotations: writing,
      inputSchema: z.strictObject({
        ...mutation,
        expectedVersion,
        outputs: z.record(z.string(), workflowScalar),
      }),
      _meta: meta,
    },
    ({ requestId, expectedVersion, outputs }) =>
      domainResult(async () => {
        const { context, authority } = await authorizeFlow(request, "reviewer");
        return submitHostedReviewerDelivery(context, authority, {
          jobId: authority.flowId,
          requestId,
          expectedVersion,
          outputs,
        });
      }),
  );
}
