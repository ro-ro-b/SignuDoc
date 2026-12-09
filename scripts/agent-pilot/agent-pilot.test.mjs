import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import {
  checkFiles,
  createPilotBrief,
  signEvent,
  verifyExchange,
} from "./agent-pilot.mjs";

const identity = (agentId, role) => {
  const keys = generateKeyPairSync("ed25519");
  return {
    public: {
      protocol: "signudoc-agent-pilot/v1",
      agentId,
      role,
      keyId:
        role === "buyer"
          ? "11111111-1111-4111-8111-111111111111"
          : "22222222-2222-4222-8222-222222222222",
      publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
    },
    private: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
  };
};
const exchangeFor = (job = "catalogue-100") => {
  const buyer = identity("buyer-test", "buyer");
  const seller = identity("seller-test", "seller");
  const pilotRunId = "synthetic-fixture-run-01";
  return {
    exchange: {
      protocol: "signudoc-agent-pilot/v1",
      purpose: "portable-pilot-exchange",
      pilotRunId,
      activeJobId: job,
      identities: { buyer: buyer.public, seller: seller.public },
      briefs: { [job]: createPilotBrief(job, pilotRunId) },
      events: [],
    },
    buyer,
    seller,
  };
};
const packageFixture = {
  deliveryHash: "1".repeat(64),
  csvBytesHash: "2".repeat(64),
  exceptionsBytesHash: "3".repeat(64),
  csvRows: 1,
  exceptions: 0,
};
test("catalogue signed exchange verifies and exposes buyer acceptance binding", async () => {
  const { exchange, buyer, seller } = exchangeFor();
  const dir = await mkdtemp(join(tmpdir(), "agent-pilot-"));
  const deliverable = join(dir, "delivery.csv");
  await writeFile(deliverable, "input_id,title,attribution\nCAT-001,A,B\n");
  for (const [id, type] of [
    [buyer, "brief-sent"],
    [seller, "offer"],
    [buyer, "order-accepted"],
    [seller, "delivery"],
    [buyer, "acceptance"],
  ])
    await signEvent(
      exchange,
      id.public,
      id.private,
      type,
      type === "delivery" ? packageFixture : undefined,
    );
  const result = verifyExchange(exchange, {
    buyer: buyer.public,
    seller: seller.public,
  });
  assert.equal(result.valid, true);
  assert.match(
    result.jobs["catalogue-100"].jobAcceptanceEventHash,
    /^[a-f0-9]{64}$/,
  );
  await rm(dir, { recursive: true });
});
test("rejects replay, tamper, and wrong role", async () => {
  const { exchange, buyer, seller } = exchangeFor();
  await signEvent(exchange, buyer.public, buyer.private, "brief-sent");
  await assert.rejects(
    () => signEvent(exchange, buyer.public, buyer.private, "offer"),
    /Unexpected signer/,
  );
  exchange.events[0].termsHash = "0".repeat(64);
  assert.throws(
    () =>
      verifyExchange(exchange, { buyer: buyer.public, seller: seller.public }),
    /Invalid/,
  );
  exchange.events[0].termsHash = exchange.briefs["catalogue-100"].termsHash;
  exchange.events.push({ ...exchange.events[0] });
  assert.throws(
    () =>
      verifyExchange(exchange, { buyer: buyer.public, seller: seller.public }),
    /replayed/,
  );
});
test("strict checker rejects resolvable exceptions, altered title, and freeform CSV", () => {
  const input = Array.from({ length: 100 }, (_, i) => ({
    input_id: `CAT-${String(i + 1).padStart(3, "0")}`,
    title: `Title ${i + 1}`,
    attribution: i === 0 ? "" : "Artist",
  }));
  const csv =
    [
      "input_id,title,attribution",
      ...input.slice(1).map((r) => `${r.input_id},${r.title},${r.attribution}`),
    ].join("\n") + "\n";
  const checked = checkFiles(
    "catalogue-100",
    input,
    csv,
    JSON.stringify([{ input_id: "CAT-001", reason: "blank-attribution" }]),
  );
  assert.match(checked.deliveryHash, /^[a-f0-9]{64}$/);
  assert.throws(
    () =>
      checkFiles(
        "catalogue-100",
        input,
        csv,
        JSON.stringify([{ input_id: "CAT-002", reason: "blank-attribution" }]),
      ),
    /Excessive/,
  );
  assert.throws(
    () =>
      checkFiles(
        "catalogue-100",
        input,
        csv.replace("CAT-002,Title 2", "CAT-002,Changed"),
        JSON.stringify([{ input_id: "CAT-001", reason: "blank-attribution" }]),
      ),
    /Invalid/,
  );
  assert.throws(
    () =>
      checkFiles(
        "catalogue-100",
        input,
        csv.replace(
          "input_id,title,attribution",
          "input_id,title,attribution,extra",
        ),
        "[]",
      ),
    /CSV/,
  );
});
test("verifier rejects unknown fields, duplicate fingerprints, and mismatched pins", async () => {
  const { exchange, buyer, seller } = exchangeFor();
  await signEvent(exchange, buyer.public, buyer.private, "brief-sent");
  assert.throws(
    () =>
      verifyExchange(
        { ...exchange, extra: true },
        { buyer: buyer.public, seller: seller.public },
      ),
    /unknown/,
  );
  assert.throws(
    () =>
      verifyExchange(exchange, { buyer: buyer.public, seller: buyer.public }),
    /invalid|Duplicate|Caller seller/,
  );
  assert.throws(
    () =>
      verifyExchange(exchange, { buyer: seller.public, seller: seller.public }),
    /Caller buyer|invalid/,
  );
});
