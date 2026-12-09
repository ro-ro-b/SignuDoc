import type { TenantAgreementView } from "../../dual-tenant/view.ts";
import {
  privateJobProtocol,
  quoteBody,
  sha256,
  uuid,
  type JobRoom,
} from "../../private-agent-room/protocol.ts";
import { latestDelivery } from "../../private-agent-room/review.ts";
import type { verifyBuyerDelivery } from "../../private-agent-room/store.ts";
import { validSellerSignature } from "../../private-agent-room/verify-delivery.ts";
import {
  agentWorkQueue,
  displayDeadline,
  type AgentJob,
} from "../../private-agent-room/work-queue.ts";

export type CardPrompt = { label: string; text: string };

export function agreementReview(view: TenantAgreementView) {
  const { envelope, guests, next, approval } = view;
  const agreementId = uuid.safeParse(envelope.id);
  const groups = envelope.routing.startsWith("mixed:")
    ? envelope.routing.slice(6).split(",")
    : null;
  const routing = groups
    ? "In groups"
    : envelope.routing === "parallel"
      ? "Any order"
      : "In order";
  const facts = [
    { label: "Signing order", value: routing },
    ...[...guests]
      .sort((a, b) => a.position - b.position)
      .map((guest) => {
        const group = groups?.[guest.position - 1];
        const position = group
          ? `Group ${group} · `
          : envelope.routing === "ordered"
            ? `${guest.position}. `
            : "";
        const name = guest.name || `Signer ${guest.position}`;
        const status =
          guest.status.charAt(0).toUpperCase() +
          guest.status.slice(1).replaceAll("_", " ");
        const field =
          guest.hasSignatureField === false ? " · Signature field missing" : "";
        return {
          label: position + name,
          value: (status || "Status unavailable") + field,
        };
      }),
  ];
  const prompts: CardPrompt[] = [];
  if (agreementId.success) {
    const target = `Sandbox agreement ${agreementId.data}`;
    if (
      envelope.status === "draft" &&
      !envelope.expired &&
      (next.step === "record" || next.step === "send") &&
      approval?.state !== "rejected"
    ) {
      prompts.push({
        label: "Review before sending",
        text: `Read ${target} again. Show me the current draft or recorded version, the signer names and addresses, signing order, any missing signature fields and approval requirements. Explain the next step and who would be invited. Ask for my separate confirmation before recording or sending anything.`,
      });
    }
    prompts.push({
      label: "Refresh signing status",
      text: `Refresh the signer progress and next step for ${target} using a read-only lookup.`,
    });
  }
  return { facts, prompts };
}

export function jobQueue(jobs: readonly AgentJob[], now: number) {
  const queue = agentWorkQueue(jobs, now);
  const rows = [...queue.decisions, ...queue.waiting].slice(0, 5);
  const facts = rows.map(({ job, presentation, due }, index) => ({
    label: `${index + 1}. ${job.title}`,
    value: [
      presentation.label,
      due && job.deadline
        ? `${due.label} · ${displayDeadline(job.deadline)}`
        : null,
    ]
      .filter(Boolean)
      .join(" · "),
  }));
  const prompts = rows.flatMap(({ job, presentation }, index): CardPrompt[] => {
    if (
      presentation.group !== "attention" ||
      index >= 3 ||
      !uuid.safeParse(job.jobId).success
    )
      return [];
    return [
      {
        label: `Review job ${index + 1}`,
        text: `Open private Sandbox job ${job.jobId} and show the current decision and evidence using a read-only lookup.`,
      },
    ];
  });
  const notice =
    jobs.length === 0
      ? "This workspace has no private jobs yet."
      : queue.open.length === 0
        ? "No open jobs need a decision. Open your workspace for accepted and stopped jobs."
        : `${queue.decisions.length} need your action · ${queue.waiting.length} waiting · ${queue.pastDue} past due. Open your workspace for the full queue.`;
  return { facts, prompts, notice };
}

type DeliveryEvidence = Awaited<ReturnType<typeof verifyBuyerDelivery>>;

export function jobDecision(room: JobRoom, evidence: DeliveryEvidence | null) {
  const facts: { label: string; value: string }[] = [];
  const prompts: CardPrompt[] = [];
  let notice: string | undefined;
  if (!uuid.safeParse(room.jobId).success) return { facts, prompts, notice };
  const target = `private Sandbox job ${room.jobId}`;
  if (room.role === "buyer" && !room.workflowReviewRevoked) {
    if (room.status === "quoted") {
      const event = room.events.find(
        (item) =>
          item.kind === "quote" &&
          item.actor === "seller" &&
          item.requestId === room.latestQuoteId,
      );
      const quote = quoteBody.safeParse(event?.body);
      if (
        room.sellerConnected &&
        quote.success &&
        event?.sellerProof &&
        uuid.safeParse(event.requestId).success &&
        event.version <= room.version &&
        event.sellerProof.expectedVersion === event.version - 1 &&
        validSellerSignature({
          ...event.sellerProof,
          protocol: privateJobProtocol,
          jobId: room.jobId,
          operation: "quote",
          requestId: event.requestId,
          body: quote.data,
        })
      ) {
        const price = new Intl.NumberFormat("en-AU", {
          style: "currency",
          currency: quote.data.currency,
          currencyDisplay: "code",
        }).format(quote.data.amountMinor / 100);
        facts.push({ label: "Seller’s quote", value: price });
        notice = "Review the seller’s price and terms before authorizing work.";
        prompts.push({
          label: "Review quote",
          text: `Read ${target} again. Compare current quote ${event.requestId} and room version ${room.version} with this card. If either changed, show the latest quote for a fresh review. Show the seller’s price and terms and ask me to confirm that exact quote before accepting or authorizing any work.`,
        });
      } else {
        notice =
          "The current signed quote could not be confirmed. Open the job to check its quote and activity.";
      }
    }
    if (room.status === "delivered") {
      const delivery = latestDelivery(room);
      if (
        delivery?.actor === "seller" &&
        evidence &&
        evidence.jobId === room.jobId &&
        uuid.safeParse(evidence.deliveryId).success &&
        evidence.deliveryId === delivery.requestId &&
        sha256.safeParse(evidence.sha256).success &&
        evidence.sha256 === delivery.body.sha256 &&
        evidence.filename === delivery.body.filename &&
        evidence.size === delivery.body.size &&
        evidence.sellerSignature === "verified" &&
        evidence.roomVersion === room.version &&
        evidence.eventVersion === delivery.version
      ) {
        facts.push(
          { label: "Delivered file", value: evidence.filename },
          {
            label: "File evidence",
            value: "Stored file and seller signature verified",
          },
        );
        notice =
          "Review the file against the job’s acceptance criteria before deciding.";
        const reread = `Read ${target} again and verify delivery ${evidence.deliveryId} with SHA-256 ${evidence.sha256} at room version ${room.version}. If the delivery or version changed, show the latest evidence for a fresh review.`;
        prompts.push(
          {
            label: "Review for acceptance",
            text: `${reread} Show the verified filename and fingerprint and the job’s acceptance criteria. Link me to the private delivery so I can review it there. Ask me to confirm acceptance of this exact file after I review it.`,
          },
          {
            label: "Prepare a correction request",
            text: `${reread} Ask what needs to change. Draft the correction for my review and ask for my separate confirmation before sending it.`,
          },
        );
      } else {
        notice =
          "The current file and signature could not be confirmed. Open the delivery review to check the evidence before deciding.";
      }
    }
  }
  prompts.push({
    label: "Refresh job",
    text: `Refresh the status and next step for ${target} using a read-only lookup.`,
  });
  return { facts, prompts, notice };
}
