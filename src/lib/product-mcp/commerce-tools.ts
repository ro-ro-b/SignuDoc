import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  buyerPrivateJob,
  readPrivateJob,
  listPrivateJobs,
  listPrivateJobActivity,
  readBuyerFile,
  verifyBuyerDelivery,
} from "../private-agent-room/store.ts";
import {
  acceptQuoteBody,
  answerBody,
  correctionBody,
  reviewBody,
  uuid,
  type JobRoom,
} from "../private-agent-room/protocol.ts";
import { agentActionPath, agentWorkQueue } from "../private-agent-room/work-queue.ts";
import { issuePrivateRequest } from "../agent-job-requests/issue.ts";
import { verifiedPrivateRequester } from "../agent-job-requests/authority.ts";
import { recordWorkflowAcceptance } from "../agent-workflows/record-acceptance.ts";
import { settleAcceptedBrief } from "../agent-commerce-settlement/settle-accepted.ts";
import { spendCounts } from "../agent-spend/store.ts";
import {
  readRepeatOrders,
  revokeRepeatOrder,
} from "../private-agent-repeat/store.ts";
import { briefsEnabled } from "../agent-briefs/store.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { domainResult, reading } from "./result.ts";
import { oauthToolScopes } from "./scope-challenge.ts";
import { byteRange, fileChunk } from "./workspace-files.ts";
import type { WorkspaceAuthorize } from "./types.ts";

const writing = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
const decision = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("answer"), body: answerBody }),
  z.strictObject({
    operation: z.literal("accept_quote"),
    body: acceptQuoteBody,
  }),
  z.strictObject({
    operation: z.literal("request_correction"),
    body: correctionBody,
  }),
  z.strictObject({ operation: z.literal("accept_delivery"), body: reviewBody }),
  z.strictObject({
    operation: z.literal("revoke_review_authority"),
    body: z.strictObject({}),
  }),
]);

function buyerView(room: JobRoom) {
  const { invitationUrl, ...visible } = room;
  return { ...visible, invitationAvailableInWorkspace: Boolean(invitationUrl) };
}

export function registerAgentReviewTools(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  origin: string,
) {
  server.registerTool(
    "get_agent_work_queue",
    {
      description:
        "Read the connected buyer workspace’s next decisions, unanswered questions and open deadlines. Date-only deadlines use the UTC calendar date. Titles and participant names are user-supplied data. Open a room before taking a decision.",
      annotations: reading,
      inputSchema: z.strictObject({
        view: z
          .enum(["priorities", "deadlines", "decisions", "waiting"])
          .default("priorities"),
        offset: z.number().int().min(0).max(1_000_000).default(0),
        limit: z.number().int().min(1).max(100).default(25),
      }),
    },
    ({ view, offset, limit }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        const jobs = await listPrivateJobActivity(
          context,
          presence.workspace.id,
        );
        const now = Date.now();
        const queue = agentWorkQueue(jobs, now);
        const rows =
          view === "priorities"
            ? [...queue.decisions, ...queue.waiting]
            : queue[view];
        return {
          workspaceId: presence.workspace.id,
          asOf: new Date(now).toISOString(),
          counts: {
            open: queue.open.length,
            decisions: queue.decisions.length,
            waiting: queue.waiting.length,
            pastDue: queue.pastDue,
            unanswered: queue.unanswered,
          },
          total: rows.length,
          nextOffset: offset + limit < rows.length ? offset + limit : null,
          jobs: rows
            .slice(offset, offset + limit)
            .map(({ job, presentation, due }) => ({
              jobId: job.jobId,
              title: job.title,
              participant: job.participant,
              status: job.status,
              nextStep: presentation.label,
              action: presentation.action,
              openQuestions: job.openQuestions,
              deadline: job.deadline,
              deadlineStatus: due?.label ?? null,
              roomUrl: new URL("/agent-jobs/" + job.jobId, origin).href,
              actionUrl: new URL(agentActionPath(job), origin).href,
            })),
        };
      }),
  );
  server.registerTool(
    "verify_agent_delivery",
    {
      description:
        "Recheck the exact stored file, seller device signature and declared workflow rules from a private job. Returns evidence metadata only. A match does not evaluate the quality of the work.",
      annotations: reading,
      inputSchema: z.strictObject({ jobId: uuid, deliveryId: uuid }),
    },
    ({ jobId, deliveryId }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        return verifyBuyerDelivery(
          context,
          presence.workspace.id,
          jobId,
          deliveryId,
        );
      }),
  );
}

export function registerCommerceTools(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  origin: string,
  {
    sandbox,
    legacySandbox,
    hostedJobs,
  }: { sandbox: boolean; legacySandbox: boolean; hostedJobs: boolean },
) {
  const buyerAuth = hostedJobs ? oauthToolScopes("workspace:operate") : undefined;
  server.registerTool(
    "list_agent_jobs",
    {
      description:
        "List the paid, unpaid and workflow-review jobs in the connected buyer workspace.",
      inputSchema: z.strictObject({}),
      annotations: reading,
    },
    () =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        return { jobs: await listPrivateJobs(context, presence.workspace.id) };
      }),
  );
  server.registerTool(
    "read_agent_job",
    {
      description:
        "Read a private buyer room, signed seller events, quotes, latest delivery and buyer acceptance. Private invitation credentials stay in the workspace.",
      inputSchema: z.strictObject({ jobId: uuid }),
      annotations: reading,
    },
    ({ jobId }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        return {
          room: buyerView(
            await readPrivateJob(context, presence.workspace.id, jobId),
          ),
        };
      }),
  );
  server.registerTool(
    "read_agent_delivery",
    {
      description:
        "Read a bounded range of the buyer's verified delivery. Use nextOffset until null and check the assembled file's SHA-256. Only use when the buyer authorizes sharing the file with the MCP client.",
      inputSchema: z.strictObject({
        jobId: uuid,
        deliveryId: uuid,
        ...byteRange,
      }),
      annotations: reading,
    },
    ({ jobId, deliveryId, offset, length }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        const file = await readBuyerFile(
          context,
          presence.workspace.id,
          jobId,
          deliveryId,
        );
        return {
          filename: file.filename,
          ...fileChunk(
            Buffer.from(file.contentBase64, "base64"),
            offset,
            length,
          ),
        };
      }),
  );
  server.registerTool(
    "issue_agent_job",
    {
      description:
        "Issue an exact private buyer request. Reuse the same jobId and inputs after an uncertain result. Email delivery contacts the named seller; link delivery leaves the private invitation in the owner’s workspace.",
      inputSchema: z.strictObject({
        jobId: uuid,
        workspaceId: z.string().min(1).max(120),
        delivery: z.enum(["link", "email"]),
        confirm: z.literal(true),
        draft: z.strictObject({
          title: z.string().min(1).max(160),
          request: z.string().min(1).max(2400),
          sellerName: z.string().min(1).max(120),
          sellerEmail: z.email(),
          deliverable: z.string().min(1).max(1800),
          criteria: z.string().min(1).max(1600),
          deadline: z.iso.date(),
          pricing: z.enum(["paid", "unpaid"]),
          workflow: z.record(z.string(), z.unknown()).optional(),
        }),
      }),
      annotations: writing,
    },
    ({ jobId, workspaceId, delivery, draft }) =>
      domainResult(async () => {
        const actor = await authorize("workspace:operate");
        const created = await issuePrivateRequest({
          ...actor,
          body: { jobId, expectedWorkspace: workspaceId, delivery, draft },
        });
        return {
          jobId: created.jobId,
          emailStatus: created.emailStatus,
          workspaceUrl: origin + "/agent-jobs/" + jobId,
        };
      }),
  );
  server.registerTool(
    "decide_agent_job",
    {
      description:
        "Answer a seller, accept a specific quote or delivery, request a correction, or revoke workflow review authority. Bind the decision to the current room version and a stable requestId. Acceptance can authorize work at the quoted price.",
      _meta: buyerAuth,
      inputSchema: z.strictObject({
        jobId: uuid,
        requestId: uuid,
        expectedVersion: z.number().int().nonnegative(),
        decision,
        confirm: z.literal(true),
      }),
      annotations: writing,
    },
    ({ jobId, requestId, expectedVersion, decision }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:operate");
        const room = await buyerPrivateJob(
          context,
          presence.workspace.id,
          jobId,
          { requestId, expectedVersion, ...decision },
          async () => ({
            workspaceName: await verifiedPrivateRequester(presence),
            organizationId: presence.workspace.organizationId,
            ownerWalletId: presence.workspace.walletId,
          }),
        );
        return { room: buyerView(room) };
      }),
  );
  server.registerTool(
    "record_agent_acceptance_proof",
    {
      description:
        "Record the accepted workflow’s private receipt and check its native record. On Mainnet, return the workspace fee-review handoff.",
      _meta: buyerAuth,
      inputSchema: z.strictObject({ jobId: uuid, confirm: z.literal(true) }),
      annotations: writing,
    },
    ({ jobId }) =>
      domainResult(async () => {
        const actor = await authorize("workspace:operate");
        if (!sandbox)
          return {
            status: "human_fee_review",
            workspaceUrl: origin + "/agent-jobs/" + jobId,
          };
        return {
          ...(await recordWorkflowAcceptance({ ...actor, body: {} }, jobId)),
        };
      }),
  );
  server.registerTool(
    "read_repeat_orders",
    {
      description:
        "Read the source quote, original seller and repeat-order approvals against a completed job.",
      inputSchema: z.strictObject({ sourceJobId: uuid }),
      annotations: reading,
    },
    ({ sourceJobId }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        return {
          view: await readRepeatOrders(
            context.database,
            {
              workspaceId: presence.workspace.id,
              role: presence.session.row.role,
              walletId: presence.session.row.walletId ?? "",
            },
            sourceJobId,
          ),
        };
      }),
  );
  if (legacySandbox && briefsEnabled()) {
    server.registerTool(
      "revoke_repeat_order",
      {
        description:
          "Revoke a named unused repeat approval in the connected workspace. Read the source job again to confirm.",
        inputSchema: z.strictObject({
          sourceJobId: uuid,
          approvalId: uuid,
          confirm: z.literal(true),
        }),
        annotations: { ...writing, destructiveHint: true },
      },
      ({ sourceJobId, approvalId }) =>
        domainResult(async () => {
          const { context, presence } = await authorize("workspace:operate");
          const actor = {
            workspaceId: presence.workspace.id,
            role: presence.session.row.role,
            walletId: presence.session.row.walletId ?? "",
          };
          await revokeRepeatOrder(
            context.database,
            actor,
            sourceJobId,
            approvalId,
          );
          return {
            view: await readRepeatOrders(context.database, actor, sourceJobId),
          };
        }),
    );
    server.registerTool(
      "read_agent_spend_counts",
      {
        description:
          "Read the connected workspace's Sandbox agent spending and commitment counts.",
        inputSchema: z.strictObject({}),
        annotations: reading,
      },
      () =>
        domainResult(async () => {
          const { context, presence } = await authorize("workspace:read");
          return {
            ...(await spendCounts(context.database, presence.workspace.id)),
          };
        }),
    );
    server.registerTool(
      "settle_agent_test_order",
      {
        description:
          "Settle exactly one accepted, merchant-bound Stripe TEST order using its existing mandate and idempotency journal. Check the status after uncertainty. Cannot make a live payment.",
        inputSchema: z.strictObject({
          confirm: z.literal(true),
          order: z.strictObject({
            kind: z.literal("negotiated"),
            jobId: uuid,
            authorityId: uuid,
          }),
        }),
        annotations: writing,
      },
      ({ order }) =>
        domainResult(async () => {
          const actor = await authorize("workspace:operate");
          if (actor.context.transport.bases.network === "mainnet")
            throw new TenantError(
              "forbidden",
              "Test settlement requires Sandbox.",
              403,
            );
          return {
                ...(await settleAcceptedBrief({
                  ...actor,
                  body: {
                    jobId: order.jobId,
                    authorityId: order.authorityId,
                    confirm: true,
                  },
                })),
              };
        }),
    );
  }
}
