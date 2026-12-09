import { formatMinor } from "../managed-provider/operations/money.ts";
import type { JobEvent, JobRoom } from "./protocol.ts";
import { acceptedDelivery } from "./review.ts";

export type JobHistoryEntry = {
  id: string;
  at: number | null;
  actor: string;
  title: string;
  detail?: string;
  detailLabel?: string;
  replyTo?: string;
  delivery?: JobEvent;
  acceptedFile?: boolean;
};

export function acceptedJobHistory(room: JobRoom): JobHistoryEntry[] {
  const accepted = acceptedDelivery(room);
  const questions = new Map<string, string>();
  const entries: JobHistoryEntry[] = [
    {
      id: "request",
      at: room.createdAt ?? null,
      actor: room.brief.requesterName || room.workspaceName,
      title: "Job requested",
    },
  ];
  let revisions = 0;
  // Version is the order recorded by the room. Automatic approvals can share
  // the timestamp of the quote that triggered them.
  for (const event of room.events) {
    const { body, requestId } = event;
    const actor =
      event.actor === "seller"
        ? room.brief.sellerName
        : event.actor === "policy"
          ? "Workspace approval rule"
          : room.workspaceName;
    const row = { id: requestId, at: event.createdAt, actor };
    switch (event.kind) {
      case "open":
        entries.push({ ...row, title: "Reviewer joined" });
        break;
      case "quote": {
        const amount = body.amountMinor;
        const title =
          amount === 0
            ? "Unpaid review proposed"
            : typeof amount === "number" &&
                Number.isSafeInteger(amount) &&
                body.currency === "AUD"
              ? "Review fee proposed · " + formatMinor(amount, "AUD")
              : "Review quote submitted";
        entries.push({
          ...row,
          title,
          detail: String(body.terms ?? ""),
          detailLabel: "Quote terms",
        });
        break;
      }
      case "accept_quote":
        entries.push({ ...row, title: "Review quote approved" });
        break;
      case "ask": {
        const question = String(body.text ?? "");
        questions.set(requestId, question);
        entries.push({ ...row, title: "Question asked", detail: question });
        break;
      }
      case "answer":
        entries.push({
          ...row,
          title: "Question answered",
          detail: String(body.text ?? ""),
          replyTo: questions.get(String(body.questionId)),
        });
        break;
      case "deliver":
        revisions++;
        entries.push({
          ...row,
          title:
            revisions === 1
              ? "File submitted"
              : "Revised file submitted · Version " + revisions,
          delivery: accepted ? event : undefined,
          detail: accepted ? undefined : String(body.filename ?? ""),
          acceptedFile: accepted?.requestId === requestId,
        });
        break;
      case "request_correction":
        entries.push({
          ...row,
          title: "Changes requested",
          detail: String(body.text ?? ""),
        });
        break;
      case "accept_delivery": {
        const matched =
          !!accepted &&
          room.receipt?.acceptance.requestId === requestId &&
          accepted.requestId === body.deliveryId &&
          accepted.body.sha256 === body.sha256 &&
          event.actor === "buyer";
        entries.push({
          ...row,
          actor:
            typeof body.workspaceName === "string" ? body.workspaceName : actor,
          title: "Delivery accepted",
          acceptedFile: matched,
        });
        break;
      }
      case "revoke_review_authority":
        entries.push({
          ...row,
          title: "Review authority revoked",
          detail: typeof body.text === "string" ? body.text : undefined,
        });
        break;
      case "read":
      case "read_file":
        break;
    }
  }
  return entries;
}
