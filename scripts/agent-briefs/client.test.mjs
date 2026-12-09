import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentBriefClient, loadAgentIdentity } from "./client.mjs";
import { makeEvent } from "./protocol.mjs";

const jobId = "a19d6294-1e0d-405f-91db-6fd597ce386a";
const sellerPublicKey = generateKeyPairSync("ed25519")
  .publicKey.export({ type: "spki", format: "pem" })
  .toString();

function fakeService({ losePost = false } = {}) {
  const events = [];
  let writes = 0;
  return {
    get writes() {
      return writes;
    },
    events,
    async request(url, options = {}) {
      if (options.method === "POST") {
        writes += 1;
        const event = JSON.parse(options.body).event;
        if (!events.some((item) => item.hash === event.hash))
          events.push(event);
        if (losePost) throw new Error("lost response");
        return { ok: true, json: async () => ({ job: { events } }) };
      }
      assert.match(url, /\?id=/);
      return { ok: true, json: async () => ({ job: { events } }) };
    },
  };
}

test("creates a private local identity and reconciles a lost public brief POST", async () => {
  const root = await mkdtemp(join(tmpdir(), "signudoc-briefs-"));
  try {
    const identity = await loadAgentIdentity({
      path: join(root, "identity.json"),
    });
    const service = fakeService({ losePost: true });
    const client = createAgentBriefClient({
      request: service.request.bind(service),
      identity,
    });
    const receipt = await client.createBrief({
      jobId,
      title: "Fictional public brief",
      request: "Prepare a fictional sample.",
      deliverable: "A fictional PDF",
      acceptanceCriteria: ["No real parties"],
      pricing: "paid",
      sellerPublicKey,
      publicDemo: true,
      fictionalDemo: true,
    });
    assert.equal(receipt.recovered, true);
    assert.equal(receipt.job.status, "open");
    assert.equal((await client.agentCard()).agentId, identity.card.agentId);
    assert.equal(service.writes, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replays an already accepted action without a second POST", async () => {
  const root = await mkdtemp(join(tmpdir(), "signudoc-briefs-"));
  try {
    const identity = await loadAgentIdentity({
      path: join(root, "identity.json"),
    });
    const service = fakeService();
    const client = createAgentBriefClient({
      request: service.request.bind(service),
      identity,
    });
    const sellerKey = generateKeyPairSync("ed25519");
    const sellerPrivate = sellerKey.privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const sellerPublic = sellerKey.publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const signedBrief = makeEvent(
      {
        jobId,
        type: "brief",
        previousHash: null,
        body: {
          title: "Fictional brief",
          request: "Request",
          deliverable: "Result",
          acceptanceCriteria: ["Check"],
          pricing: "paid",
          sellerPublicKey: sellerPublic,
          publicDemo: true,
        },
      },
      identity.privateKeyPem,
    );
    const offer = makeEvent(
      {
        jobId,
        type: "offer",
        previousHash: signedBrief.hash,
        body: { amountMinor: 100, currency: "AUD", terms: "Fictional offer." },
      },
      sellerPrivate,
    );
    service.events.push(signedBrief, offer);
    const first = await client.acceptOffer({
      jobId,
      previousHash: offer.hash,
      offerHash: offer.hash,
    });
    assert.equal(first.job.status, "accepted");
    const writes = service.writes;
    const replay = await client.acceptOffer({
      jobId,
      previousHash: offer.hash,
      offerHash: offer.hash,
    });
    assert.equal(replay.replayed, true);
    assert.equal(service.writes, writes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a verified history returned under the wrong requested job", async () => {
  const root = await mkdtemp(join(tmpdir(), "signudoc-briefs-"));
  try {
    const identity = await loadAgentIdentity({
      path: join(root, "identity.json"),
    });
    const otherJob = "c1f9ed50-2b0e-4c91-9e9a-54b4b38f2fa1";
    const event = makeEvent(
      {
        jobId: otherJob,
        type: "brief",
        previousHash: null,
        body: {
          title: "Fictional",
          request: "Request",
          deliverable: "Result",
          acceptanceCriteria: ["Check"],
          pricing: "unpaid",
          sellerPublicKey,
          publicDemo: true,
        },
      },
      identity.privateKeyPem,
    );
    const client = createAgentBriefClient({
      identity,
      request: async () => ({
        ok: true,
        json: async () => ({ job: { events: [event] } }),
      }),
    });
    await assert.rejects(() => client.publicStatus(jobId), /requested job/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("racing identity initializers adopt one complete key and reject mismatched stored keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "signudoc-briefs-"));
  const path = join(root, "identity.json");
  try {
    const identities = await Promise.all(
      Array.from({ length: 8 }, () => loadAgentIdentity({ path })),
    );
    assert.equal(
      new Set(identities.map((identity) => identity.card.publicKey)).size,
      1,
    );
    const stored = JSON.parse(await readFile(path, "utf8"));
    stored.publicKeyPem = sellerPublicKey;
    await writeFile(path, JSON.stringify(stored), { mode: 0o600 });
    await assert.rejects(
      () => loadAgentIdentity({ path }),
      /key pair does not match/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a stale mutation before posting", async () => {
  const root = await mkdtemp(join(tmpdir(), "signudoc-briefs-"));
  try {
    const identity = await loadAgentIdentity({
      path: join(root, "identity.json"),
    });
    const service = fakeService();
    const client = createAgentBriefClient({
      request: service.request.bind(service),
      identity,
    });
    await client.createBrief({
      jobId,
      title: "Fictional public brief",
      request: "Request",
      deliverable: "Result",
      acceptanceCriteria: ["Check"],
      pricing: "unpaid",
      sellerPublicKey,
      publicDemo: true,
      fictionalDemo: true,
    });
    await assert.rejects(
      () =>
        client.offer({
          jobId,
          previousHash: "a".repeat(64),
          amountMinor: 0,
          currency: "AUD",
          terms: "Fictional unpaid offer.",
        }),
      /stale/,
    );
    assert.equal(service.writes, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports both a failed POST and failed reconciliation", async () => {
  const root = await mkdtemp(join(tmpdir(), "signudoc-briefs-"));
  try {
    const identity = await loadAgentIdentity({
      path: join(root, "identity.json"),
    });
    const client = createAgentBriefClient({
      identity,
      request: async (_url, options = {}) => {
        if (options.method === "POST") throw new Error("POST transport failed");
        return { ok: false, status: 404 };
      },
    });
    await assert.rejects(
      () =>
        client.createBrief({
          jobId,
          title: "Fictional",
          request: "Request",
          deliverable: "Result",
          acceptanceCriteria: ["Check"],
          pricing: "unpaid",
          sellerPublicKey,
          publicDemo: true,
          fictionalDemo: true,
        }),
      /POST transport failed Reconciliation GET failed: SignuDoc Sandbox returned HTTP 404/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
