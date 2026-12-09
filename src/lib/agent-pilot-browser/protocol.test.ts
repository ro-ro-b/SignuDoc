import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  issueInvite,
  verifyPairing,
} from "../../../scripts/agent-pilot-host/pairing.mjs";
import {
  createPilotBrief,
  verifyExchange,
  signEvent,
  checkFiles,
} from "../../../scripts/agent-pilot/agent-pilot.mjs";
import {
  canonical,
  enrollPacket,
  generateSeller,
  jobs,
  prepareDelivery,
  protocol,
  readInvitation,
  signHandoff,
  verifyRoom,
  type Exchange,
  type Job,
  type Room,
} from "./protocol.ts";

function makeBuyer() {
  const pair = generateKeyPairSync("ed25519");
  return {
    key: pair.privateKey,
    id: {
      protocol,
      agentId: "fixture-buyer",
      role: "buyer",
      keyId: randomUUID(),
      publicKeyPem: pair.publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
    },
  };
}
test("one-link enrollment proves both keys, sending only public material and signatures", async () => {
  const buyer = makeBuyer(),
    run = randomUUID(),
    local = await generateSeller();
  const token = issueInvite(run, buyer.key),
    invitation = await readInvitation(token, buyer.id, run);
  assert.equal(invitation.ticket.extractable, false);
  assert.equal(local.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("pkcs8", local.privateKey));
  const pairing = await enrollPacket(invitation, buyer.id, local);
  assert.deepEqual(Object.keys(pairing).sort(), [
    "grant",
    "grantProof",
    "runId",
    "seller",
    "sellerProof",
  ]);
  assert.deepEqual(
    verifyPairing(run, buyer.id, pairing, Date.now()).seller,
    local.seller,
  );
  await assert.rejects(readInvitation(token, makeBuyer().id, run));
  await assert.rejects(readInvitation(token, buyer.id, randomUUID()));
  await assert.rejects(
    readInvitation(
      issueInvite(run, buyer.key, Date.now() - 3 * 86400000),
      buyer.id,
      run,
    ),
    /expired/,
  );
  const other = JSON.parse(
    Buffer.from(issueInvite(run, buyer.key), "base64url").toString(),
  );
  const swapped = Buffer.from(
    JSON.stringify({ grant: invitation.grant, ticket: other.ticket }),
  ).toString("base64url");
  await assert.rejects(readInvitation(swapped, buyer.id, run));
});

for (const job of Object.keys(jobs) as Job[])
  test(
    job +
      " WebCrypto seller signs the files and handoffs verified by the Node protocol",
    async () => {
      const buyer = makeBuyer(),
        run = randomUUID(),
        seller = await generateSeller(),
        other = await generateSeller();
      const exchange = {
        protocol,
        purpose: "portable-pilot-exchange",
        pilotRunId: run,
        activeJobId: job,
        briefs: { [job]: createPilotBrief(job, run) },
        identities: { buyer: buyer.id, seller: null },
        events: [],
      } as unknown as Exchange;
      await signEvent(exchange, buyer.id, buyer.key, "brief-sent");
      const room: Room = {
        runId: run,
        job,
        exchange,
        paired: false,
        pairing: null,
        delivery: null,
      };
      await verifyRoom(room, buyer.id, run, job);
      room.paired = true;
      room.pairing = { seller: seller.seller };
      room.exchange.identities.seller = seller.seller;
      const stage = jobs[job].stages[1];
      const before = structuredClone(room);
      before.exchange.events[0].signature = "!";
      await assert.rejects(
        signHandoff(before, buyer.id, run, job, seller, stage),
      );
      await assert.rejects(signHandoff(room, buyer.id, run, job, other, stage));
      room.exchange = await signHandoff(
        room,
        buyer.id,
        run,
        job,
        seller,
        stage,
      );
      verifyExchange(room.exchange, room.exchange.identities);
      if (job === "catalogue-100") {
        await assert.rejects(
          signHandoff(room, buyer.id, run, job, seller, "delivery"),
        );
        await signEvent(room.exchange, buyer.id, buyer.key, "order-accepted");
      }
      const bytes = await readFile(
        new URL(
          "./fixtures/" + job + ".json",
          import.meta.url,
        ),
      );
      const files = await prepareDelivery(job, Uint8Array.from(bytes).buffer);
      assert.equal(
        canonical(files.pkg),
        canonical(
          checkFiles(
            job,
            JSON.parse(bytes.toString()),
            files.csv,
            files.exceptions,
          ),
        ),
      );
      assert.equal(files.pkg.csvRows + files.records.length, jobs[job].count);
      assert.ok(files.records.some((r) => r.reason === "blank-attribution"));
      assert.ok(
        files.records.some((r) => r.reason === "conflicting-attribution"),
      );
      await assert.rejects(
        prepareDelivery(job, Uint8Array.from([...bytes, 32]).buffer),
        /differ/,
      );
      room.exchange = await signHandoff(
        room,
        buyer.id,
        run,
        job,
        seller,
        "delivery",
        files,
      );
      room.delivery = { csv: files.csv, exceptions: files.exceptions };
      verifyExchange(room.exchange, room.exchange.identities);
      await signEvent(room.exchange, buyer.id, buyer.key, "acceptance");
      await verifyRoom(room, buyer.id, run, job);
      assert.equal(
        Object.values(
          verifyExchange(room.exchange, room.exchange.identities).jobs,
        )[0].next,
        "complete",
      );
      room.delivery.csv += " ";
      await assert.rejects(verifyRoom(room, buyer.id, run, job), /history/);
    },
  );
