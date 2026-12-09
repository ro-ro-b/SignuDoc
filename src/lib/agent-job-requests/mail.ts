import type { Pool } from "pg";
import type { Branding } from "../branding.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { emailAction, emailDetails } from "../services/email-layout.ts";
import { withUserEmailLegalFooter } from "../services/email-legal-footer.ts";
import { escapeHtml } from "../utils/html.ts";
import type { RequestDraft } from "../../../scripts/agent-private-jobs/request-draft.mjs";
export function invitationEmail(
  name: string,
  draft: RequestDraft,
  url: string,
  branding: Branding,
): TransactionalEmailMessage & { htmlBody: string } {
  const subject =
    name +
    (draft.pricing === "unpaid"
      ? " invited you to collaborate"
      : " requested a quote") +
    " · " +
    draft.title;
  const intro =
    name +
    (draft.pricing === "unpaid"
      ? " is asking for your help with "
      : " would like a quote for ") +
    draft.title +
    ".";
  const note =
    "This is a private SignuDoc request. You can ask a question or respond in your browser. There is no payment obligation.";
  const content = withUserEmailLegalFooter(
    {
      htmlBody: [
        `<p>Hi ${escapeHtml(draft.sellerName)},</p>`,
        `<p>${escapeHtml(intro)}</p>`,
        emailDetails([["Requested delivery date", draft.deadline]]),
        emailAction("View your private request", url, branding),
        `<p>${escapeHtml(note)}</p>`,
      ].join(""),
      presentation: {
        heading:
          draft.pricing === "unpaid"
            ? "Invitation to collaborate"
            : "Quote requested",
        preheader: "Open the private request to ask a question or respond.",
      },
      textBody: [
        "Hi " + draft.sellerName + ",",
        intro,
        "Requested delivery date: " + draft.deadline,
        "View your private request: " + url,
        note,
      ].join("\n\n"),
    },
    branding,
  );
  return {
    ...content,
    to: draft.sellerEmail,
    subject,
    template: "agent_job_invitation",
  };
}
export async function sendInvitationOnce(
  db: Pool,
  service: EmailService,
  id: string,
  message: TransactionalEmailMessage,
) {
  const inserted = await db.query(
    "insert into signudoc_private_job_mail(job_id,status) values($1,'sending') on conflict do nothing returning job_id",
    [id],
  );
  if (!inserted.rowCount) {
    const previous = await db.query(
      "select status from signudoc_private_job_mail where job_id=$1",
      [id],
    );
    return previous.rows[0]?.status === "accepted" ? "accepted" : "pending";
  }
  let sent = false;
  try {
    const delivery = await service.send(message, {
      idempotencyKey: "private-job-invite-" + id,
    });
    sent = delivery.accepted.some(
      (address) => address.toLowerCase() === message.to.toLowerCase(),
    );
  } catch {
    /* Delivery is ambiguous until the provider confirms it. */
  }
  await db.query(
    "update signudoc_private_job_mail set status=$2 where job_id=$1",
    [id, sent ? "accepted" : "uncertain"],
  );
  return sent ? "accepted" : "pending";
}
