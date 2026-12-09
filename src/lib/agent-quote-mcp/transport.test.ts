import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Pool } from "pg";
import {
  joinSellerInvitation,
  makeSellerInvitation,
} from "../../../scripts/agent-brief-invites/tools.mjs";
import {
  makeEvent,
  verifyHistory,
  type BriefEvent,
} from "../../../scripts/agent-briefs/protocol.mjs";
import { readBrief } from "../agent-briefs/store.ts";
import { handleQuoteMcp } from "./transport.ts";
import { quoteOrigin, type ReadVerifiedBrief } from "./server.ts";

const endpoint = new URL("/api/agent-quotes/mcp", quoteOrigin);
const headers = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};
const keys = () =>
  generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

function fixture(
  options: { slots?: boolean; unpaid?: boolean; request?: string } = {},
) {
  const jobId = randomUUID();
  const buyer = keys(),
    seller = keys();
  const invitation = makeSellerInvitation(jobId);
  const slot = invitation.invitationKeyHash;
  const request =
    options.request ?? "Return the corrected fictional catalogue.";
  const brief = makeEvent(
    {
      jobId,
      type: "brief",
      previousHash: null,
      body: {
        title: "Fictional catalogue",
        request,
        deliverable: "A corrected CSV",
        acceptanceCriteria: ["Retain each source ID"],
        pricing: options.unpaid ? "unpaid" : "paid",
        sellerPublicKey: seller.publicKey,
        sellerPublicKeys: [seller.publicKey],
        ...(options.slots === false ? {} : { invitedSellerKeyHashes: [slot] }),
        spendingAuthorityId: randomUUID(),
        publicDemo: true,
      },
    },
    buyer.privateKey,
  );
  const events = [brief];
  const append = (
    type: BriefEvent["type"],
    body: Record<string, unknown>,
    signer: typeof seller,
  ) => {
    const event = makeEvent(
      { jobId, type, previousHash: events.at(-1)!.hash, body },
      signer.privateKey,
    );
    events.push(event);
    return event;
  };
  return {
    jobId,
    brief,
    events,
    append,
    buyer,
    seller,
    slot,
    invitation: invitation.invitation,
  };
}

function reader(eventsById: Map<string, BriefEvent[]>) {
  const reads: string[] = [];
  // Exercise the real database reader, including its signature and chain check,
  // while permitting only its single SELECT against this fictional snapshot.
  const db = {
    async query(sql: string, [id]: string[]) {
      assert.equal(
        sql,
        "select events from signudoc_agent_briefs where job_id = $1",
      );
      reads.push(id);
      const events = eventsById.get(id);
      return { rows: events ? [{ events }] : [] };
    },
  } as unknown as Pool;
  return { reads, load: (id: string) => readBrief(id, db) };
}

async function sdkClient(load: ReadVerifiedBrief) {
  const exchanges: {
    method: string;
    status: number;
    session: string | null;
  }[] = [];
  const client = new Client({ name: "sandbox-quote-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const response = await handleQuoteMcp(request, load);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      exchanges.push({
        method: request.method,
        status: response.status,
        session: response.headers.get("mcp-session-id"),
      });
      return response;
    },
  });
  await client.connect(transport);
  return { client, exchanges };
}

test("stateless SDK clients discover exactly two public tools, read a verified brief, and round-trip the exact local draft", async (t) => {
  const job = fixture();
  // A seller can revisit this request after its only browser slot is used.
  const device = keys();
  await joinSellerInvitation(
    {
      publicStatus: () => verifyHistory(job.events),
      agentCard: () => ({ publicKey: device.publicKey }),
      enrollSeller: ({
        slot,
        invitationPublicKey,
        invitationSignature,
      }: {
        slot: number;
        invitationPublicKey: string;
        invitationSignature: string;
      }) => ({
        event: job.append(
          "enroll_seller",
          {
            slot,
            invitationPublicKey,
            invitationSignature,
            sellerPublicKey: device.publicKey,
          },
          device,
        ),
      }),
    },
    job.invitation,
  );
  const offer = job.append(
    "offer",
    { amountMinor: 1500, currency: "AUD", terms: "Initial signed terms" },
    device,
  );
  const source = reader(new Map([[job.jobId, job.events]]));
  const { client, exchanges } = await sdkClient(source.load);
  t.after(() => client.close());
  const second = await sdkClient(source.load);
  t.after(() => second.client.close());

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "prepare_quote",
    "read_quote_request",
  ]);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.deepEqual(
    Object.keys(
      tools.find((tool) => tool.name === "prepare_quote")!.inputSchema
        .properties!,
    ).sort(),
    ["amountMinor", "expectedHash", "jobId", "terms"],
  );

  const result = await client.callTool({
    name: "read_quote_request",
    arguments: { jobId: job.jobId },
  });
  assert.ok(!result.isError);
  const view = result.structuredContent as Record<string, unknown>;
  assert.equal(view.briefHash, job.brief.hash);
  assert.equal(view.expectedHash, offer.hash);
  assert.equal(view.canPrepareQuote, true);
  assert.deepEqual(view.currentOffer, {
    amountMinor: 1500,
    currency: "AUD",
    terms: "Initial signed terms",
    author: "seller",
    eventHash: offer.hash,
  });
  assert.deepEqual(view.brief, {
    title: "Fictional catalogue",
    request: "Return the corrected fictional catalogue.",
    deliverable: "A corrected CSV",
    acceptanceCriteria: ["Retain each source ID"],
    pricing: "paid",
    publicDemo: true,
  });
  assert.equal(
    view.signedRecordUrl,
    quoteOrigin + "/api/agent-briefs?id=" + job.jobId,
  );
  const exposed = JSON.stringify(result);
  for (const privateField of [
    "sellerPublicKey",
    "invitedSellerKeyHashes",
    "spendingAuthorityId",
    job.slot,
    "BEGIN PUBLIC KEY",
    "signature",
    "bytesBase64",
    job.brief.body.spendingAuthorityId as string,
  ]) {
    assert.ok(!exposed.includes(privateField), privateField);
  }

  const exact = {
    jobId: job.jobId,
    expectedHash: offer.hash,
    amountMinor: 2917,
    terms: "Café 🧰\n2 journées · quote & review",
  };
  const [draftResult, replay] = await Promise.all([
    client.callTool({ name: "prepare_quote", arguments: exact }),
    second.client.callTool({
      name: "prepare_quote",
      arguments: {
        jobId: exact.jobId,
        amountMinor: exact.amountMinor,
        terms: exact.terms,
      },
    }),
  ]);
  assert.ok(!draftResult.isError);
  assert.deepEqual(replay.structuredContent, draftResult.structuredContent);
  const prepared = draftResult.structuredContent as {
    status: string;
    draft: Record<string, unknown>;
    reviewUrl: string;
    nextStep: string;
  };
  assert.equal(prepared.status, "draft");
  assert.match(prepared.nextStep, /invitation.+[Aa]pprove/);
  const link = new URL(prepared.reviewUrl);
  assert.equal(link.origin, quoteOrigin);
  assert.equal(link.pathname, "/agent-pilot/quote/" + job.jobId);
  assert.equal(link.search, "");
  assert.match(link.hash, /^#draft=[A-Za-z0-9_-]+$/);
  assert.deepEqual(
    JSON.parse(Buffer.from(link.hash.slice(7), "base64url").toString("utf8")),
    { ...exact, currency: "AUD" },
  );
  assert.deepEqual(prepared.draft, { ...exact, currency: "AUD" });
  assert.deepEqual(source.reads, [job.jobId, job.jobId, job.jobId]);
  assert.equal(job.events.length, 3);
  assert.ok(exchanges.some((e) => e.status === 202));
  assert.ok(exchanges.every((e) => e.session === null));
});

test("stale, accepted, unpaid and legacy invitations cannot produce a draft; invalid signatures and mismatched records fail closed", async (t) => {
  const eligible = fixture(),
    accepted = fixture(),
    unpaid = fixture({ unpaid: true }),
    legacy = fixture({ slots: false });
  const tampered = fixture(),
    wrongJob = randomUUID();
  tampered.events[0] = {
    ...tampered.brief,
    body: { ...tampered.brief.body, request: "Tampered text" },
  };
  const offer = accepted.append(
    "offer",
    { amountMinor: 3000, currency: "AUD", terms: "Proposed terms" },
    accepted.seller,
  );
  accepted.append("accept", { offerHash: offer.hash }, accepted.buyer);
  accepted.append(
    "delivery",
    {
      offerHash: offer.hash,
      artifactName: "artifact.json",
      mimeType: "application/json",
      bytesBase64: Buffer.from("fictional-artifact-content").toString("base64"),
      criteria: [true],
    },
    accepted.seller,
  );
  const source = reader(
    new Map(
      [eligible, accepted, unpaid, legacy, tampered]
        .map((job) => [job.jobId, job.events] as [string, BriefEvent[]])
        .concat([[wrongJob, eligible.events]]),
    ),
  );
  const { client } = await sdkClient(source.load);
  t.after(() => client.close());
  const draft = (id: string, expectedHash?: string) =>
    client.callTool({
      name: "prepare_quote",
      arguments: {
        jobId: id,
        amountMinor: 3000,
        terms: "Return a CSV",
        ...(expectedHash ? { expectedHash } : {}),
      },
    });
  const stale = await draft(eligible.jobId, "a".repeat(64));
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale.content), /changed/);
  for (const job of [accepted, unpaid, legacy]) {
    const read = await client.callTool({
      name: "read_quote_request",
      arguments: { jobId: job.jobId },
    });
    assert.equal(
      (read.structuredContent as Record<string, unknown>).canPrepareQuote,
      false,
    );
    assert.doesNotMatch(JSON.stringify(read), /bytesBase64|artifact\.json/);
    const rejected = await draft(job.jobId);
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(JSON.stringify(rejected), /#draft=/);
  }
  for (const jobId of [tampered.jobId, wrongJob, randomUUID()]) {
    const rejected = await client.callTool({
      name: "read_quote_request",
      arguments: { jobId },
    });
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(
      JSON.stringify(rejected),
      /Tampered text|Café|Fictional catalogue/,
    );
    assert.equal((await draft(jobId)).isError, true);
  }
});

test("strict tool schemas and response fields keep signing, payments and private handoffs outside the connector", async (t) => {
  const job = fixture();
  const privateInvite = "#invite=SDI1-fixture-only";
  const unsafe = fixture({ request: "Use the private link " + privateInvite });
  const source = reader(
    new Map([
      [job.jobId, job.events],
      [unsafe.jobId, unsafe.events],
    ]),
  );
  const { client } = await sdkClient(source.load);
  t.after(() => client.close());
  const valid = {
    jobId: job.jobId,
    amountMinor: 4200,
    terms: "A corrected CSV.",
  };
  for (const args of [
    {
      ...valid,
      jobId: quoteOrigin + "/agent-pilot/quote/" + job.jobId + privateInvite,
    },
    { ...valid, amountMinor: 0 },
    { ...valid, amountMinor: 1.1 },
    { ...valid, amountMinor: 100_000_000_001 },
    { ...valid, terms: " " },
    { ...valid, terms: "x".repeat(8001) },
    { ...valid, expectedHash: "y".repeat(64) },
    { ...valid, invitation: privateInvite },
    { ...valid, currency: "USD" },
    { ...valid, signer: "sample" },
    { ...valid, approve: true },
    { ...valid, amountMinor: "100" },
  ]) {
    const rejected = await client.callTool({
      name: "prepare_quote",
      arguments: args,
    });
    assert.equal(rejected.isError, true);
    assert.ok(!JSON.stringify(rejected).includes(privateInvite));
  }
  for (const name of [
    "submit_quote",
    "enroll_seller",
    "sign_quote",
    "settle_payment",
    "read_receipt",
  ]) {
    assert.equal(
      (await client.callTool({ name, arguments: valid })).isError,
      true,
    );
  }
  assert.deepEqual(source.reads, []);
  for (const terms of [privateInvite, job.invitation, job.seller.privateKey]) {
    const rejected = await client.callTool({
      name: "prepare_quote",
      arguments: { ...valid, terms },
    });
    assert.equal(rejected.isError, true);
    assert.ok(!JSON.stringify(rejected).includes(terms));
  }
  const rejected = await client.callTool({
    name: "read_quote_request",
    arguments: { jobId: unsafe.jobId },
  });
  assert.equal(rejected.isError, true);
  assert.ok(!JSON.stringify(rejected).includes(privateInvite));
  assert.equal(
    (
      await client.callTool({
        name: "prepare_quote",
        arguments: { ...valid, jobId: unsafe.jobId },
      })
    ).isError,
    true,
  );
});

test("the HTTP endpoint enforces origin, host, single bounded messages and MCP negotiation without an SSE stream", async () => {
  const load = async (): Promise<never> => {
    throw new Error("No brief read expected.");
  };
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const request = (
    other: Record<string, string> = {},
    body = JSON.stringify(rpc),
    url: URL | string = endpoint,
  ) =>
    handleQuoteMcp(
      new Request(url, {
        method: "POST",
        headers: { ...headers, ...other },
        body,
      }),
      load,
    );
  assert.equal((await request({ host: "example.invalid" })).status, 403);
  assert.equal((await request({ origin: "null" })).status, 403);
  assert.equal(
    (await request({ origin: "https://example.invalid" })).status,
    403,
  );
  assert.equal(
    (
      await request(
        {},
        undefined,
        (endpoint.protocol === "http:" ? "https://" : "http://") + endpoint.host + endpoint.pathname,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        {},
        undefined,
        "https://example.invalid" + endpoint.pathname,
      )
    ).status,
    403,
  );
  assert.equal((await request({ accept: "application/json" })).status, 406);
  assert.equal((await request({ "content-type": "text/plain" })).status, 415);
  assert.equal(
    (await request({ "mcp-protocol-version": "future-version" })).status,
    400,
  );
  assert.equal((await request({}, "[null]")).status, 400);
  assert.equal((await request({}, "{broken")).status, 400);
  assert.equal((await request({}, "x".repeat(65 * 1024))).status, 413);
  assert.equal((await request({ "content-length": "90000" })).status, 413);
  const ok = await request({ host: endpoint.host, origin: quoteOrigin });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type")!, /application\/json/);
  for (const method of ["GET", "DELETE", "OPTIONS", "PUT", "PATCH", "HEAD"]) {
    const denied = await handleQuoteMcp(
      new Request(endpoint, {
        method,
        headers: { accept: "text/event-stream" },
      }),
      load,
    );
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get("allow"), "POST");
  }
});

test("production requires the configured Sandbox and its HTTPS origin", async (t) => {
  const request = (url: URL | string) =>
    new Request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  t.mock.property(process, "env", {
    ...process.env,
    NODE_ENV: "production",
    APP_URL: "https://example.invalid",
  });
  assert.equal((await handleQuoteMcp(request(endpoint))).status, 404);
  process.env.APP_URL = quoteOrigin;
  process.env.SIGNUDOC_ENABLE_LEGACY_BRIEFS = "1";
  assert.equal((await handleQuoteMcp(request(endpoint))).status, 200);
  assert.equal(
    (await handleQuoteMcp(request("http://localhost:3000" + endpoint.pathname)))
      .status,
    403,
  );
});
