import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

import type { Handoff } from "./transport.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** A loopback receiver with its own copy of the published signature protocol. */
export async function openTestReceiver(
  subscription: string,
  publicKey: string,
  onEvent: (body: string, id: string, key: string) => number,
) {
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      const header = (name: string) => String(request.headers[name]);
      const id = header("signudoc-event-id");
      const timestamp = header("signudoc-timestamp");
      const signature = header("signudoc-signature");
      assert.equal(header("signudoc-subscription-id"), subscription);
      assert.match(timestamp, /^\d{10}$/);
      assert.match(signature, /^v1=[\w-]{86}$/);
      const message = [
        "signudoc.webhook.v1",
        subscription,
        id,
        timestamp,
        body,
      ].join("\n");
      assert.ok(
        verify(
          null,
          Buffer.from(message),
          publicKey,
          Buffer.from(signature.slice(3), "base64url"),
        ),
      );
      const packet = JSON.parse(body);
      assert.equal(packet.type, "signudoc.agreement.completed.v1");
      assert.equal(packet.id, id);
      assert.equal(
        id,
        "evt_" +
          sha(
            JSON.stringify([
              "agreement.completed.v1",
              packet.data.organization_id,
              packet.data.object_id,
              packet.data.completion_action_id,
            ]),
          ),
      );
      const key = header("idempotency-key");
      assert.equal(key, sha(JSON.stringify([subscription, id])));
      response.writeHead(onEvent(body, id, key)).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send: Handoff = async (_destination, body, headers) => {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/completion`,
      {
        method: "POST",
        headers,
        body,
      },
    );
    return response.status;
  };
  return {
    send,
    close: () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      return closed;
    },
  };
}
