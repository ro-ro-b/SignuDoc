import assert from "node:assert/strict";
import { randomBytes, verify } from "node:crypto";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import type { RequestOptions } from "node:https";
import { EventEmitter } from "node:events";
import {
  parseDestinations,
  signedText,
  subscriptionKey,
  webhookTransport,
} from "./transport.ts";

const target = {
  id: "records",
  label: "Records",
  url: "https://records.example/completions",
  ipv4: "93.184.215.14",
};
test("registry accepts only canonical, named, public HTTPS targets", () => {
  assert.deepEqual(parseDestinations(JSON.stringify([target])), [target]);
  for (const change of [
    { url: "http://records.example/results" },
    { url: "https://records.example:8443/results" },
    { url: "https://records.example/results?token=fake" },
    { url: "https://records.example/results#other" },
    { url: "https://127.0.0.1/results" },
    { ipv4: "127.0.0.1" },
    { ipv4: "192.168.0.4" },
    { ipv4: "169.254.0.1" },
    { ipv4: "::1" },
  ])
    assert.throws(() =>
      parseDestinations(JSON.stringify([{ ...target, ...change }])),
    );
  assert.throws(() => parseDestinations(JSON.stringify([target, target])));
});
test("pinned TLS uses the registered host identity and returns a redirect without following it", async () => {
  const captured: RequestOptions[] = [];
  const send = webhookTransport((options, onResponse) => {
    captured.push(options);
    const res = new IncomingMessage(new Socket());
    res.statusCode = 302;
    res.headers.location = "https://other.example/completions";
    const stream = Object.assign(new EventEmitter(), {
      end(body: string) {
        assert.equal(body, "{}");
        onResponse(res);
      },
    });
    return stream;
  });
  assert.equal(
    await send(target, "{}", { "signudoc-signature": "fixture" }),
    302,
  );
  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.protocol, "https:");
  assert.equal(req.hostname, target.ipv4);
  assert.equal(req.servername, "records.example");
  assert.equal(req.rejectUnauthorized, true);
  assert.equal(req.agent, false);
  assert.equal(req.method, "POST");
  assert.equal(req.path, "/completions");
  assert.ok(req.signal);
  assert.ok(req.checkServerIdentity);
  await assert.rejects(send({ ...target, ipv4: "127.0.0.1" }, "{}", {}));
  assert.equal(captured.length, 1);
});
test("public verification binds the raw bytes, event, subscription and timestamp to separate workspace keys", () => {
  const master = { key: randomBytes(32), keyId: "test" };
  const key = subscriptionKey(master, "workspace-a", "subscription-a"),
    other = subscriptionKey(master, "workspace-b", "subscription-a");
  assert.notEqual(other.publicKey, key.publicKey);
  assert.notEqual(
    subscriptionKey(master, "workspace-a", "subscription-b").publicKey,
    key.publicKey,
  );
  const text = signedText("subscription-a", "event", "123", "{}"),
    sig = Buffer.from(key.sign(text), "base64url");
  assert.equal(verify(null, Buffer.from(text), key.publicKey, sig), true);
  for (const changed of [
    signedText("subscription-b", "event", "123", "{}"),
    signedText("subscription-a", "other", "123", "{}"),
    signedText("subscription-a", "event", "124", "{}"),
    signedText("subscription-a", "event", "123", "{ }"),
  ])
    assert.equal(verify(null, Buffer.from(changed), key.publicKey, sig), false);
  assert.equal(verify(null, Buffer.from(text), other.publicKey, sig), false);
});
