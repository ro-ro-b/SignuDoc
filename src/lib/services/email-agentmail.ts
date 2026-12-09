import { createHash } from "node:crypto";
import { extractEmailAddress } from "./email-addresses.ts";
import { readEnv, type EnvSource } from "../utils/env.ts";
import type { EmailAddresses } from "./email-addresses.ts";
import type {
  EmailDeliveryResult,
  EmailService,
  EmailSendOptions,
  TransactionalEmailMessage,
} from "./email.ts";

// EMAIL_DRIVER=agentmail: sends through one AgentMail inbox instead of
// Resend, for an install with no sending domain of its own. The inbox's own
// address (something@agentmail.to) is the sender, so nothing has to be added
// to anyone's DNS.
//
//   AGENTMAIL_API_KEY    a key for the project the inbox belongs to
//   AGENTMAIL_INBOX_ID   the inbox to send from
//
//   POST https://api.agentmail.to/v0/inboxes/{inbox id}/messages/send
//
// A message is posted exactly once. Nothing is retried here, because a
// request that failed on the way back may have been sent, and a second
// attempt would send a signer the same email twice. Anything other than a
// 2xx answer that names the message is an error the caller sees.

export const AGENTMAIL_ORIGIN = "https://api.agentmail.to";
const REQUEST_TIMEOUT_MS = 30_000;

export type AgentMailConfig = { apiKey: string; inboxId: string };

/** The inbox to send from, or null when either setting is missing. */
export function readAgentMailConfig(
  env: EnvSource = process.env,
): AgentMailConfig | null {
  const apiKey = readEnv(env, "AGENTMAIL_API_KEY");
  const inboxId = readEnv(env, "AGENTMAIL_INBOX_ID");

  return apiKey && inboxId ? { apiKey, inboxId } : null;
}

/** The address guests see the mail come from: the inbox itself. */
export function agentMailSenderAddress(
  env: EnvSource = process.env,
): string | null {
  const inboxId = readEnv(env, "AGENTMAIL_INBOX_ID");

  return inboxId && /^[^@\s]+@[^@\s]+$/.test(inboxId) ? inboxId : null;
}

function describeFailure(status: number, body: unknown): string {
  const detail =
    body && typeof body === "object"
      ? [
          (body as { message?: unknown }).message,
          (body as { error?: unknown }).error,
          (body as { name?: unknown }).name,
        ].find((value) => typeof value === "string" && value.length > 0)
      : null;

  return `AgentMail did not accept the message (HTTP ${String(status)}${
    typeof detail === "string" ? `: ${detail.slice(0, 200)}` : ""
  }).`;
}

export function createAgentMailEmailService({
  env = process.env,
  fetch: fetchImpl = globalThis.fetch,
  resolveAddresses,
}: {
  env?: EnvSource;
  fetch?: typeof fetch;
  resolveAddresses: () => Promise<EmailAddresses>;
}): EmailService {
  const config = readAgentMailConfig(env);
  const messagesUrl =
    config &&
    `${AGENTMAIL_ORIGIN}/v0/inboxes/${encodeURIComponent(config.inboxId)}/messages`;
  async function send(
    message: TransactionalEmailMessage,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult> {
    if (!config) {
      throw new Error(
        "Email is not set up: EMAIL_DRIVER=agentmail needs AGENTMAIL_API_KEY and AGENTMAIL_INBOX_ID.",
      );
    }

    const replyTo =
      message.replyTo ?? (await resolveAddresses()).supportAddress ?? null;
    options?.beforeSubmit?.();
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    let body: unknown = null;

    try {
      response = await fetchImpl(
        `${AGENTMAIL_ORIGIN}/v0/inboxes/${encodeURIComponent(config.inboxId)}/messages/send`,
        {
          body: JSON.stringify({
            to: [message.to],
            ...(options?.completionLabel
              ? { labels: [options.completionLabel] }
              : {}),
            subject: message.subject,
            text: message.textBody,
            ...(message.htmlBody ? { html: message.htmlBody } : {}),
            ...(replyTo ? { reply_to: replyTo } : {}),
            ...(message.attachments?.length
              ? {
                  attachments: message.attachments.map((attachment) => ({
                    content: Buffer.from(attachment.content).toString("base64"),
                    content_type: attachment.contentType,
                    filename: attachment.filename,
                  })),
                }
              : {}),
          }),
          cache: "no-store",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
          },
          method: "POST",
          redirect: "error",
          signal: controller.signal,
        },
      );
      body = await response.json().catch(() => null);
    } catch (error) {
      // No complete answer. The message may or may not have gone out, and
      // it is not sent again from here.
      throw new Error(
        `AgentMail could not be reached, or did not answer in time (${
          error instanceof Error ? error.name : "network error"
        }). The message was not sent again.`,
      );
    } finally {
      clearTimeout(deadline);
    }

    if (!response.ok) {
      throw new Error(describeFailure(response.status, body));
    }

    const messageId =
      body && typeof body === "object"
        ? (body as { message_id?: unknown }).message_id
        : null;

    if (typeof messageId !== "string" || messageId.length === 0) {
      throw new Error(
        "AgentMail answered without a message id, so the message is not counted as sent.",
      );
    }

    return { accepted: [message.to], messageId, rejected: [] };
  }

  return {
    send,
    ...(config && messagesUrl
      ? {
          completionLookup: {
            source:
              "agentmail:" +
              createHash("sha256").update(config.inboxId).digest("hex"),
            async find({ label, recipient, subject }) {
              const get = async (url: URL) => {
                const response = await fetchImpl(url, {
                  cache: "no-store",
                  headers: {
                    accept: "application/json",
                    authorization: `Bearer ${config.apiKey}`,
                  },
                  method: "GET",
                  redirect: "error",
                  signal: AbortSignal.timeout(5000),
                });
                return response.ok ? response.json() : null;
              };
              const listUrl = new URL(messagesUrl);
              listUrl.searchParams.set("labels", label);
              listUrl.searchParams.set("limit", "2");
              const list = await get(listUrl);
              if (
                !Array.isArray(list?.messages) ||
                list.messages.length !== 1 ||
                list.next_page_token
              )
                return null;
              const id = list.messages[0]?.message_id;
              if (
                typeof id !== "string" ||
                !id ||
                id.length > 998 ||
                /[\u0000-\u001f\u007f]/.test(id) ||
                id === "." ||
                id === ".."
              )
                return null;
              const message = await get(
                new URL(`${messagesUrl}/${encodeURIComponent(id)}`),
              );
              if (
                message?.message_id !== id ||
                message.inbox_id !== config.inboxId ||
                !Array.isArray(message.labels) ||
                !message.labels.includes(label) ||
                !message.labels.includes("sent") ||
                typeof message.from !== "string" ||
                extractEmailAddress(message.from) !==
                  config.inboxId.toLowerCase() ||
                !Array.isArray(message.to) ||
                message.to.length !== 1 ||
                typeof message.to[0] !== "string" ||
                extractEmailAddress(message.to[0]) !==
                  recipient.toLowerCase() ||
                message.cc?.length ||
                message.bcc?.length ||
                message.subject !== subject
              )
                return null;
              return id;
            },
          },
        }
      : {}),
    // One request per message, in order. The first failure stops the rest
    // and is reported: nothing is skipped silently and nothing is resent.
    async sendBatch(messages) {
      const results: EmailDeliveryResult[] = [];

      for (const message of messages) {
        results.push(await send(message));
      }

      return results;
    },
  };
}
