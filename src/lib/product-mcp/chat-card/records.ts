import { verifyIssuedDocumentDigest } from "../../../../public/verify/statement/engine.mjs";
import {
  tenantAgreementList,
  tenantAgreementView,
} from "../../dual-tenant/view.ts";
import { statusLabels } from "../../private-agent-room/protocol.ts";
import {
  acceptedDelivery,
  latestDelivery,
  roomNextStep,
} from "../../private-agent-room/review.ts";
import {
  listPrivateJobActivity,
  readPrivateJob,
  verifyBuyerDelivery,
} from "../../private-agent-room/store.ts";
import type { SignuDocApp } from "../../signudoc-app.ts";
import type { WorkspaceAuthorize } from "../types.ts";
import {
  agreementReview,
  jobDecision,
  jobQueue,
  type CardPrompt,
} from "./actions.ts";

export type RecordCard = {
  app: SignuDocApp;
  workspace: string;
  title: string;
  subtitle?: string;
  status?: string;
  facts: { label: string; value: string; previous?: string }[];
  notice?: string;
  links: { label: string; url: string }[];
  prompts?: CardPrompt[];
};

function label(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
}
function link(origin: string, path: string, label: string) {
  return { label, url: new URL(path, origin).href };
}

export async function issuedCard(
  origin: string,
  reference?: string,
  sha256?: string,
): Promise<RecordCard> {
  const verifier = new URL("/verify/statement/index.html", origin);
  if (reference) verifier.searchParams.set("reference", reference);
  const card: RecordCard = {
    app: "issuance",
    workspace: "Public verification",
    title: reference || "Verify an issued file",
    subtitle:
      "Check the exact file against its signed issuance record on Dual Sandbox.",
    facts: [],
    links: [{ label: "Verify file", url: verifier.href }],
  };
  if (!reference || !sha256) {
    return {
      ...card,
      status: "Awaiting file",
      notice:
        "Open the verifier and choose the original PDF, PNG or JPEG. The file stays on your device.",
    };
  }
  const verdict = await verifyIssuedDocumentDigest(
    reference,
    sha256.toLowerCase(),
    fetch,
    { receiptOrigin: origin },
  );
  const statuses: Record<string, string> = {
    verified: "File matches",
    changed: "Different file",
    unknown: "No matching issuance found",
    unavailable: "Verification unavailable",
  };
  const identity = verdict.issuerIdentity;
  return {
    ...card,
    status: statuses[verdict.status] ?? "Verification unavailable",
    facts: [
      ...(verdict.status === "verified" && "documentType" in verdict && typeof verdict.documentType === "string"
        ? [{ label: "Issued as", value: label(verdict.documentType.replaceAll("-", " ")) }]
        : []),
      {
        label: "File fingerprint",
        value: statuses[verdict.status] ?? "Unable to check",
      },
      {
        label: "Issuer identity",
        value: [identity.name, label(identity.status)]
          .filter(Boolean)
          .join(" · "),
      },
      { label: "Document status", value: label(verdict.documentStatus.status) },
    ],
  };
}

export async function agreementCard(
  authorize: WorkspaceAuthorize,
  origin: string,
  agreementId?: string,
): Promise<RecordCard> {
  const { context, presence } = await authorize("workspace:read");
  const { id, organizationName: workspace } = presence.workspace;
  if (!agreementId) {
    const agreements = await tenantAgreementList(
      context.database,
      id,
      context.now(),
    );
    return {
      app: "agreements",
      workspace,
      title: "Recent agreements",
      facts: agreements.slice(0, 6).map((a) => ({
        label: a.title,
        value: a.expired ? "Expired" : label(a.status),
      })),
      notice: agreements.length
        ? undefined
        : "This workspace has no agreements yet.",
      links: [link(origin, "/workspace/agreements", "Open agreements")],
    };
  }
  const view = await tenantAgreementView(
    context.database,
    id,
    agreementId,
    context.now(),
    { role: "owner", walletId: presence.session.row.walletId },
  );
  const review = agreementReview(view);
  return {
    app: "agreements",
    workspace,
    title: view.envelope.title,
    subtitle: view.record?.businessRef,
    status: view.envelope.expired ? "Expired" : label(view.envelope.status),
    ...review,
    notice: view.next.detail,
    links: [
      link(origin, "/workspace/agreements/" + agreementId, "Open agreement"),
    ],
  };
}

export async function jobCard(
  authorize: WorkspaceAuthorize,
  origin: string,
  jobId?: string,
): Promise<RecordCard> {
  const { context, presence } = await authorize("workspace:read");
  const { id, organizationName: workspace } = presence.workspace;
  if (!jobId) {
    const jobs = await listPrivateJobActivity(context, id);
    return {
      app: "agents",
      workspace,
      title: "Private job decisions",
      ...jobQueue(jobs, context.now()),
      links: [link(origin, "/workspace/agent-jobs", "Open private jobs")],
    };
  }
  const room = await readPrivateJob(context, id, jobId);
  const next = roomNextStep(room);
  const delivery =
    room.status === "delivered" && !room.workflowReviewRevoked
      ? latestDelivery(room)
      : null;
  const evidence =
    delivery?.actor === "seller" && delivery.sellerProof
      ? await verifyBuyerDelivery(context, id, jobId, delivery.requestId).catch(
          () => null,
        )
      : null;
  const decision = jobDecision(room, evidence);
  const receipt = acceptedDelivery(room) ? room.receipt : null;
  const links = [
    link(
      origin,
      "/agent-jobs/" + jobId + (next.target ? "#" + next.target : ""),
      next.action ?? "Open job",
    ),
  ];
  if (receipt) {
    const base =
      "/api/private-agent-jobs/" +
      jobId +
      "?accepted=" +
      receipt.delivery.requestId +
      "&download=";
    links.unshift(
      link(origin, base + "file", "Open file"),
      link(origin, base + "receipt", "Download receipt"),
    );
  }
  return {
    app: "agents",
    workspace,
    title: room.brief.title,
    status: statusLabels[room.status],
    prompts: decision.prompts,
    notice: decision.notice ?? next.description,
    facts: receipt
      ? [
          { label: "Accepted file", value: receipt.delivery.filename },
          { label: "Accepted by", value: receipt.acceptance.workspaceName },
        ]
      : [
          ...decision.facts,
          { label: "Requested work", value: room.brief.deliverable },
          { label: "Due", value: room.brief.deadline },
        ],
    links,
  };
}
