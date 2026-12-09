import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  makeSellerInvitation,
  joinSellerInvitation,
} from "../../../scripts/agent-brief-invites/tools.mjs";
import {
  makeEvent,
  verifyHistory,
  type BriefEvent,
} from "../../../scripts/agent-briefs/protocol.mjs";
import { createAgentBriefClient } from "../../../scripts/agent-briefs/client.mjs";
import { createQuoteClient } from "./quote.ts";
import { signEvent } from "./protocol.ts";
import type { DeviceGrant, DeviceStore } from "./device.ts";

function signedKey() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    card: {
      publicKey: pair.publicKey
        .export({ format: "pem", type: "spki" })
        .toString(),
    },
  };
}
function browserStore() {
  const records = new Map<string, DeviceGrant>();
  const store: DeviceStore = async (jobId, update) => {
    const before = structuredClone(records.get(jobId));
    const value = update ? update(before) : before;
    if (value && update) records.set(jobId, structuredClone(value));
    return structuredClone(value);
  };
  return store;
}
function fixture(pricing: "paid" | "unpaid" = "paid") {
  const jobId = randomUUID(),
    buyer = signedKey();
  const invites = [makeSellerInvitation(jobId), makeSellerInvitation(jobId, 1)];
  const brief = makeEvent(
    {
      jobId,
      type: "brief",
      previousHash: null,
      body: {
        title: "Museum labels",
        request: "Check two fictional labels.",
        deliverable: "One note.",
        acceptanceCriteria: ["Names both labels"],
        publicDemo: true,
        pricing,
        invitedSellerKeyHashes: invites.map((i) => i.invitationKeyHash),
      },
    },
    buyer.privateKeyPem,
  );
  const events = [brief];
  const writes: BriefEvent[] = [];
  const requests: string[] = [];
  let afterPost: ((event: BriefEvent) => void) | undefined,
    failNextGet = false;
  const request: typeof fetch = async (url, options) => {
    requests.push(String(url) + (options?.body ?? ""));
    if (options?.method === "POST") {
      const event = JSON.parse(String(options.body)).event as BriefEvent;
      writes.push(event);
      const existing = events.find((item) => item.hash === event.hash);
      if (existing) assert.deepEqual(event, existing);
      else if (event.previousHash !== events.at(-1)!.hash)
        return Response.json({}, { status: 409 });
      else {
        verifyHistory([...events, event]);
        events.push(event);
      }
      afterPost?.(event);
    } else if (failNextGet) {
      failNextGet = false;
      throw Error("Transport interrupted");
    }
    return Response.json({ job: verifyHistory(events) });
  };
  const local = browserStore();
  const client = () => createQuoteClient(local, request);
  const input = {
    jobId,
    expectedHash: brief.hash,
    amountMinor: pricing === "paid" ? 2850 : 0,
    currency: "AUD" as const,
    terms: "  Compare both labels — café.\nReturn a signed note.  ",
  };
  return {
    jobId,
    buyer,
    invites,
    events,
    writes,
    requests,
    local,
    request,
    client,
    input,
    onPost(callback?: (event: BriefEvent) => void) {
      afterPost = callback;
    },
    interruptRead() {
      failNextGet = true;
    },
  };
}

test("Web Crypto produces the exact Node event hash and Ed25519 signature for the reviewed bytes", async () => {
  const pair = generateKeyPairSync("ed25519");
  const jobId = randomUUID(),
    previousHash = "7".repeat(64);
  const body = {
    terms: "  First\nSecond — café  ",
    currency: "AUD",
    amountMinor: 123,
  };
  const pem = pair.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pair.privateKey.export({ type: "pkcs8", format: "der" }),
    "Ed25519",
    false,
    ["sign"],
  );
  assert.deepEqual(
    await signEvent(
      jobId,
      previousHash,
      "offer",
      body,
      pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      key,
    ),
    makeEvent({ jobId, previousHash, type: "offer", body }, pem),
  );
});

test("opening the buyer invitation stores only the local signer and its bound public grant; review is read-only", async () => {
  const s = fixture(),
    client = s.client(),
    code = s.invites[0].invitation;
  assert.equal((await client.quoteAccess(s.jobId)).canQuote, false);
  assert.equal(await s.local(s.jobId), undefined);
  await assert.rejects(
    client.submitReviewedQuote(s.input),
    /private seller invitation/,
  );
  await client.captureInvitation(s.jobId, code);
  const device = (await s.local(s.jobId))!;
  assert.equal(device.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("pkcs8", device.privateKey));
  const seed = code.split(".")[3];
  assert(!JSON.stringify(device).includes(seed));
  assert.deepEqual(await s.client().quoteAccess(s.jobId), {
    canQuote: true,
    sellerPublicKey: device.grant.sellerPublicKey,
  });
  await s.client().captureInvitation(s.jobId, code);
  await assert.rejects(
    client.captureInvitation(s.jobId, s.invites[1].invitation),
    /different seller invitation/,
  );
  assert.equal(s.writes.length, 0);
  assert(s.requests.every((value) => !value.includes(seed)));
});

test("an exact offer survives lost POST responses, reload and repeated confirmation", async () => {
  const s = fixture(),
    client = s.client();
  await client.captureInvitation(s.jobId, s.invites[0].invitation);
  s.onPost(() => {
    throw Error("Lost response after commit");
  });
  const result = await client.submitReviewedQuote(s.input);
  assert.deepEqual(
    s.events.map((e) => e.type),
    ["brief", "enroll_seller", "offer"],
  );
  assert.equal(verifyHistory(s.events).offers[0].eventHash, result.offerHash);
  assert.equal(s.events[2].body.terms, s.input.terms);
  assert.equal(s.events[2].body.amountMinor, s.input.amountMinor);
  assert.deepEqual(await s.client().submitReviewedQuote(s.input), result);
  const reopened = await s.client().quoteAccess(s.jobId);
  assert.deepEqual(reopened.submittedQuote, {
    offerHash: result.offerHash,
    amountMinor: 2850,
    currency: "AUD",
    terms: s.input.terms,
  });
  assert.equal(reopened.canQuote, false);
  await assert.rejects(
    s.client().submitReviewedQuote({ ...s.input, terms: "Different quote" }),
    /already signed/,
  );
  assert.equal(s.writes.length, 2);
  const buyerClient = { request: s.request, identity: s.buyer };
  const remote = createAgentBriefClient(buyerClient);
  const accepted = await remote.acceptOffer({
    jobId: s.jobId,
    previousHash: result.offerHash,
    offerHash: result.offerHash,
  });
  assert.equal(accepted.job.selectedSellerPublicKey, result.sellerPublicKey);
  assert.equal(
    (await s.client().quoteAccess(s.jobId)).submittedQuote?.offerHash,
    result.offerHash,
  );
});

test("a reload after enrollment resumes only the exact saved confirmation", async () => {
  const s = fixture();
  await s.client().captureInvitation(s.jobId, s.invites[0].invitation);
  s.onPost((e) => {
    if (e.type === "enroll_seller") s.interruptRead();
  });
  await assert.rejects(s.client().submitReviewedQuote(s.input), /unconfirmed/);
  assert.deepEqual(
    s.events.map((e) => e.type),
    ["brief", "enroll_seller"],
  );
  await assert.rejects(
    s.client().submitReviewedQuote({ ...s.input, amountMinor: 2851 }),
    /changed/,
  );
  await assert.rejects(
    s.client().submitReviewedQuote({ ...s.input, terms: s.input.terms.trim() }),
    /changed/,
  );
  assert.equal((await s.client().quoteAccess(s.jobId)).canQuote, true);
  const accepted = await s.client().submitReviewedQuote(s.input);
  assert.equal(s.events[2].hash, accepted.offerHash);
  assert.deepEqual(
    s.writes.map((e) => e.type),
    ["enroll_seller", "offer"],
  );
});

test("a lost offer readback is recovered by reopening without another write", async () => {
  const s = fixture("unpaid");
  await s.client().captureInvitation(s.jobId, s.invites[0].invitation);
  s.onPost((e) => {
    if (e.type === "offer") s.interruptRead();
  });
  await assert.rejects(s.client().submitReviewedQuote(s.input), /unconfirmed/);
  const reopened = await s.client().quoteAccess(s.jobId);
  assert.equal(reopened.submittedQuote?.amountMinor, 0);
  assert.equal(reopened.submittedQuote?.offerHash, s.events[2].hash);
  await s.client().submitReviewedQuote(s.input);
  assert.equal(s.writes.length, 2);
});

test("a changed revision or another claimant prevents a stale quote, including between enrollment and offer", async () => {
  const s = fixture(),
    client = s.client();
  await client.captureInvitation(s.jobId, s.invites[0].invitation);
  s.onPost((e) => {
    if (e.type === "enroll_seller") s.interruptRead();
  });
  await assert.rejects(client.submitReviewedQuote(s.input), /unconfirmed/);
  s.onPost();
  const sellerClient = { request: s.request, identity: signedKey() };
  const other = createAgentBriefClient(sellerClient);
  await joinSellerInvitation(other, s.invites[1].invitation);
  const priorWrites = s.writes.length;
  await assert.rejects(s.client().submitReviewedQuote(s.input), /changed/);
  assert.equal(s.writes.length, priorWrites);
  const fresh = createQuoteClient(browserStore(), s.request);
  await assert.rejects(
    fresh.captureInvitation(s.jobId, s.invites[0].invitation),
    /already claimed/,
  );
  assert.equal((await fresh.quoteAccess(s.jobId)).canQuote, false);
  assert.equal(s.writes.length, priorWrites);
});

test("a different job, secret, pricing, or unsigned response cannot authorize a write", async () => {
  const s = fixture(),
    client = s.client();
  await assert.rejects(
    client.captureInvitation(
      s.jobId,
      makeSellerInvitation(randomUUID()).invitation,
    ),
    /for this brief/,
  );
  await assert.rejects(
    client.captureInvitation(s.jobId, makeSellerInvitation(s.jobId).invitation),
    /does not match/,
  );
  assert.equal(await s.local(s.jobId), undefined);
  await client.captureInvitation(s.jobId, s.invites[0].invitation);
  await assert.rejects(
    client.submitReviewedQuote({ ...s.input, amountMinor: 0 }),
    /Review the AUD/,
  );
  await assert.rejects(
    client.submitReviewedQuote({ ...s.input, terms: " " }),
    /Review the AUD/,
  );
  await assert.rejects(
    client.submitReviewedQuote({ ...s.input, expectedHash: "9".repeat(64) }),
    /changed/,
  );
  const modified = structuredClone(s.events);
  modified[0].body.request = "A different request";
  const fake = createQuoteClient(s.local, async () =>
    Response.json({ job: { events: modified, status: "open" } }),
  );
  assert.equal((await fake.quoteAccess(s.jobId)).canQuote, false);
  await assert.rejects(
    fake.submitReviewedQuote(s.input),
    /could not be verified/,
  );
  assert.equal(s.writes.length, 0);
});

test("concurrent confirmed submissions produce a single seller and a single exact offer", async () => {
  const s = fixture();
  await Promise.all([
    s.client().captureInvitation(s.jobId, s.invites[0].invitation),
    s.client().captureInvitation(s.jobId, s.invites[0].invitation),
  ]);
  const [first, second] = await Promise.all([
    s.client().submitReviewedQuote(s.input),
    s.client().submitReviewedQuote(s.input),
  ]);
  assert.deepEqual(first, second);
  assert.equal(s.events.length, 3);
  assert.equal(verifyHistory(s.events).offers.length, 1);
});

test("a cached but unused invitation loses access if another seller claims it", async () => {
  const s = fixture();
  await s.client().captureInvitation(s.jobId, s.invites[0].invitation);
  const options = { request: s.request, identity: signedKey() };
  await joinSellerInvitation(
    createAgentBriefClient(options),
    s.invites[0].invitation,
  );
  const access = await s.client().quoteAccess(s.jobId);
  assert.equal(access.canQuote, false);
  assert.match(access.reason!, /already claimed/);
  await assert.rejects(
    s
      .client()
      .submitReviewedQuote({ ...s.input, expectedHash: s.events.at(-1)!.hash }),
    /already claimed/,
  );
  assert.equal(s.writes.length, 1);
});

test("a successful HTTP response by itself never confirms enrollment or sends an offer", async () => {
  const s = fixture(),
    attempted: string[] = [];
  const client = createQuoteClient(s.local, async (url, options) => {
    if (options?.method === "POST") {
      attempted.push(JSON.parse(String(options.body)).event.type);
      return Response.json({ ok: true });
    }
    return s.request(url, options);
  });
  await client.captureInvitation(s.jobId, s.invites[0].invitation);
  await assert.rejects(client.submitReviewedQuote(s.input), /has not appeared/);
  assert.deepEqual(attempted, ["enroll_seller"]);
  assert.equal(s.events.length, 1);
});
