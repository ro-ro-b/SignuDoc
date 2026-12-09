import type { WorkflowScalar } from "../agent-workflows/definition.ts";
import type { JobEvent, JobRoom } from "./protocol.ts";

export const jobRoomSections = {
  activity: "job-activity",
  delivery: "job-delivery",
  invitation: "job-invitation",
  proof: "job-proof",
  quote: "job-quote",
  questions: "job-questions",
  submit: "job-submit",
} as const;

export type RoomNextStep = {
  title: string;
  description: string;
  action?: string;
  target?: string;
};

export function roomNextStep(room: JobRoom): RoomNextStep {
  const buyer = room.role === "buyer";
  const workflow = room.brief.workflow;
  if (room.workflowReviewRevoked)
    return {
      title: "Review authority revoked",
      description:
        "The owner closed this review. Delivery and decision history remain available.",
      action: "Read job activity",
      target: jobRoomSections.activity,
    };
  if (room.status === "accepted")
    return {
      title: "Work accepted",
      description:
        buyer && workflow
          ? "The owner recorded the acceptance. Open the proof panel to record or recover the separate Dual proof."
          : "The accepted delivery and its receipt are available for handoff.",
      action:
        buyer && workflow ? "Open acceptance proof" : "Open accepted delivery",
      target:
        buyer && workflow ? jobRoomSections.proof : jobRoomSections.delivery,
    };
  if (room.status === "delivered")
    return buyer
      ? {
          title: "The delivery needs your review",
          description:
            "Verify the delivered file and check it against the acceptance criteria before recording your decision.",
          action: "Open delivery review",
          target: jobRoomSections.delivery,
        }
      : {
          title: "Waiting for the owner’s decision",
          description: "Your delivery is available for the owner to review.",
          action: "Open your delivery",
          target: jobRoomSections.delivery,
        };
  if (room.status === "correction_requested")
    return buyer
      ? {
          title: "Waiting for a corrected delivery",
          description:
            "The seller can respond to the requested changes with a new file.",
          action: "See requested changes",
          target: jobRoomSections.delivery,
        }
      : {
          title: "The owner requested a correction",
          description: "Read the requested changes and send a new delivery.",
          action: "Open correction request",
          target: jobRoomSections.submit,
        };
  if (buyer && !room.sellerConnected)
    return room.invitationUrl
      ? {
          title: "Connect your seller",
          description:
            "Share the private invitation with the seller or their agent so they can connect to this job.",
          action: "Open invitation",
          target: jobRoomSections.invitation,
        }
      : {
          title: "Waiting for the seller to connect",
          description:
            "A seller connection is required to move this job forward.",
        };
  if (room.status === "quoted")
    return buyer
      ? {
          title: "A quote is ready to review",
          description:
            "Review the seller’s amount and terms before work starts.",
          action: "Open current quote",
          target: jobRoomSections.quote,
        }
      : {
          title: "Waiting for quote approval",
          description:
            "The owner can accept the current quote. You can revise your quote until it is accepted.",
          action: "Open current quote",
          target: jobRoomSections.quote,
        };
  if (workflow || room.status === "working")
    return buyer
      ? {
          title: "Waiting for delivery",
          description: "The seller or their agent can now submit the work.",
        }
      : {
          title: "Prepare your delivery",
          description:
            "Use the request and acceptance criteria to prepare and sign your delivery.",
          action: "Open submission",
          target: jobRoomSections.submit,
        };
  return buyer
    ? {
        title: "Waiting for a quote",
        description: "The connected seller or agent can now submit a quote.",
      }
    : {
        title: "Send your quote",
        description:
          "Send the amount and terms you are offering for this request.",
        action: "Open quote form",
        target: jobRoomSections.submit,
      };
}

export function deliveryKey(delivery: JobEvent): string {
  return delivery.requestId + ":" + delivery.body.sha256;
}

export function deliveryCorrection(room: JobRoom, delivery: JobEvent) {
  return room.events.findLast(
    (event) =>
      event.kind === "request_correction" &&
      event.actor === "buyer" &&
      event.body.deliveryId === delivery.requestId &&
      event.body.sha256 === delivery.body.sha256,
  );
}

export function latestDelivery(room: JobRoom) {
  return room.events.find(
    (event) =>
      event.kind === "deliver" && event.requestId === room.latestDeliveryId,
  );
}

export function acceptedDelivery(room: JobRoom) {
  const receipt = room.receipt;
  if (room.status !== "accepted" || receipt?.jobId !== room.jobId) return;
  const accepted = receipt.delivery;
  return room.events.find(
    (event) =>
      event.kind === "deliver" &&
      event.actor === "seller" &&
      event.requestId === accepted.requestId &&
      event.body.sha256 === accepted.sha256 &&
      event.body.filename === accepted.filename &&
      event.body.size === accepted.size,
  );
}

export function receiptForDelivery(room: JobRoom, delivery: JobEvent) {
  const receipt = room.receipt;
  return receipt?.delivery.requestId === delivery.requestId &&
    receipt.delivery.sha256 === delivery.body.sha256
    ? receipt
    : null;
}

export function workflowDeliveryOutputs(delivery: JobEvent) {
  if (typeof delivery.body.workflowOutput !== "string") return null;
  try {
    const outputs: unknown = JSON.parse(delivery.body.workflowOutput);
    if (!outputs || typeof outputs !== "object" || Array.isArray(outputs))
      return null;
    const entries = Object.entries(outputs);
    if (
      !entries.every(([, value]) =>
        ["string", "number", "boolean"].includes(typeof value),
      )
    )
      return null;
    return entries as [string, WorkflowScalar][];
  } catch {
    return null;
  }
}

export function deliveryHandoff(input: {
  room: JobRoom;
  network: "sandbox" | "mainnet";
  reviewedDelivery: string;
  checkedCriteria: readonly number[];
  fileVerified: boolean;
  selectedFileMatched: boolean | null;
  exportedAt: string;
}) {
  const {
    room,
    network,
    reviewedDelivery,
    checkedCriteria,
    fileVerified,
    selectedFileMatched,
    exportedAt,
  } = input;
  const delivery = latestDelivery(room);
  if (
    room.role !== "buyer" ||
    !delivery ||
    deliveryKey(delivery) !== reviewedDelivery
  )
    throw new Error(
      "Open the current delivery before saving a review summary.",
    );
  const acceptance = receiptForDelivery(room, delivery)?.acceptance;
  const quote = room.events.find(
    (event) => event.kind === "quote" && event.requestId === room.latestQuoteId,
  );
  const quoteApproval = quote
    ? room.events.find(
        (event) =>
          event.kind === "accept_quote" &&
          event.actor !== "seller" &&
          event.body.quoteId === quote.requestId,
      )
    : undefined;
  const workflow = room.brief.workflow;
  return {
    format: "signudoc.agent-job.review-summary.v1",
    exportedAt,
    network,
    recordedBySignuDoc: {
      jobId: room.jobId,
      workspace: room.workspaceName,
      title: room.brief.title,
      status: room.status,
      version: room.version,
      expectedDeliverable: room.brief.deliverable,
      criteria: room.brief.criteria,
      workflow: workflow
        ? {
            id: workflow.definition.id,
            revision: workflow.definition.revision,
            declaredWorkflowSha256: delivery.body.workflowSha256 ?? null,
            submittedOutputs:
              workflowDeliveryOutputs(delivery)
                ?.filter(([field]) =>
                  workflow.definition.outputs.some(
                    (output) => output.name === field,
                  ),
                )
                .map(([field, value]) => ({ field, value })) ?? null,
          }
        : null,
      quote: quote
        ? {
            requestId: quote.requestId,
            amountMinor: quote.body.amountMinor,
            currency: quote.body.currency,
            terms: quote.body.terms,
            approvalRequestId: quoteApproval?.requestId ?? null,
            approvedBy: quoteApproval?.actor ?? null,
          }
        : null,
      delivery: {
        requestId: delivery.requestId,
        filename: delivery.body.filename,
        sha256: delivery.body.sha256,
        size: delivery.body.size,
        deliveredAt: new Date(delivery.createdAt).toISOString(),
      },
      corrections: room.events.flatMap((event) => {
        if (event.kind !== "deliver") return [];
        const correction = deliveryCorrection(room, event);
        return correction
          ? [
              {
                requestId: correction.requestId,
                deliveryId: event.requestId,
                deliverySha256: event.body.sha256,
                requestedAt: new Date(correction.createdAt).toISOString(),
                changes: correction.body.text,
              },
            ]
          : [];
      }),
      acceptance: acceptance
        ? {
            requestId: acceptance.requestId,
            acceptedAt: new Date(acceptance.acceptedAt).toISOString(),
            organizationId: acceptance.organizationId,
            ownerWalletId: acceptance.ownerWalletId,
          }
        : null,
      reviewAuthorityRevoked: room.workflowReviewRevoked,
    },
    thisBrowserSession: {
      downloadedFileSha256Matched: fileVerified ? true : null,
      selectedFileSha256Matched: selectedFileMatched,
      criteriaMarkedReviewed: room.brief.criteria.flatMap((criterion, index) =>
        checkedCriteria.includes(index) ? [{ item: index + 1, criterion }] : [],
      ),
    },
    independentVerification: {
      delivery:
        "Hash the original delivery file and compare it with the recorded SHA-256.",
      dualProof: workflow
        ? "Check the separate Dual acceptance proof for issuance and readback."
        : "Dual issuance is outside this review summary.",
    },
  };
}
