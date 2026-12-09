import assert from "node:assert/strict";
import { test } from "node:test";

import { createEmailService, resolveEmailDriver } from "./email.ts";

// The AgentMail driver against a stand-in for its one endpoint. Nothing here
// reaches a network, and the key is a made-up string.

const ENV = {
  AGENTMAIL_API_KEY: "am_test_key_never_real",
  AGENTMAIL_INBOX_ID: "proof sender+1@agentmail.to",
  EMAIL_DRIVER: "agentmail",
};
const addresses = async () => ({
  senderAddress: "Proof <proof@agentmail.to>",
  supportAddress: "help@example.test",
});
const message = {
  htmlBody: "<p>Hello</p>",
  subject: "Sign this",
  template: "signing_invitation" as const,
  textBody: "Hello",
  to: "guest@example.test",
};

function standIn(answer: () => Response | Promise<Response>) {
  const calls: {
    body: Record<string, unknown>;
    init: RequestInit;
    url: string;
  }[] = [];
  const fetchImpl = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      init: init ?? {},
      url: String(url),
    });

    return answer();
  }) as typeof fetch;

  return {
    calls,
    service: (env: Record<string, string | undefined> = ENV) =>
      createEmailService({
        env,
        fetch: fetchImpl,
        resolveAddresses: addresses,
      }),
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });

test("EMAIL_DRIVER=agentmail is a driver of its own, and the others are as before", () => {
  assert.equal(resolveEmailDriver({ EMAIL_DRIVER: "agentmail" }), "agentmail");
  assert.equal(resolveEmailDriver({ EMAIL_DRIVER: "capture" }), "capture");
  assert.equal(resolveEmailDriver({}), "resend");
  assert.throws(
    () => resolveEmailDriver({ EMAIL_DRIVER: "smtp" }),
    /agentmail/,
  );
});

test("a message is posted once to the inbox, with the key as a bearer token and attachments in base64", async () => {
  const { calls, service } = standIn(() =>
    json(200, { message_id: "msg_123", thread_id: "thr_1" }),
  );
  const result = await service().send({
    ...message,
    attachments: [
      {
        content: new TextEncoder().encode("%PDF-1.7 signed"),
        contentType: "application/pdf",
        filename: "agreement - signed.pdf",
      },
    ],
  });

  assert.deepEqual(result, {
    accepted: ["guest@example.test"],
    messageId: "msg_123",
    rejected: [],
  });
  assert.equal(calls.length, 1);

  const [call] = calls;
  const headers = call!.init.headers as Record<string, string>;

  assert.equal(
    call!.url,
    "https://api.agentmail.to/v0/inboxes/proof%20sender%2B1%40agentmail.to/messages/send",
  );
  assert.equal(call!.init.method, "POST");
  assert.equal(call!.init.redirect, "error");
  assert.equal(headers.authorization, "Bearer am_test_key_never_real");
  assert.deepEqual(call!.body, {
    attachments: [
      {
        content: Buffer.from("%PDF-1.7 signed").toString("base64"),
        content_type: "application/pdf",
        filename: "agreement - signed.pdf",
      },
    ],
    html: "<p>Hello</p>",
    reply_to: "help@example.test",
    subject: "Sign this",
    text: "Hello",
    to: ["guest@example.test"],
  });
});

test("a refusal, an answer without a message id, and no answer are all errors, and nothing is sent twice", async () => {
  const refused = standIn(() => json(403, { message: "inbox not in project" }));

  await assert.rejects(refused.service().send(message), (error: Error) => {
    assert.match(error.message, /HTTP 403: inbox not in project/);
    assert.ok(!error.message.includes("am_test_key_never_real"));

    return true;
  });
  assert.equal(refused.calls.length, 1);

  const unnamed = standIn(() => json(200, { thread_id: "thr_1" }));

  await assert.rejects(unnamed.service().send(message), /without a message id/);
  assert.equal(unnamed.calls.length, 1);

  const silent = standIn(() => {
    throw new TypeError("fetch failed");
  });

  await assert.rejects(silent.service().send(message), /not sent again/);
  assert.equal(silent.calls.length, 1, "a POST is never retried");

  const busy = standIn(() => json(429, { message: "slow down" }));

  await assert.rejects(busy.service().send(message), /HTTP 429/);
  assert.equal(busy.calls.length, 1);
});

test("without the key or the inbox nothing is requested", async () => {
  for (const missing of ["AGENTMAIL_API_KEY", "AGENTMAIL_INBOX_ID"]) {
    const { calls, service } = standIn(() => json(200, { message_id: "m" }));

    await assert.rejects(
      service({ ...ENV, [missing]: undefined }).send(message),
      /AGENTMAIL_API_KEY and AGENTMAIL_INBOX_ID/,
    );
    assert.equal(calls.length, 0);
  }
});

test("a batch goes out one by one and stops at the first failure", async () => {
  let count = 0;
  const { calls, service } = standIn(() => {
    count += 1;

    return count === 2
      ? json(500, { error: "boom" })
      : json(200, { message_id: `msg_${String(count)}` });
  });

  await assert.rejects(
    service().sendBatch([message, message, message]),
    /HTTP 500: boom/,
  );
  assert.equal(calls.length, 2);
});
