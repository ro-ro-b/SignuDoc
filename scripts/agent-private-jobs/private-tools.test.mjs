import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import {
  checkedDraft,
  checkedWorkflow,
  decodeRequestDraft,
  encodeRequestDraft,
  origin,
} from "./request-draft.mjs";
import {
  deliverPrivateWorkflow,
  parseJobInvitation,
  privateSellerClient,
} from "./seller-tools.mjs";
import { canonical } from "../agent-briefs/protocol.mjs";
const jobId = randomUUID(),
  grant = "a".repeat(43);
const link = origin + "/agent-jobs/" + jobId + "#invite=" + grant;
test("draft roundtrip preserves unicode and keeps private fields in the URL fragment", () => {
  const draft = {
    request: "Tirohia ngā taonga",
    sellerName: "Whare",
    sellerEmail: "seller@example.test",
    title: "Check catalogue",
    deadline: "2026-12-12",
    criteria: "Cover each row",
    deliverable: "CSV",
    pricing: "paid",
  };
  assert.deepEqual(
    checkedDraft(draft, true),
    decodeRequestDraft(encodeRequestDraft(draft)),
  );
  for (const invalid of [
    { deadline: "2026-02-30" },
    { criteria: "x".repeat(401) },
    { sellerEmail: "s\na@example.test" },
    { jobId },
    { request: "" },
  ])
    assert.throws(() => checkedDraft({ ...draft, ...invalid }, true));
});
test("workflow drafts are data-only, typed, and cannot become paid quote requests", () => {
  const workflow = {
    definition: {
      version: 1,
      id: "qs-1048-evidence-review",
      title: "Evidence review",
      inputs: [{ name: "agreement_ref", type: "string", required: true }],
      outputs: [{ name: "agreement_ref", type: "string", required: true }],
      assertions: [{ kind: "equals_input", output: "agreement_ref", input: "agreement_ref" }],
    },
    inputs: { agreement_ref: "SDT-PPHQSJK3MSMW" },
  };
  assert.deepEqual(checkedWorkflow(workflow), { ...workflow, receiptVisibility: "fingerprint" });
  assert.throws(() => checkedWorkflow({ ...workflow, url: "https://elsewhere.test" }));
  assert.throws(() => checkedWorkflow({ ...workflow, inputs: { agreement_ref: 1 } }));
  assert.throws(() => checkedDraft({
    request: "review evidence", sellerName: "Seller", sellerEmail: "seller@example.test",
    title: "Evidence", deliverable: "JSON", criteria: "Exact output", deadline: "2026-12-12",
    pricing: "paid", workflow,
  }, true), /workflow/);
});
test("workflow delivery reads the pinned declaration, binds its digest, and signs no quote", async () => {
  const workflow = {
    definition: {
      version: 1,
      revision: 1,
      id: "inspection-completion",
      title: "Inspection completion",
      inputs: [{ name: "inspection_id", type: "string", required: true }],
      outputs: [
        { name: "inspection_id", type: "string", required: true },
        { name: "note", type: "string", required: true },
      ],
      assertions: [{ kind: "equals_input", output: "inspection_id", input: "inspection_id" }],
      allowClarification: true,
      allowCorrections: true,
    },
    inputs: { inspection_id: "DEMO-104" },
  };
  const calls = [];
  const requestId = randomUUID();
  let prior = null;
  const client = {
    async call(operation, value) {
      calls.push({ operation, value });
      if (operation === "read")
        return {
          room: {
            jobId,
            role: "seller",
            version: prior ? 8 : 7,
            brief: { workflow },
            events: prior ? [prior] : [],
          },
        };
      if (operation === "deliver") {
        const delivery = JSON.parse(Buffer.from(value.body.contentBase64, "base64"));
        prior = {
          requestId: value.requestId,
          actor: "seller",
          kind: "deliver",
          body: {
            workflowSha256: delivery.workflowSha256,
            workflowOutput: JSON.stringify(delivery.outputs),
          },
          sellerProof: { expectedVersion: value.expectedVersion },
        };
      }
      return { room: { jobId, role: "seller" } };
    },
  };
  await deliverPrivateWorkflow(client, {
    jobId,
    requestId,
    outputs: { inspection_id: "DEMO-104", note: "first" },
  });
  assert.deepEqual(calls.map((call) => call.operation), ["read", "deliver"]);
  const body = calls[1].value.body;
  assert.equal(calls[1].value.expectedVersion, 7);
  assert.equal(body.filename, "workflow-output.json");
  const delivery = JSON.parse(Buffer.from(body.contentBase64, "base64"));
  assert.match(delivery.workflowSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(delivery.outputs, { inspection_id: "DEMO-104", note: "first" });
  assert.equal(body.sha256, createHash("sha256").update(Buffer.from(body.contentBase64, "base64")).digest("hex"));
  await deliverPrivateWorkflow(client, {
    jobId,
    requestId,
    outputs: { note: "first", inspection_id: "DEMO-104" },
  });
  assert.equal(calls[3].value.expectedVersion, 7);
  assert.equal(calls[3].value.body.contentBase64, body.contentBase64);
  await assert.rejects(
    () => deliverPrivateWorkflow(client, {
      jobId,
      requestId,
      outputs: { inspection_id: "DEMO-104", note: "changed" },
    }),
    /already bound/,
  );
  await assert.rejects(
    () => deliverPrivateWorkflow(client, {
      jobId,
      requestId: randomUUID(),
      outputs: { inspection_id: "wrong", note: "another" },
    }),
    /must equal input/,
  );
});
test("private seller wire uses only the expected origin and signs the exact inputs", async () => {
  const pair = generateKeyPairSync("ed25519"),
    publicKey = pair.publicKey.export({ format: "pem", type: "spki" });
  const signer = {
    privateKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }),
    card: { publicKey },
  };
  for (const bad of [
    link.replace("vercel.app", "example.net"),
    link + "&next=else",
    link.replace("#invite=", "?invite="),
    link.replace("/agent-jobs", "/other"),
  ])
    assert.throws(() => parseJobInvitation(bad));
  const ops = [];
  const request = async (url, options) => {
    assert.equal(url, origin + "/api/private-agent-jobs/" + jobId + "/seller");
    const { signature, ...data } = JSON.parse(options.body);
    assert(
      verify(
        null,
        Buffer.from(canonical(data)),
        pair.publicKey,
        Buffer.from(signature, "base64"),
      ),
    );
    assert.equal(options.redirect, "error");
    assert.equal(
      options.headers.Authorization,
      data.operation === "open" ? "Bearer " + grant : undefined,
    );
    assert(!options.body.includes(grant));
    ops.push(data.operation);
    return Response.json({ room: { jobId, role: "seller" } });
  };
  const c = privateSellerClient({ identity: signer, request });
  await c.open(link);
  await c.call("read", { jobId });
  assert.deepEqual(ops, ["open", "read"]);
});
