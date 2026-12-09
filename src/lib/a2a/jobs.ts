import { workflowSha256 } from "../agent-workflows/definition.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  privateJobProtocol,
  sellerRequest,
  statusLabels,
  type JobEvent,
  type JobRoom,
  type JobStatus,
  type SellerRequest,
} from "../private-agent-room/protocol.ts";
import { sellerPrivateJob } from "../private-agent-room/store.ts";
import {
  binaryMode,
  readProofHeader,
  type A2aArtifact,
  type A2aMessage,
  type A2aTask,
} from "./protocol.ts";

const maxHistory = 20;

const phaseEvent: Record<JobStatus, JobEvent["kind"]> = {
  requested: "open",
  quoted: "quote",
  working: "accept_quote",
  delivered: "deliver",
  correction_requested: "request_correction",
  accepted: "accept_delivery",
};

function unavailable() {
  return new TenantError("not_found", "This private task is unavailable.", 404);
}

function invalidRequest(message: string) {
  return new TenantError("invalid_request", message, 400);
}

function parseSignedRead(request: Request): SellerRequest {
  const encoded = request.headers.get(readProofHeader);
  if (!encoded) {
    throw new TenantError(
      "forbidden",
      `Supply a signed ${readProofHeader} header.`,
      401,
    );
  }
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(encoded)) throw unavailable();
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) throw unavailable();
  let envelope: unknown;
  try {
    envelope = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw unavailable();
  }
  const parsed = sellerRequest.safeParse(envelope);
  if (!parsed.success || parsed.data.operation !== "read") throw unavailable();
  return parsed.data;
}

function scope(jobId: string, taskId?: string, contextId?: string) {
  if (
    (taskId !== undefined && taskId !== jobId) ||
    (contextId !== undefined && contextId !== jobId)
  ) {
    throw unavailable();
  }
}

function messageContext(jobId: string) {
  return { taskId: jobId, contextId: jobId };
}

function historyMessage(jobId: string, event: JobEvent): A2aMessage {
  const body = { ...event.body };
  // The private receipt carries the buyer's decision authority. The delivery
  // artifact carries structured workflow outputs.
  delete body.ownerWalletId;
  delete body.organizationId;
  delete body.workflowOutput;
  return {
    ...messageContext(jobId),
    messageId: event.requestId,
    role: event.actor === "seller" ? "ROLE_USER" : "ROLE_AGENT",
    parts: [
      {
        data: {
          operation: event.kind,
          actor: event.actor,
          version: event.version,
          timestamp: new Date(event.createdAt).toISOString(),
          body,
        },
      },
    ],
  };
}

function taskArtifacts(room: JobRoom): A2aArtifact[] {
  const artifacts: A2aArtifact[] = [];
  if (room.latestDeliveryId) {
    const delivery = room.events.find(
      (event) =>
        event.kind === "deliver" && event.requestId === room.latestDeliveryId,
    );
    if (!delivery) {
      throw new TenantError(
        "mismatch",
        "The current task delivery could not be reconciled.",
        500,
      );
    }
    const { workflowOutput, ...metadata } = delivery.body;
    artifacts.push({
      artifactId: delivery.requestId,
      name: "Delivery",
      parts: [
        {
          data: {
            deliveryId: delivery.requestId,
            ...metadata,
            ...(typeof workflowOutput === "string"
              ? { outputs: JSON.parse(workflowOutput) }
              : {}),
          },
        },
      ],
    });
  }
  if (room.receipt) {
    artifacts.push({
      artifactId: room.receipt.acceptance.requestId,
      name: "SignuDoc acceptance receipt",
      parts: [{ data: { receipt: room.receipt } }],
    });
  }
  return artifacts;
}

async function projectTask(
  room: JobRoom,
  historyLength = maxHistory,
): Promise<A2aTask> {
  const { jobId, brief } = room;
  const kind = room.workflowReviewRevoked
    ? "revoke_review_authority"
    : phaseEvent[room.status];
  const event = room.events.findLast((event) => event.kind === kind);
  if (!event || (room.status === "accepted" && !room.receipt)) {
    throw new TenantError(
      "mismatch",
      "The current task status could not be reconciled.",
      500,
    );
  }
  const timestamp = new Date(event.createdAt).toISOString();
  const label = room.workflowReviewRevoked
    ? "Workflow review authority revoked"
    : brief.workflow && room.status === "requested"
      ? "Awaiting workflow output"
      : statusLabels[room.status];
  const state = room.workflowReviewRevoked
    ? "TASK_STATE_REJECTED"
    : room.status === "accepted"
      ? "TASK_STATE_COMPLETED"
      : // Every open stage needs a signed seller action or an owner decision.
        "TASK_STATE_INPUT_REQUIRED";
  const count = Math.min(historyLength, maxHistory);
  const artifacts = taskArtifacts(room);
  return {
    id: jobId,
    contextId: jobId,
    status: {
      state,
      timestamp,
      message: {
        ...messageContext(jobId),
        messageId: `status-${event.requestId}`,
        role: "ROLE_AGENT",
        parts: [{ text: label }],
      },
    },
    metadata: {
      protocol: privateJobProtocol,
      jobStatus: room.status,
      version: room.version,
      workflowReviewRevoked: room.workflowReviewRevoked,
      workspaceName: room.workspaceName,
      latestQuoteId: room.latestQuoteId,
      latestDeliveryId: room.latestDeliveryId,
      recommendedQuote: room.recommendedQuote,
      ...(brief.workflow
        ? { workflowSha256: await workflowSha256(brief.workflow) }
        : {}),
      brief: {
        requesterName: brief.requesterName,
        title: brief.title,
        request: brief.request,
        deliverable: brief.deliverable,
        criteria: brief.criteria,
        deadline: brief.deadline,
        pricing: brief.pricing,
        ...(brief.workflow ? { workflow: brief.workflow } : {}),
      },
    },
    ...(artifacts.length ? { artifacts } : {}),
    ...(count > 0
      ? {
          history: room.events
            .slice(-count)
            .map((event) => historyMessage(jobId, event)),
        }
      : {}),
  };
}

type TaskHistoryOptions = { historyLength?: number };

export async function sendPrivateJobMessage(
  context: TenantContext,
  request: Request,
  input: TaskHistoryOptions & {
    data: Record<string, unknown>;
    taskId?: string;
    contextId?: string;
    messageId: string;
  },
): Promise<A2aTask | A2aMessage> {
  const parsed = sellerRequest.safeParse(input.data.sellerRequest);
  if (!parsed.success || Object.keys(input.data).length !== 1) {
    throw invalidRequest(
      "Supply one signed seller request in the message data.",
    );
  }
  const signed = parsed.data;
  if (signed.requestId !== input.messageId) {
    throw invalidRequest("Use the signed request ID as the message ID.");
  }
  if (
    signed.operation === "read_file" &&
    (input.taskId !== undefined || input.contextId !== undefined)
  ) {
    throw invalidRequest(
      "Send file reads as standalone messages without taskId or contextId.",
    );
  }
  scope(signed.jobId, input.taskId, input.contextId);
  const invitation =
    signed.operation === "open"
      ? (/^Bearer ([A-Za-z0-9_-]{43})$/.exec(
          request.headers.get("authorization") ?? "",
        )?.[1] ?? null)
      : null;
  const result = await sellerPrivateJob(
    context,
    signed.jobId,
    signed,
    invitation,
    {
      rejectTerminalChanges: true,
    },
  );
  if ("room" in result) return projectTask(result.room, input.historyLength);
  return {
    contextId: signed.jobId,
    messageId: `file-${signed.requestId}`,
    referenceTaskIds: [signed.jobId],
    role: "ROLE_AGENT",
    parts: [
      {
        raw: result.contentBase64,
        filename: result.filename,
        mediaType: binaryMode,
      },
      { data: { deliveryId: signed.body.deliveryId, sha256: result.sha256 } },
    ],
  };
}

async function readSignedTask(
  context: TenantContext,
  signed: SellerRequest,
  historyLength?: number,
) {
  const result = await sellerPrivateJob(context, signed.jobId, signed, null);
  if (!("room" in result)) throw unavailable();
  return projectTask(result.room, historyLength);
}

export async function getPrivateJobTask(
  context: TenantContext,
  request: Request,
  input: TaskHistoryOptions & { id: string; contextId?: string },
): Promise<A2aTask> {
  const signed = parseSignedRead(request);
  scope(signed.jobId, input.id, input.contextId);
  return readSignedTask(context, signed, input.historyLength);
}

export async function getListedPrivateJobTask(
  context: TenantContext,
  request: Request,
  input: TaskHistoryOptions = {},
): Promise<A2aTask> {
  return readSignedTask(context, parseSignedRead(request), input.historyLength);
}
