import { sha256, uuid } from "../private-agent-room/protocol.ts";
import type { PrivateJobProgress } from "../private-agent-room/store.ts";
import type { ProgressRecord, ProgressRef, ProgressStep } from "./types.ts";

type Stage = Pick<ProgressRecord, "stage" | "next"> & {
  step?: Pick<ProgressStep, "title" | "state" | "description">;
};

function jobStage(job: PrivateJobProgress, published: boolean): Stage {
  if (job.reviewRevoked) return { stage: "Review revoked", next: null };
  switch (job.status) {
    case "requested":
      if (!job.reviewerConnected)
        return {
          stage: "Awaiting reviewer",
          next: { who: "others", label: "Reviewer claims the invitation" },
          step: {
            title: "Awaiting reviewer",
            state: "current",
            description: "The invitation is ready for the reviewer to claim.",
          },
        };
      return {
        stage: "In review",
        next: {
          who: "others",
          label: job.workflow
            ? "Reviewer submits findings"
            : "Reviewer submits a quote",
        },
        step: {
          title: "In review",
          state: "current",
          description: job.workflow
            ? "The reviewer can submit the signed review."
            : "The reviewer can submit a quote for the request.",
        },
      };
    case "quoted":
      return {
        stage: "Awaiting buyer",
        next: { who: "workspace", label: "Review the current quote" },
        step: {
          title: "Review the quote",
          state: "current",
          description:
            "The buyer can review and approve the current quote in the private room.",
        },
      };
    case "working":
      return {
        stage: "In review",
        next: { who: "others", label: "Reviewer submits the delivery" },
        step: {
          title: "Work underway",
          state: "current",
          description:
            "The reviewer can submit the work for the approved quote.",
        },
      };
    case "delivered":
      return {
        stage: "Awaiting buyer",
        next: { who: "workspace", label: "Review the current delivery" },
        step: {
          title: "Review the delivery",
          state: "current",
          description:
            "The buyer can decide on the current delivery in the private room.",
        },
      };
    case "correction_requested":
      return {
        stage: "Correction requested",
        next: { who: "others", label: "Reviewer submits a corrected delivery" },
        step: {
          title: "Awaiting corrected delivery",
          state: "current",
          description:
            "The reviewer can submit a new signed delivery for the buyer to review.",
        },
      };
    case "accepted":
      if (!job.acceptanceId)
        return {
          stage: "Accepted",
          next: { who: "workspace", label: "Check the private acceptance" },
          step: {
            title: "Check the private acceptance",
            state: "attention",
            description:
              "Open the private room to check the buyer’s decision and exact delivery.",
          },
        };
      if (!job.workflow || published) return { stage: "Accepted", next: null };
      if (job.receiptStarted)
        return {
          stage: "Accepted",
          next: { who: "workspace", label: "Check the Dual receipt" },
          step: {
            title: "Dual receipt pending",
            state: "current",
            description:
              "SignuDoc has started recording the receipt. Dual confirmation is pending.",
          },
        };
      return {
        stage: "Accepted",
        next: null,
        step: {
          title: "Optional Dual receipt",
          state: "pending",
          description:
            "The buyer can record a separate Dual receipt in the private room.",
        },
      };
  }
}

const ref = (
  label: string,
  kind: ProgressRef["kind"],
  value: string,
): ProgressRef => ({ label, kind, value });

function deliveryRefs(id: string | null, digest: string | null): ProgressRef[] {
  const refs: ProgressRef[] = [];
  if (id && uuid.safeParse(id).success) refs.push(ref("Delivery ID", "id", id));
  if (digest && sha256.safeParse(digest).success)
    refs.push(ref("Delivery SHA-256", "hash", digest));
  return refs;
}

function jobEventStep(
  event: PrivateJobProgress["events"][number],
  corrected: boolean,
): ProgressStep {
  const id = event.id;
  const refs: ProgressRef[] = [];
  const step = { id, state: "complete" as const, refs };
  switch (event.kind) {
    case "open":
      return {
        ...step,
        title: "Reviewer connected",
        description: "The invited reviewer claimed the private job.",
      };
    case "quote":
      refs.push(ref("Quote ID", "id", id));
      return {
        ...step,
        title: "Quote submitted",
        description: "The reviewer submitted a quote in the private room.",
      };
    case "accept_quote":
      return {
        ...step,
        title: "Quote approved",
        description:
          event.actor === "policy"
            ? "An approved repeat-order policy accepted the quote."
            : "The buyer approved the quote.",
      };
    case "deliver":
      return {
        ...step,
        refs: deliveryRefs(id, event.sha256),
        title: corrected
          ? "Corrected delivery submitted"
          : "Delivery submitted",
        description:
          "The reviewer submitted a signed delivery for the buyer’s decision.",
      };
    case "request_correction":
      return {
        ...step,
        refs: deliveryRefs(event.deliveryId, event.sha256),
        title: "Correction requested",
        description: "The buyer requested a correction to this exact delivery.",
      };
    case "accept_delivery":
      return {
        ...step,
        refs: [
          ref("Acceptance ID", "id", id),
          ...deliveryRefs(event.deliveryId, event.sha256),
        ],
        title: "Accepted in the private room",
        description: "The buyer accepted this exact delivery.",
      };
    case "revoke_review_authority":
      return {
        ...step,
        title: "Review authority revoked",
        description: "The owner closed the reviewer’s authority for this job.",
        state: "attention",
      };
  }
}

export function projectJobProgress(job: PrivateJobProgress): ProgressRecord {
  const refs = [ref("Job ID", "id", job.jobId)];
  if (job.quoteId) refs.push(ref("Quote ID", "id", job.quoteId));

  const delivery =
    job.deliveryId &&
    job.deliverySha256 &&
    sha256.safeParse(job.deliverySha256).success
      ? { id: job.deliveryId, sha256: job.deliverySha256 }
      : undefined;
  if (delivery) refs.push(...deliveryRefs(delivery.id, delivery.sha256));
  const workflowSha256 =
    delivery &&
    job.workflowSha256 &&
    sha256.safeParse(job.workflowSha256).success
      ? job.workflowSha256
      : null;
  if (workflowSha256)
    refs.push(ref("Workflow SHA-256", "hash", workflowSha256));
  if (job.acceptanceId) refs.push(ref("Acceptance ID", "id", job.acceptanceId));

  const receipt: ProgressRef[] = [];
  let dualReceipt: ProgressRecord["dualReceipt"];
  const nativeId = /^[a-f0-9]{24}$/i;
  if (job.status === "accepted" && job.acceptanceId) {
    if (!job.workflow) {
      dualReceipt = "private";
    } else if (
      job.receiptObjectId &&
      nativeId.test(job.receiptObjectId) &&
      job.receiptActionId &&
      nativeId.test(job.receiptActionId)
    ) {
      dualReceipt = "published";
      receipt.push(
        ref("Receipt object", "object", job.receiptObjectId),
        ref("Mint action", "action", job.receiptActionId),
      );
      if (
        job.receiptFingerprint &&
        sha256.safeParse(job.receiptFingerprint).success
      )
        receipt.push(ref("Salted fingerprint", "hash", job.receiptFingerprint));
      refs.push(...receipt);
    } else {
      dualReceipt = job.receiptStarted ? "pending" : "available";
    }
  }

  const { stage, next, step } = jobStage(job, dualReceipt === "published");
  const steps: ProgressStep[] = [
    {
      id: "requested",
      title: "Private job requested",
      description: "The workspace created the private job.",
      state: "complete",
      refs: [],
    },
  ];
  let correctionRequested = false;
  for (const event of job.events) {
    steps.push(jobEventStep(event, correctionRequested));
    if (event.kind === "request_correction") correctionRequested = true;
  }
  if (step) steps.push({ id: "next", ...step, refs: [] });
  if (receipt.length)
    steps.push({
      id: "receipt",
      title: "Dual receipt published",
      state: "complete",
      description: "Dual confirmed the published acceptance receipt.",
      refs: receipt,
    });

  return {
    id: job.jobId,
    kind: "job",
    title: job.title,
    stage,
    next,
    href: `/agent-jobs/${job.jobId}`,
    ...(delivery ? { delivery } : {}),
    ...(dualReceipt ? { dualReceipt } : {}),
    refs,
    steps,
    agreementHashes: [],
  };
}
