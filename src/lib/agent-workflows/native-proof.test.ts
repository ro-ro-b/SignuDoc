import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import test from "node:test";
import {
  parseActionLogs,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
} from "../dual-tenant/contract.ts";
import { tenantDataHash } from "../dual-tenant/snapshot.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { workflowBinding, workflowSha256 } from "./definition.ts";
import {
  privateWorkflowNativeInput,
  privateWorkflowProof,
  privateWorkflowSalt,
  verifyWorkflowProof,
  type WorkflowClaim,
} from "./native-proof.ts";
import { snapshot, templateDefinition } from "../agent-pilot-dual/native.ts";

const issuer = "0x" + "1".repeat(40);
const receipt = {
  objectId: "a".repeat(24),
  templateId: "b".repeat(24),
  actionId: "c".repeat(24),
  changeId: "d".repeat(24),
  stateHash: "0x" + "e".repeat(64),
  nonce: 7,
};
const digest = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

async function fixture(pinPrivateMode = true) {
  const workflow = workflowBinding.parse({
    definition: {
      version: 1 as const,
      id: "review",
      revision: 1,
      title: "Review",
      inputs: [{ name: "amount", type: "number" as const }],
      outputs: [{ name: "amount", type: "number" as const }],
      assertions: [
        { kind: "equals_input" as const, output: "amount", input: "amount" },
      ],
    },
    inputs: { amount: 7 },
    ...(pinPrivateMode ? { receiptVisibility: "fingerprint" } : {}),
  });
  const bytes = Buffer.from(
    JSON.stringify({
      workflowSha256: await workflowSha256(workflow),
      outputs: { amount: 7 },
    }),
  );
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const requestId = randomUUID(),
    jobId = randomUUID();
  const sellerProof = {
    issuedAt: 1,
    expectedVersion: 1,
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    signature: sign(
      null,
      Buffer.from(
        canonicalJson({
          protocol: "signudoc.private-job.v1",
          jobId,
          operation: "deliver",
          requestId,
          issuedAt: 1,
          expectedVersion: 1,
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
          body: {
            filename: "review.json",
            contentBase64: bytes.toString("base64"),
            sha256: digest(bytes),
          },
        }),
      ),
      privateKey,
    ).toString("base64"),
  };
  const claim: WorkflowClaim = {
    protocol: "signudoc.workflow-acceptance.v1",
    jobId,
    workflow,
    briefSha256: "f".repeat(64),
    authority: { organizationId: "org", ownerWalletId: "wallet" },
    delivery: {
      requestId,
      filename: "review.json",
      sha256: digest(bytes),
      ...sellerProof,
    },
    acceptance: { requestId: randomUUID(), at: 2, version: 2 },
  };
  return { claim, bytes };
}

function reader(input: ReturnType<typeof privateWorkflowNativeInput>) {
  const custom = snapshot(input),
    definition = templateDefinition(input);
  const object = parsePublicObject({
    id: receipt.objectId,
    owner: issuer,
    template_id: receipt.templateId,
    custom,
    metadata: definition.object.metadata,
    nonce: 1,
    state_hash: receipt.stateHash,
  });
  const template = parsePublicTemplate({
    ...definition,
    id: receipt.templateId,
    factory: { max_supply: 1, minted_count: 1 },
  });
  const action = parseActionLogs({
    action_logs: [
      {
        id: receipt.actionId,
        status: "completed",
        name: "mint",
        account: issuer,
        nonce: String(receipt.nonce),
        params: {
          data_hash: tenantDataHash(custom),
          template_id: receipt.templateId,
          num: "1",
        },
        affected_objects: [
          {
            id: receipt.objectId,
            template_id: receipt.templateId,
            next_state_hash: receipt.stateHash,
            state_change_id: receipt.changeId,
          },
        ],
      },
    ],
  })[0]!;
  const history = parseObjectHistory({
    state_changes: [
      {
        id: receipt.changeId,
        action_id: receipt.actionId,
        action_name: "mint",
        object_id: receipt.objectId,
        current_owner: issuer,
        prev_nonce: 0,
        next_nonce: 1,
        next_state_hash: receipt.stateHash,
        prev_state_hash: "0x" + "0".repeat(64),
      },
    ],
  });
  return {
    object: async (id: string) => {
      assert.equal(id, receipt.objectId);
      return object;
    },
    template: async (id: string) => {
      assert.equal(id, receipt.templateId);
      return template;
    },
    action: async (id: string) => {
      assert.equal(id, receipt.actionId);
      return action;
    },
    history: async (id: string) => {
      assert.equal(id, receipt.objectId);
      return history;
    },
  };
}

test("private workflow record exposes exactly one salted fingerprint", async () => {
  const { claim, bytes } = await fixture();
  const salt = privateWorkflowSalt();
  assert.match(salt, /^[a-f0-9]{64}$/);
  const input = privateWorkflowNativeInput(claim, issuer.toUpperCase(), salt);
  assert.deepEqual(snapshot(input), { fingerprint: input.fingerprint });
  const definition = templateDefinition(input);
  assert.deepEqual(definition.object.custom, { fingerprint: "" });
  assert.deepEqual(definition.public_access.custom, ["fingerprint"]);
  assert.ok(!definition.name.includes(claim.jobId));
  assert.ok(!definition.object.metadata.name.includes(claim.jobId));
  const proof = privateWorkflowProof(issuer, claim, salt, receipt);
  await verifyWorkflowProof(proof, bytes, issuer, reader(input));
  const stripped = { ...proof, salt: undefined };
  delete stripped.salt;
  await assert.rejects(
    verifyWorkflowProof(stripped, bytes, issuer, reader(input)),
    /receipt format/,
  );

  await assert.rejects(
    verifyWorkflowProof(
      { ...proof, issuer: "0x" + "2".repeat(40) },
      bytes,
      issuer,
      reader(input),
    ),
  );
  await assert.rejects(
    verifyWorkflowProof(
      { ...proof, salt: "0".repeat(64) },
      bytes,
      issuer,
      reader(input),
    ),
  );
  await assert.rejects(
    verifyWorkflowProof(proof, Buffer.from("{}"), issuer, reader(input)),
  );
  const exposedTemplate = reader(input);
  const withExtra = await exposedTemplate.template(receipt.templateId);
  withExtra.metadata = { ...withExtra.metadata, contact: "private contact" };
  await assert.rejects(
    verifyWorkflowProof(proof, bytes, issuer, {
      ...exposedTemplate,
      template: async () => withExtra,
    }),
  );
  const exposed = reader(input);
  const metadataObject = await exposed.object(receipt.objectId);
  metadataObject.metadata = {
    ...metadataObject.metadata,
    title: "private title",
  };
  await assert.rejects(
    verifyWorkflowProof(proof, bytes, issuer, {
      ...exposed,
      object: async () => metadataObject,
    }),
  );
  // Rebuild a reader with an added custom field: exact public state must refuse it.
  const bad = privateWorkflowNativeInput(claim, issuer, salt);
  const goodReader = reader(bad);
  const alteredObject = await goodReader.object(receipt.objectId);
  alteredObject.custom!.extra = "no";
  await assert.rejects(
    verifyWorkflowProof(proof, bytes, issuer, {
      ...goodReader,
      object: async () => alteredObject,
    }),
  );
});

test("an older signed workflow without a visibility setting verifies against its first private mint", async () => {
  const { claim, bytes } = await fixture(false);
  const salt = privateWorkflowSalt();
  const input = privateWorkflowNativeInput(claim, issuer, salt);
  const proof = privateWorkflowProof(issuer, claim, salt, receipt);
  assert.equal(proof.claim.workflow.receiptVisibility, undefined);
  await verifyWorkflowProof(proof, bytes, issuer, reader(input));
  const { salt: opening, ...downgraded } = proof;
  assert.equal(opening, salt);
  await assert.rejects(
    verifyWorkflowProof(downgraded, bytes, issuer, reader(input)),
  );
});

test("the private Mainnet job receipt opens only against its original network and signed answer", async () => {
  const { claim, bytes } = await fixture(false);
  const salt = privateWorkflowSalt();
  const input = privateWorkflowNativeInput(claim, issuer, salt, "Dual Mainnet");
  const proof = privateWorkflowProof(issuer, claim, salt, receipt, "Dual Mainnet");
  assert.notEqual(input.fingerprint, privateWorkflowNativeInput(claim, issuer, salt).fingerprint);
  const result = await verifyWorkflowProof(proof, bytes, issuer, reader(input), "Dual Mainnet");
  assert.equal(result.objectId, receipt.objectId);
  await assert.rejects(verifyWorkflowProof(proof, bytes, issuer, reader(input)), /different networks/);
  await assert.rejects(verifyWorkflowProof({...proof, network: "Dual Sandbox"}, bytes, issuer, reader(input)));
});
